/**
 * The inbox's MCP server: loopback only, a token per task that says which
 * task is calling, nothing for a browser, and the three tools.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { openStore } from "@sochen/store";
import { Inbox } from "../main/inbox.mjs";
import { PATH, TOOLS, startInboxMcp } from "../main/inbox-mcp.mjs";

function setup() {
  const prompts = [];
  const tasks = new Map([
    ["t1", { id: "t1", name: "Add multiply", label: "Claude Code", named: true, interactive: false, status: "working", blocked: false }],
    ["t2", { id: "t2", name: "Write docs", label: "Claude Code", named: true, interactive: false, status: "working", blocked: false }],
  ]);
  const inbox = new Inbox({
    store: openStore(":memory:"),
    tasks: { get: (id) => tasks.get(id) ?? null, list: () => [...tasks.values()], prompt: (id, text, o) => prompts.push({ id, text, ...o }) },
    team: { ready: () => false, nameOf: () => null, mates: () => [], shared: () => false, send: async () => {} },
    person: () => "Riya",
  });
  return { inbox, prompts };
}

/** One raw HTTP request, so the headers are exactly the ones given. */
function call(url, { method = "POST", headers = {}, body = null } = {}) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

const rpc = (url, token, method, params = {}, id = 1) => call(url, { headers: { authorization: `Bearer ${token}` }, body: { jsonrpc: "2.0", id, method, params } });

test("it listens on 127.0.0.1 only, at a random port", async (t) => {
  const { inbox } = setup();
  const server = await startInboxMcp({ inbox });
  t.after(() => server.stop());
  const url = new URL(server.url);
  assert.equal(url.hostname, "127.0.0.1");
  assert.notEqual(url.port, "");
  assert.equal(url.pathname, PATH);
});

test("no token, a made-up token or a closed task's token is refused; each token speaks only for its own task", async (t) => {
  const { inbox } = setup();
  const server = await startInboxMcp({ inbox });
  t.after(() => server.stop());
  const one = server.open("t1");
  const two = server.open("t2");
  assert.equal((await call(server.url, { body: { jsonrpc: "2.0", id: 1, method: "tools/list" } })).status, 401);
  assert.equal((await rpc(server.url, "0".repeat(64), "tools/list")).status, 401);
  assert.equal((await rpc(server.url, "not-hex", "tools/list")).status, 401);
  assert.equal((await rpc(server.url, one.token, "tools/list")).status, 200);
  // Which task is writing comes from the token, never from what the agent says.
  const r = await rpc(server.url, two.token, "tools/call", { name: "send_message", arguments: { to: "task:t1", text: "hello from two" } });
  const out = JSON.parse(r.body.result.content[0].text);
  assert.equal(out.state, "held");
  assert.equal(inbox.get(out.id).from.address, "task:t2");
  server.close("t2");
  assert.equal((await rpc(server.url, two.token, "tools/list")).status, 401);
  assert.equal(server.tokens(), 1);
  // A task opened again gets a new token; the old one stops working.
  const again = server.open("t1");
  assert.notEqual(again.token, one.token);
  assert.equal((await rpc(server.url, one.token, "tools/list")).status, 401);
});

test("a browser's request (any Origin) or another host name is refused, so a web page cannot reach it", async (t) => {
  const { inbox } = setup();
  const server = await startInboxMcp({ inbox });
  t.after(() => server.stop());
  const { token } = server.open("t1");
  const port = new URL(server.url).port;
  const r1 = await call(server.url, { headers: { authorization: `Bearer ${token}`, origin: "http://localhost:3000" }, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  assert.equal(r1.status, 403);
  const r2 = await call(server.url, { headers: { authorization: `Bearer ${token}`, host: `rebound.example:${port}` }, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  assert.equal(r2.status, 403);
  const r3 = await call(server.url, { method: "GET", headers: { authorization: `Bearer ${token}` } });
  assert.equal(r3.status, 405, "no event stream");
  const r4 = await call(server.url.replace(PATH, "/other"), { headers: { authorization: `Bearer ${token}` }, body: {} });
  assert.equal(r4.status, 404);
});

test("it speaks MCP: initialize, a notification, tools/list with three tools, and errors for the rest", async (t) => {
  const { inbox } = setup();
  const server = await startInboxMcp({ inbox });
  t.after(() => server.stop());
  const { token } = server.open("t1");
  const init = await rpc(server.url, token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(init.body.result.protocolVersion, "2025-06-18");
  assert.equal(init.body.result.serverInfo.name, "sochen-inbox");
  const old = await rpc(server.url, token, "initialize", { protocolVersion: "1999-01-01" });
  assert.equal(old.body.result.protocolVersion, "2025-06-18");
  const note = await call(server.url, { headers: { authorization: `Bearer ${token}` }, body: { jsonrpc: "2.0", method: "notifications/initialized" } });
  assert.equal(note.status, 202);
  const list = await rpc(server.url, token, "tools/list");
  assert.deepEqual(list.body.result.tools.map((x) => x.name), ["send_message", "list_inbox", "ask_person"]);
  assert.equal(TOOLS.length, 3);
  const unknown = await rpc(server.url, token, "resources/list");
  assert.equal(unknown.body.error.code, -32601);
  const bad = await call(server.url, { headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: null });
  assert.equal(bad.status, 400);
});

test("the tools: list_inbox, ask_person into Needs you, and a refused or too-long message comes back as an error result", async (t) => {
  const { inbox } = setup();
  const server = await startInboxMcp({ inbox });
  t.after(() => server.stop());
  const { token } = server.open("t1");
  const listed = await rpc(server.url, token, "tools/call", { name: "list_inbox", arguments: {} });
  const book = JSON.parse(listed.body.result.content[0].text);
  assert.equal(book.you, "task:t1");
  assert.deepEqual(book.addresses.map((a) => a.address), ["me", "task:t2"]);
  const asked = await rpc(server.url, token, "tools/call", { name: "ask_person", arguments: { question: "Keep the old API?" } });
  assert.equal(JSON.parse(asked.body.result.content[0].text).state, "asked");
  assert.equal(inbox.needs()[0].kind, "inbox-question");
  const long = await rpc(server.url, token, "tools/call", { name: "send_message", arguments: { to: "me", text: "x".repeat(9_000) } });
  assert.equal(long.body.result.isError, true);
  assert.match(long.body.result.content[0].text, /at most 8,000 characters/);
  const nobody = await rpc(server.url, token, "tools/call", { name: "send_message", arguments: { to: "someone else", text: "hi" } });
  assert.equal(nobody.body.result.isError, true);
});

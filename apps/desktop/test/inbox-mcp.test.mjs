/**
 * The inbox's MCP server: loopback only, a token per task that says which
 * task is calling, nothing for a browser, and the three tools.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { openStore } from "@sochen/store";
import { Inbox, MAX_ASKS, MAX_PENDING } from "../main/inbox.mjs";
import { MAX_BATCH, PATH, TOOLS, startInboxMcp } from "../main/inbox-mcp.mjs";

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
  // Its one resource is the inbox's own app view (inbox-app.mjs; mcp-apps.test.mjs).
  const resources = await rpc(server.url, token, "resources/list");
  assert.deepEqual(resources.body.result.resources.map((r) => r.uri), ["ui://sochen-inbox/inbox.html"]);
  const unknown = await rpc(server.url, token, "prompts/list");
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

/** A POST of `text` exactly as given, for bodies JSON.stringify would not make. */
function raw(url, token, text) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
    });
    req.on("error", reject);
    req.end(text);
  });
}

test("a body that is no request (null, [null], a number, a string) gets a JSON-RPC error, never a hang", async (t) => {
  const { inbox } = setup();
  const server = await startInboxMcp({ inbox });
  t.after(() => server.stop());
  const { token } = server.open("t1");
  for (const text of ["null", "7", '"hello"', "true"]) {
    const r = await raw(server.url, token, text);
    assert.equal(r.status, 200, text);
    assert.deepEqual(r.body, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "not a JSON-RPC request" } }, text);
  }
  const batch = await raw(server.url, token, '[null, 1, [], {"jsonrpc":"2.0","id":3,"method":"ping"}]');
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.body.map((a) => [a.id, a.error?.code ?? "ok"]), [[null, -32600], [null, -32600], [null, -32600], [3, "ok"]]);
  // A request whose id is an object is answered with no id, not with the object back.
  const odd = await raw(server.url, token, '{"jsonrpc":"2.0","id":{"x":1},"method":"nope"}');
  assert.equal(odd.body.id, null);
  // And it still answers.
  assert.equal((await rpc(server.url, token, "ping")).status, 200);
});

test("a batch holds at most MAX_BATCH requests; an empty or bigger one is refused whole", async (t) => {
  const { inbox } = setup();
  const server = await startInboxMcp({ inbox });
  t.after(() => server.stop());
  const { token } = server.open("t1");
  const ping = (id) => ({ jsonrpc: "2.0", id, method: "ping" });
  const empty = await raw(server.url, token, "[]");
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error.code, -32600);
  const big = await raw(server.url, token, JSON.stringify(Array.from({ length: MAX_BATCH + 1 }, (_, i) => ping(i))));
  assert.equal(big.status, 400);
  assert.match(big.body.error.message, new RegExp(`at most ${MAX_BATCH} requests`));
  const ok = await raw(server.url, token, JSON.stringify(Array.from({ length: MAX_BATCH }, (_, i) => ping(i))));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.length, MAX_BATCH);
});

test("an agent may have only MAX_PENDING messages waiting, and ask only MAX_ASKS questions a minute; the tool says why", async (t) => {
  let now = Date.parse("2026-12-01T10:00:00Z");
  const tasks = new Map([
    ["t1", { id: "t1", name: "Add multiply", label: "Claude Code", named: true, interactive: false, status: "working", blocked: false }],
    ["t2", { id: "t2", name: "Write docs", label: "Claude Code", named: true, interactive: false, status: "working", blocked: false }],
  ]);
  const inbox = new Inbox({
    store: openStore(":memory:"),
    tasks: { get: (id) => tasks.get(id) ?? null, list: () => [...tasks.values()], prompt: () => {} },
    team: { ready: () => false, nameOf: () => null, mates: () => [], shared: () => false, send: async () => {} },
    person: () => "Riya",
    now: () => now,
  });
  const server = await startInboxMcp({ inbox });
  t.after(() => server.stop());
  const { token } = server.open("t1");
  const tool = async (name, args) => (await rpc(server.url, token, "tools/call", { name, arguments: args })).body.result;

  // Questions: MAX_ASKS in a minute, then a clear error; a minute later, again.
  for (let i = 0; i < MAX_ASKS; i++) assert.equal((await tool("ask_person", { question: `q${i}?` })).isError, undefined);
  const sixth = await tool("ask_person", { question: "one more?" });
  assert.equal(sixth.isError, true);
  assert.match(sixth.content[0].text, new RegExp(`asked the person ${MAX_ASKS} questions in the last minute, and ${MAX_ASKS} is the most`));
  now += 61_000;
  assert.equal((await tool("ask_person", { question: "later?" })).isError, undefined);

  // Messages waiting on someone, questions included: at most MAX_PENDING.
  const waiting = () => inbox.all().filter((m) => m.from.address === "task:t1" && ["held", "asked", "queued"].includes(m.state)).length;
  while (waiting() < MAX_PENDING) assert.equal((await tool("send_message", { to: "task:t2", text: `note ${waiting()}` })).isError, undefined);
  const over = await tool("send_message", { to: "task:t2", text: "one too many" });
  assert.equal(over.isError, true);
  assert.match(over.content[0].text, new RegExp(`${MAX_PENDING} of this task's messages are still waiting`));
  // A batch cannot get round it: each call in it is counted.
  const batch = await raw(server.url, token, JSON.stringify([1, 2, 3].map((id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "send_message", arguments: { to: "task:t2", text: "x" } } }))));
  assert.ok(batch.body.every((a) => a.result.isError === true));
  assert.equal(waiting(), MAX_PENDING);
  // Once the person deals with one, there is room for one more.
  inbox.drop(inbox.all().find((m) => m.from.address === "task:t1" && m.state === "held").id);
  assert.equal((await tool("send_message", { to: "task:t2", text: "room now" })).isError, undefined);
  // Needs you holds just those: the flood stopped at the tool.
  assert.equal(inbox.needs().length, MAX_PENDING);
});

test("the browser tools go only to a task a person started: not a workflow, factory, schedule, queue, handoff, message, teammate or restart", async (t) => {
  const { inbox } = setup();
  const calls = [];
  const browser = {
    toolsOn: () => true,
    tools: () => [{ name: "browser_open", description: "x", inputSchema: { type: "object" } }],
    grant: (task, sid) => (calls.push(["grant", task, sid]), true),
    grantState: () => "held",
    call: async (task, sid, name) => (calls.push(["call", task, name]), { content: [{ type: "text", text: "ok" }] }),
    revokeTask() {},
    revokeSid() {},
  };
  const server = await startInboxMcp({ inbox, browser });
  t.after(() => server.stop());
  const names = async (opened) => {
    const init = await rpc(server.url, opened.token, "initialize", { protocolVersion: "2025-06-18" });
    const sid = init.headers["mcp-session-id"];
    const r = await call(server.url, { headers: { authorization: `Bearer ${opened.token}`, "mcp-session-id": sid }, body: { jsonrpc: "2.0", id: 2, method: "tools/list" } });
    return { sid, names: r.body.result.tools.map((x) => x.name) };
  };
  const person = server.open("t1", { by: "person" });
  assert.equal(person.browser, true);
  const mine = await names(person);
  assert.ok(mine.names.includes("browser_open"));
  for (const by of ["workflow", "factory", "schedule", "queue", "review", "handoff", "message", "teammate", "restart", null, undefined]) {
    const opened = server.open("t2", { by });
    assert.equal(opened.browser, false, String(by));
    const other = await names(opened);
    assert.ok(!other.names.some((n) => n.startsWith("browser_")), `${by} is offered no browser tool`);
    const r = await call(server.url, { headers: { authorization: `Bearer ${opened.token}`, "mcp-session-id": other.sid }, body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "browser_open", arguments: { url: "https://example.com/" } } } });
    assert.equal(r.body.result.isError, true, String(by));
    assert.match(r.body.result.content[0].text, /started by something else/);
  }
  assert.deepEqual(calls.filter((c) => c[0] === "call"), [], "no browser call reached the browser for a task nobody was watching");
  assert.ok(calls.some((c) => c[0] === "grant" && c[1] === "t1"));
  assert.ok(!calls.some((c) => c[0] === "grant" && c[1] === "t2"));
});

test("a handed-over tab's tools are offered to a Claude task a person started in ask or read-only, and run only on the connection that holds them", async (t) => {
  const { inbox } = setup();
  const calls = [];
  const browser = {
    toolsOn: () => true,
    tools: () => [],
    grant: () => true,
    grantState: () => "held",
    call: async (task, sid, name) => (calls.push(["call", task, sid, name]), { content: [{ type: "text", text: "ok" }] }),
    revokeTask() {},
    revokeSid() {},
    handover: {
      tools: [{ name: "handover_read", description: "x", inputSchema: { type: "object" } }],
      connectionGone: (task, sid) => calls.push(["gone", task, sid]),
      holds: () => false,
      connectionRefused: (task) => calls.push(["refused", task]),
      boundSid: () => null,
    },
  };
  const server = await startInboxMcp({ inbox, browser, platform: "linux" });
  t.after(() => server.stop());
  const connect = async (opened) => {
    const init = await rpc(server.url, opened.token, "initialize", { protocolVersion: "2025-06-18" });
    const sid = init.headers["mcp-session-id"];
    const list = await call(server.url, { headers: { authorization: `Bearer ${opened.token}`, "mcp-session-id": sid }, body: { jsonrpc: "2.0", id: 2, method: "tools/list" } });
    return { sid, names: list.body.result.tools.map((x) => x.name) };
  };
  const callTool = (opened, sid, name) => call(server.url, { headers: { authorization: `Bearer ${opened.token}`, ...(sid ? { "mcp-session-id": sid } : {}) }, body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: { tabId: 1 } } } });

  for (const permission of ["ask", "read-only"]) {
    const o = server.open("t1", { by: "person", agent: "claude", permission });
    const c = await connect(o);
    assert.ok(c.names.includes("handover_read"), permission);
  }
  for (const kind of [{ agent: "codex", permission: "ask" }, { agent: "acp", permission: "ask" }, { agent: "claude", permission: "edits" }]) {
    const o = server.open("t1", { by: "person", ...kind });
    const c = await connect(o);
    assert.ok(!c.names.includes("handover_read"), JSON.stringify(kind));
    assert.equal((await callTool(o, c.sid, "handover_read")).body.result.isError, true);
  }
  const unattended = server.open("t2", { by: "queue", agent: "claude", permission: "ask" });
  assert.ok(!(await connect(unattended)).names.includes("handover_read"));

  // The bearer token alone, with no session or a session of another task, reaches nothing.
  const mine = server.open("t1", { by: "person", agent: "claude", permission: "ask" });
  const other = server.open("t2", { by: "person", agent: "claude", permission: "ask" });
  const a = await connect(mine);
  const b = await connect(other);
  calls.length = 0;
  assert.equal((await callTool(mine, null, "handover_read")).status, 404);
  assert.equal((await callTool(mine, b.sid, "handover_read")).status, 404);
  assert.deepEqual(calls.filter((c) => c[0] === "call"), []);
  const ok = await callTool(mine, a.sid, "handover_read");
  assert.equal(ok.body.result.content[0].text, "ok");
  assert.deepEqual(calls.at(-1), ["call", "t1", a.sid, "handover_read"]);
  // Ending the session tells the handover.
  await call(server.url, { method: "DELETE", headers: { authorization: `Bearer ${mine.token}`, "mcp-session-id": a.sid } });
  assert.ok(calls.some((c) => c[0] === "gone" && c[1] === "t1" && c[2] === a.sid));
});

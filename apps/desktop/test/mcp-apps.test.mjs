/**
 * MCP Apps: the board's own server offers a `ui://` view for list_inbox, the host reads it
 * through the same path any server's would take, serves it under the board's own policy,
 * and a view acts only through the board, after the person's click.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { openStore } from "@sochen/store";
import { Inbox } from "../main/inbox.mjs";
import { TOOLS, callTool, readResource, startInboxMcp, withViews } from "../main/inbox-mcp.mjs";
import { APP_LIMITS, APP_MIME, CLICK_MS, McpAppHost, PRESS_MATCH_MS, Presses, UI_EXTENSION, appCsp, splitToolName, startAppServer } from "../main/mcp-apps.mjs";
import { INBOX_APP_URI } from "../main/inbox-app.mjs";
import { partView } from "../main/thread-feed.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

function inboxFor() {
  const tasks = new Map([["t1", { id: "t1", name: "Add a cache", label: "Claude Code", named: true, interactive: false, status: "done", blocked: false }]]);
  return new Inbox({
    store: openStore(":memory:"),
    tasks: { get: (id) => tasks.get(id) ?? null, list: () => [...tasks.values()], prompt: () => {} },
    team: { ready: () => false, nameOf: () => null, mates: () => [], shared: () => false, send: async () => {} },
    person: () => "Riya",
  });
}

function post(url, token, body) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(body.sid ? { "mcp-session-id": body.sid } : {}) } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ sid: res.headers["mcp-session-id"], body: data ? JSON.parse(data) : null }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body.msg));
  });
}

function get(url, headers = {}) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: headers.method ?? "GET", headers: { "sec-fetch-dest": "iframe", ...headers } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("the inbox server names list_inbox's view only to a client that shows apps, and serves it as a ui:// resource", async (t) => {
  const server = await startInboxMcp({ inbox: inboxFor() });
  t.after(() => server.stop());
  const { token } = server.open("t1");
  const session = async (capabilities) => {
    const init = await post(server.url, token, { msg: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities } } });
    return { sid: init.sid, init: init.body.result };
  };
  const plain = await session({});
  const tools = (await post(server.url, token, { sid: plain.sid, msg: { jsonrpc: "2.0", id: 2, method: "tools/list" } })).body.result.tools;
  assert.equal(tools.find((x) => x.name === "list_inbox")._meta, undefined, "an agent's CLI that shows no apps pays nothing for it");

  const apps = await session({ extensions: { [UI_EXTENSION]: { mimeTypes: [APP_MIME] } } });
  assert.deepEqual(apps.init.capabilities.resources, { listChanged: false });
  const named = (await post(server.url, token, { sid: apps.sid, msg: { jsonrpc: "2.0", id: 2, method: "tools/list" } })).body.result.tools;
  assert.deepEqual(named.find((x) => x.name === "list_inbox")._meta, { ui: { resourceUri: INBOX_APP_URI, visibility: ["model", "app"] } });
  assert.deepEqual(named.filter((x) => x._meta).map((x) => x.name), ["list_inbox"], "no other tool has a view, nor may a view call it");

  const listed = (await post(server.url, token, { sid: apps.sid, msg: { jsonrpc: "2.0", id: 3, method: "resources/list" } })).body.result.resources;
  assert.deepEqual(listed.map((r) => [r.uri, r.mimeType]), [[INBOX_APP_URI, APP_MIME]]);
  const got = (await post(server.url, token, { sid: apps.sid, msg: { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: INBOX_APP_URI } } })).body.result.contents[0];
  assert.equal(got.mimeType, APP_MIME);
  assert.match(got.text, /^<!doctype html>/);
  const missing = (await post(server.url, token, { sid: apps.sid, msg: { jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "ui://sochen-inbox/../../etc" } } })).body;
  assert.equal(missing.error.code, -32002);
});

test("the view draws what it is sent as text and asks for nothing on its own", () => {
  const html = readResource(INBOX_APP_URI).contents[0].text;
  assert.doesNotMatch(html, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|fetch\(|XMLHttpRequest|WebSocket|<link|<img|src=|https?:\/\//);
  // Its only request besides ui/initialize is the Refresh button's, from a click.
  assert.deepEqual([...html.matchAll(/request\("([\w/]+)"/g)].map((m) => m[1]), ["tools/call", "ui/initialize"]);
  assert.match(html, /refresh\.addEventListener\("click", \(\) => \{[^}]*request\("tools\/call", \{ name: "list_inbox"/);
  assert.match(html, /if \(e\.source !== window\.parent\) return;/);
});

test("tool names from every driver are read as their server and tool, and only the board's own view is marked in a thread", () => {
  assert.deepEqual(splitToolName("mcp__sochen-inbox__list_inbox"), { server: "sochen-inbox", tool: "list_inbox" });
  assert.deepEqual(splitToolName("sochen_inbox.list_inbox"), { server: "sochen-inbox", tool: "list_inbox" });
  assert.deepEqual(splitToolName("mcp__github__create_issue"), { server: "github", tool: "create_issue" });
  assert.equal(splitToolName("Read"), null);
  const view = (name) => partView({ kind: "tool", tool: { id: "x", name, input: {}, status: "completed" } }).tool.app;
  assert.equal(view("mcp__sochen-inbox__list_inbox"), true);
  assert.equal(view("sochen_inbox.list_inbox"), true);
  assert.equal(view("mcp__sochen-inbox__send_message"), undefined);
  assert.equal(view("mcp__other__list_inbox"), undefined, "another server's tool of the same name is not the board's");
});

function hostWith({ html = readResource(INBOX_APP_URI).contents[0].text, mimeType = APP_MIME, now = () => 0 } = {}) {
  const served = new Map();
  const revoked = [];
  const calls = [];
  const host = new McpAppHost({
    servers: new Map([["sochen-inbox", {
      tools: () => withViews(TOOLS),
      read: (uri) => ({ contents: [{ uri, mimeType, text: html }] }),
      call: (taskId, name, args) => {
        calls.push({ taskId, name, args });
        return { content: [{ type: "text", text: "{}" }] };
      },
    }]]),
    serve: (h) => {
      const token = `v${served.size + 1}`;
      served.set(token, h);
      return { token, url: `http://127.0.0.1:1/view/${token}` };
    },
    revoke: (token) => revoked.push(token),
    now,
  });
  return { host, served, revoked, calls };
}

const done = { name: "mcp__sochen-inbox__list_inbox", input: {}, result: '{"you":"task:t1","messages":[]}', status: "completed", isError: false };

test("a view is served only for a tool call that finished well, from the server's own resource of the right type", async () => {
  const { host, served } = hostWith();
  const app = await host.open("t1", done);
  assert.equal(app.view, "v1");
  assert.deepEqual(app.result, { content: [{ type: "text", text: done.result }] });
  assert.equal(app.tool.name, "list_inbox");
  assert.equal(served.size, 1);
  await assert.rejects(host.open("t1", { ...done, status: "in_progress" }), /not finished/);
  await assert.rejects(host.open("t1", { ...done, isError: true }), /not finished/);
  await assert.rejects(host.open("t1", { ...done, name: "mcp__sochen-inbox__send_message" }), /no view/);
  await assert.rejects(host.open("t1", { ...done, name: "mcp__elsewhere__list_inbox" }), /no view/);
  await assert.rejects(hostWith({ mimeType: "text/html" }).host.open("t1", done), /not text\/html;profile=mcp-app/);
  await assert.rejects(hostWith({ html: "x".repeat(APP_LIMITS.html + 1) }).host.open("t1", done), /larger than/);
});

test("a view may call only a tool its server marks for apps, as its own task, a few times a minute", async () => {
  let clock = 0;
  const { host, calls, revoked } = hostWith({ now: () => clock });
  const app = await host.open("t1", done);
  for (const name of ["send_message", "ask_person", "show_ui", "start_helper", "browser_open", "nope"]) await assert.rejects(host.call(app.view, name, {}), /not a tool this view may call/);
  await host.call(app.view, "list_inbox", ["not", "an", "object"]);
  assert.deepEqual(calls, [{ taskId: "t1", name: "list_inbox", args: {} }]);
  for (let i = 1; i < APP_LIMITS.callsPerMinute; i++) await host.call(app.view, "list_inbox", {});
  await assert.rejects(host.call(app.view, "list_inbox", {}), /too often/);
  clock = 61_000;
  await host.call(app.view, "list_inbox", {});
  host.forget("t1");
  assert.deepEqual(revoked, [app.view]);
  await assert.rejects(host.call(app.view, "list_inbox", {}), /closed/);
});

test("the views' server answers a frame only, with a CSP that reaches nothing and is sandboxed again", async (t) => {
  const views = await startAppServer({ ancestors: () => "http://127.0.0.1:5555" });
  t.after(() => views.stop());
  const { url, token } = views.serve("<!doctype html><p>hi</p>");
  const ok = await get(url);
  assert.equal(ok.status, 200);
  assert.equal(ok.body, "<!doctype html><p>hi</p>");
  const csp = ok.headers["content-security-policy"];
  assert.equal(csp, appCsp("http://127.0.0.1:5555"));
  for (const d of ["default-src 'none'", "connect-src 'none'", "frame-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-ancestors http://127.0.0.1:5555", "sandbox allow-scripts"]) assert.ok(csp.includes(d), d);
  assert.doesNotMatch(csp, /allow-same-origin|https?:\/\/(?!127\.0\.0\.1:5555)/);
  assert.equal(ok.headers["x-content-type-options"], "nosniff");
  assert.equal((await get(url, { "sec-fetch-dest": "script" })).status, 403);
  assert.equal((await get(url, { host: `localhost:${views.port}` })).status, 403);
  assert.equal((await get(url, { method: "POST" })).status, 404);
  assert.equal((await get(`${views.origin}/view/${"0".repeat(32)}`)).status, 404);
  views.revoke(token);
  assert.equal((await get(url)).status, 404);
  assert.equal(views.owns(url), true);
  assert.equal(views.owns("http://127.0.0.1:1/view/x"), false);
});

test("the page frames a view sealed, and lets a link or a tool call through only after the person's click", () => {
  const page = read("../renderer/src/McpApp.tsx");
  const frame = page.slice(page.indexOf("<iframe"), page.indexOf("/>", page.indexOf("<iframe")));
  assert.match(frame, /sandbox="allow-scripts"\n/);
  assert.doesNotMatch(frame, /allow-same-origin|allow-popups|allow-forms|allow-top-navigation|allow-modals/);
  assert.equal([...page.matchAll(/^\s+sandbox=/gm)].length, 1, "one frame, one sandbox");
  assert.match(frame, /credentialless/);
  assert.match(frame, /referrerPolicy="no-referrer"/);
  // Messages are taken from that frame's window only.
  assert.match(page, /if \(e\.source !== frame\.contentWindow\) return;/);
  // Both actions use up a click first, and say to main when the focus went into the frame.
  assert.match(page, /case "ui\/open-link": \{\s+if \(!request\) return;\s+const at = clicked\(\);\s+if \(!at\) return fail[^\n]+\n\s+const r = await api\(\)\.mcpAppOpenLink\(String\(p\.url \?\? ""\), at\);/);
  assert.match(page, /case "tools\/call": \{\s+if \(!request\) return;\s+const at = clicked\(\);\s+if \(!at\) \{[\s\S]*?api\(\)\.mcpAppCall\(app\.view, String\(p\.name \?\? ""\), p\.arguments \?\? \{\}, at\)/);
  // Nothing goes to the agent from a view.
  assert.doesNotMatch(page, /case "ui\/message"|case "ui\/update-model-context"|api\(\)\.(prompt|steer|enqueue|answer|act|merge)\(/);
  const calls = [...page.matchAll(/api\(\)\.(\w+)\(/g)].map((m) => m[1]).sort();
  assert.deepEqual([...new Set(calls)], ["mcpAppCall", "mcpAppClose", "mcpAppOpen", "mcpAppOpenLink"]);

  // main keeps a view's frame on its own address, and lets it load nothing but its own document.
  const main = read("../main/index.mjs");
  // And main lets a view's request through only on a real press of the main window's mouse, matched with the focus.
  assert.match(main, /full\.webContents\.on\("before-mouse-event", \(_event, mouse\) => \{\s+if \(mouse\.type === "mouseDown"\) presses\.press\(\);/);
  assert.match(main, /handle\("mcpApp:openLink", \(url, focusedAt\) => \{\s+if \(!presses\.take\(focusedAt\)\) throw/);
  assert.match(main, /handle\("mcpApp:call", async \(view, name, args, focusedAt\) => \{\s+if \(!mcpApps\)[^\n]+\n\s+if \(!presses\.take\(focusedAt\)\) throw/);
  assert.match(main, /channel\.startsWith\("mcpApp:"\)\) && !\(event\.senderFrame && event\.senderFrame === event\.sender\.mainFrame/);
  assert.match(main, /if \(appViews\.owns\(from\) && !appViews\.owns\(event\.url\)\) \{\s+event\.preventDefault\(\);/);
  assert.match(main, /if \(appViews\.owns\(from\) && !\(details\.resourceType === "subFrame" && appViews\.owns\(details\.url\)\)\) \{/);
  // What the view is opened with is the builder's own record of the call, found by its id in that task: never the page's.
  assert.match(main, /handle\("mcpApp:open", async \(taskId, toolId\) => \{[\s\S]*?const s = ownTask\(String\(taskId\)\);[\s\S]*?p\.tool\?\.id === String\(toolId\)[\s\S]*?return mcpApps\.open\(s\.id, call\);/);
});

test("a view's tool call is the inbox's own call, as the task", async () => {
  const inbox = inboxFor();
  const r = await callTool(inbox, "t1", "list_inbox", {});
  assert.equal(JSON.parse(r.content[0].text).you, "task:t1");
});

test("a view's request goes through only with a real press of the window's mouse, as the focus went into it, once", () => {
  let now = 1_000_000;
  const p = new Presses({ now: () => now });
  assert.equal(p.take(now), false, "no press, no request");
  p.press();
  const pressed = now;
  now += 50;
  assert.equal(p.take(pressed + 40), true);
  assert.equal(p.take(pressed + 40), false, "one press, one request");
  p.press();
  assert.equal(p.take(now + PRESS_MATCH_MS + 1), false, "the focus went in long after the press: not that press");
  p.press();
  assert.equal(p.take("soon"), false);
  p.press();
  now += CLICK_MS + 1;
  assert.equal(p.take(now - CLICK_MS - 1), false, "too long ago");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createClient } from "../src/client.mjs";
import { serveFake } from "./fake-api.mjs";

const TOKEN = "t0k3n";

test("the full session flow maps requests and responses", async (t) => {
  const fake = await serveFake({ token: TOKEN });
  t.after(fake.close);
  const ctx = createClient({ baseUrl: fake.baseUrl, token: TOKEN });

  const s = await ctx.startSession({ repo: "acme/widgets", harness: "test", root: "/work/widgets" });
  assert.deepEqual(s, { available: true, sessionId: "s1-fake" });
  const ev = await ctx.addEvents(s.sessionId, [
    { tool: "bash", args: { command: "npm test" }, output: "TypeError: widget is not a function", isError: true },
    { tool: "read", args: { path: "src/widget.js" }, output: "export const widget = 1;" },
  ]);
  assert.deepEqual(ev, { available: true, steps: 2 });
  const c = await ctx.compact(s.sessionId, { keepRecentTokens: 2000, budgetTokens: 1000 });
  assert.equal(c.available, true);
  assert.match(c.summary, /paged out/);
  assert.equal(c.kept[0].action, "open src/widget.js");
  assert.deepEqual([c.evictedSteps, c.evictedTokens, c.keptTokens, c.inMemory], [4, 900, 120, ["File:src/gadget.js"]]);
  const r = await ctx.recall(s.sessionId, "widget", { k: 2 });
  assert.equal(r.items.length, 1);
  assert.deepEqual(await ctx.check(s.sessionId, "npm run lint"), { available: true, warning: null });
  assert.match((await ctx.check(s.sessionId, "npm test")).warning, /already failed/);
  const e = await ctx.endSession(s.sessionId, { resolved: true });
  assert.equal(e.learned.fixed_by, 1);

  // What went over the wire.
  const [create, events, compact, recall] = fake.log;
  assert.ok(fake.log.every((r) => r.headers.authorization === `Bearer ${TOKEN}`));
  assert.deepEqual(create.body, { repo: "acme/widgets", harness: "test", model: "", root: "/work/widgets" });
  assert.deepEqual(events.body.events[0], { tool: "bash", args: { command: "npm test" }, output: "TypeError: widget is not a function", is_error: true, thought: "" });
  assert.deepEqual(compact.body, { keep_recent_tokens: 2000, budget_tokens: 1000 });
  assert.deepEqual(recall.query, { q: "widget", k: "2" });
  assert.deepEqual(fake.log.at(-1).body, { resolved: true });
});

test("session ids are escaped into the path", async (t) => {
  const fake = await serveFake({ token: TOKEN });
  t.after(fake.close);
  const ctx = createClient({ baseUrl: fake.baseUrl + "/", token: TOKEN });
  await ctx.check("a/b c", "ls");
  assert.equal(fake.log[0].path, "/v1/sessions/a%2Fb%20c/check");
});

test("a wrong token is not available, not a throw", async (t) => {
  const fake = await serveFake({ token: TOKEN });
  t.after(fake.close);
  const ctx = createClient({ baseUrl: fake.baseUrl, token: "wrong" });
  const r = await ctx.startSession({ repo: "acme/widgets" });
  assert.equal(r.available, false);
  assert.match(r.reason, /401.*bearer/);
});

test("server errors and odd bodies are not available", async (t) => {
  const fake = await serveFake({
    token: TOKEN,
    override: (method, path) => {
      if (path.endsWith("/compact")) return { status: 400, body: { error: "unknown session s9" } };
      if (path.endsWith("/recall")) return { status: 500, body: "boom" };
      if (path === "/v1/sessions") return { status: 200, body: { nope: true } };
      return null;
    },
  });
  t.after(fake.close);
  const ctx = createClient({ baseUrl: fake.baseUrl, token: TOKEN });
  assert.deepEqual(await ctx.compact("s9"), { available: false, reason: "context server answered 400: unknown session s9" });
  assert.deepEqual(await ctx.recall("s9", "x"), { available: false, reason: "context server answered 500" });
  assert.deepEqual(await ctx.startSession({ repo: "r" }), { available: false, reason: "context server sent no session id" });
});

test("nothing listening is not available", async () => {
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  const ctx = createClient({ baseUrl: `http://127.0.0.1:${port}`, token: TOKEN });
  const r = await ctx.addEvents("s1", []);
  assert.equal(r.available, false);
  assert.match(r.reason, /unreachable/);
});

test("a slow server times out as not available", async (t) => {
  const server = createServer(() => {}); // never answers
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  });
  const ctx = createClient({ baseUrl: `http://127.0.0.1:${server.address().port}`, token: TOKEN, timeoutMs: 100 });
  const r = await ctx.check("s1", "ls");
  assert.equal(r.available, false);
  assert.match(r.reason, /no answer within 100 ms/);
});

test("once the owner says the server is down, calls do not touch the network", async () => {
  let calls = 0;
  const fetch = async () => {
    calls++;
    throw new Error("should not be called");
  };
  const ctx = createClient({ baseUrl: "http://127.0.0.1:9", token: TOKEN, fetch, down: () => "the context server exited (code 1)" });
  assert.deepEqual(await ctx.endSession("s1"), { available: false, reason: "the context server exited (code 1)" });
  assert.equal(calls, 0);
});

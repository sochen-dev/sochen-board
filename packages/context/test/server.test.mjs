import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { databasePath, serverEnv, startContext } from "../src/server.mjs";

const FAKE = fileURLToPath(new URL("./fake-server.mjs", import.meta.url));
const fake = (mode, report) => ({ command: process.execPath, args: [FAKE, `--mode=${mode}`, ...(report ? [`--report=${report}`] : [])] });

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "sochen-context-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function allNotAvailable(ctx) {
  const results = await Promise.all([
    ctx.startSession({ repo: "acme/widgets" }),
    ctx.addEvents("s1", [{ tool: "bash", args: { command: "ls" }, output: "" }]),
    ctx.compact("s1"),
    ctx.recall("s1", "widget"),
    ctx.check("s1", "ls"),
    ctx.endSession("s1", { resolved: true }),
  ]);
  for (const r of results) {
    assert.equal(r.available, false);
    assert.equal(typeof r.reason, "string");
  }
  return results;
}

test("no binary anywhere: every call is not available and nothing is spawned", async (t) => {
  const dataDir = await tempDir(t);
  let spawned = 0;
  const ctx = await startContext({ dataDir, env: { PATH: "" }, exists: () => false, spawn: () => spawned++ });
  assert.equal(ctx.available, false);
  assert.match(ctx.reason, /PATH/);
  const [first] = await allNotAvailable(ctx);
  assert.equal(first.reason, ctx.reason);
  assert.equal(spawned, 0);
  await ctx.close();
});

test("a binary path from settings that does not exist is not available", async (t) => {
  const dataDir = await tempDir(t);
  const ctx = await startContext({ dataDir, binary: join(dataDir, "missing-server") });
  assert.equal(ctx.available, false);
  assert.match(ctx.reason, /missing-server/);
  await allNotAvailable(ctx);
});

test("a binary that cannot be executed is not available", async (t) => {
  const dataDir = await tempDir(t);
  const ctx = await startContext({ dataDir, binary: { command: join(dataDir, "nope", "server") }, startTimeoutMs: 2_000 });
  assert.equal(ctx.available, false);
  assert.match(ctx.reason, /could not start|exited/);
});

test("starts on 127.0.0.1 with a fresh port and token, sqlite under the data folder", async (t) => {
  const dataDir = await tempDir(t);
  const report = join(dataDir, "report.json");
  const env = { ...process.env, SOME_API_KEY: "must-not-leak", PAGEFAULT_STORE: "remote" };
  const ctx = await startContext({ dataDir, env, binary: fake("ok", report) });
  t.after(() => ctx.close());
  assert.equal(ctx.available, true, ctx.reason);
  assert.equal(ctx.reason, null);
  assert.match(ctx.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);

  const seen = JSON.parse(await readFile(report, "utf8"));
  assert.equal(seen.env.PAGEFAULT_HOST, "127.0.0.1");
  assert.equal(seen.env.PORT, new URL(ctx.baseUrl).port);
  assert.match(seen.env.PAGEFAULT_API_KEY, /^[0-9a-f]{64}$/);
  assert.equal(seen.env.PAGEFAULT_STORE, "sqlite");
  assert.equal(seen.env.PAGEFAULT_DB, databasePath(dataDir));
  assert.equal(seen.env.PAGEFAULT_DASHBOARD, "0");
  assert.equal(seen.env.SOME_API_KEY, undefined);
  // The token is never on the command line, where other processes can read it.
  assert.ok(!seen.argv.some((a) => a.includes(seen.env.PAGEFAULT_API_KEY)));
  assert.ok(existsSync(join(dataDir, "context")));

  const s = await ctx.startSession({ repo: "acme/widgets" });
  assert.equal(s.available, true);
  assert.equal((await ctx.addEvents(s.sessionId, [{ tool: "read", args: { path: "src/widget.js" }, output: "x" }])).steps, 1);
  assert.match((await ctx.compact(s.sessionId)).summary, /paged out/);
  assert.equal((await ctx.recall(s.sessionId, "widget")).items.length, 1);
  assert.equal((await ctx.check(s.sessionId, "ls")).warning, null);
  assert.equal((await ctx.endSession(s.sessionId)).available, true);

  // An outsider without the token is refused.
  const outsider = await fetch(`${ctx.baseUrl}/v1/sessions`, { method: "POST", body: "{}" });
  assert.equal(outsider.status, 401);

  await ctx.close();
  assert.equal(ctx.available, false);
  assert.match((await ctx.check(s.sessionId, "ls")).reason, /closed/);
  await ctx.close();
});

test("two starts get different ports and tokens", async (t) => {
  const dataDir = await tempDir(t);
  const [ra, rb] = [join(dataDir, "a.json"), join(dataDir, "b.json")];
  const a = await startContext({ dataDir, binary: fake("ok", ra) });
  const b = await startContext({ dataDir, binary: fake("ok", rb) });
  t.after(() => Promise.all([a.close(), b.close()]));
  assert.ok(a.available && b.available);
  assert.notEqual(a.baseUrl, b.baseUrl);
  const [ea, eb] = await Promise.all([ra, rb].map(async (f) => JSON.parse(await readFile(f, "utf8")).env));
  assert.notEqual(ea.PAGEFAULT_API_KEY, eb.PAGEFAULT_API_KEY);
});

test("a server that crashes at start is not available, with its stderr in the reason", async (t) => {
  const dataDir = await tempDir(t);
  const report = join(dataDir, "report.json");
  const ctx = await startContext({ dataDir, binary: fake("crash", report), attempts: 2 });
  assert.equal(ctx.available, false);
  assert.match(ctx.reason, /exited \(code 3\).*refusing to start/);
  await allNotAvailable(ctx);
});

test("a server that never gets healthy is stopped and not available", async (t) => {
  const dataDir = await tempDir(t);
  const report = join(dataDir, "report.json");
  const ctx = await startContext({ dataDir, binary: fake("hang", report), startTimeoutMs: 400 });
  assert.equal(ctx.available, false);
  assert.match(ctx.reason, /did not get healthy within 400 ms/);
  const { pid } = JSON.parse(await readFile(report, "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("a server that dies later turns every call into not available", async (t) => {
  const dataDir = await tempDir(t);
  const ctx = await startContext({ dataDir, binary: fake("die-after-health") });
  t.after(() => ctx.close());
  assert.equal(ctx.available, true, ctx.reason);
  for (let i = 0; i < 50 && ctx.available; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctx.available, false);
  assert.match(ctx.reason, /exited/);
  await allNotAvailable(ctx);
});

test("no data folder is not available", async () => {
  const ctx = await startContext({});
  assert.equal(ctx.available, false);
  await allNotAvailable(ctx);
});

test("the server environment keeps only what it needs, in any case", () => {
  const env = serverEnv(
    { Path: "/bin", SystemRoot: "C:\\Windows", VENDOR_API_KEY: "x", REMOTE_URL: "http://far.example", PAGEFAULT_DASHBOARD: "1" },
    { port: 4321, token: "tok", db: "/data/context/context.db" },
  );
  assert.deepEqual(env, {
    Path: "/bin",
    SystemRoot: "C:\\Windows",
    PAGEFAULT_HOST: "127.0.0.1",
    PORT: "4321",
    PAGEFAULT_API_KEY: "tok",
    PAGEFAULT_STORE: "sqlite",
    PAGEFAULT_DB: "/data/context/context.db",
    PAGEFAULT_DASHBOARD: "0",
  });
});

test("the server is told to stop once the app is gone", () => {
  const env = serverEnv({}, { port: 1, token: "t", db: "/d", parentPid: 4242 });
  assert.equal(env.PAGEFAULT_PARENT_PID, "4242");
  assert.equal("PAGEFAULT_PARENT_PID" in serverEnv({}, { port: 1, token: "t", db: "/d" }), false);
});

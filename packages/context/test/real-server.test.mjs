/**
 * The real pagefault-server, built from crates/pagefault, through this
 * package: a whole compaction round trip, and memory that outlives a
 * restart. Skipped when there is no build (`cargo build --release` at the
 * repo root makes one); CI builds it before the tests run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { bundledCandidates, databasePath, startContext } from "../src/index.mjs";

const built = bundledCandidates({ resourcesPath: undefined }).find((c) => existsSync(c.path))?.path ?? null;
const skip = built ? false : "no pagefault-server build in target/ (run cargo build --release)";

// Paths the invented agent saw; only text to the server, never opened.
const ROOT = "/repo";
const at = (...parts) => posix.join(ROOT, ...parts);

/** An invented session: a failing test, the files it points at, some unrelated reading. */
function failingStart() {
  return [
    {
      tool: "bash",
      args: { command: "pytest tests/test_auth.py" },
      output: `Traceback (most recent call last):\n  File "${at("src", "auth.py")}", line 12, in login\n    raise KeyError(user)\nKeyError: 'bob'`,
      isError: true,
    },
    { tool: "read", args: { path: at("src", "auth.py") }, output: "def login(user):\n    return USERS[user]\n".repeat(40) },
    { tool: "grep", args: { pattern: "USERS" }, output: "src/config.py:3:USERS = {}\nsrc/auth.py:1:from config import USERS" },
    { tool: "read", args: { path: at("src", "config.py") }, output: "USERS = {}\n".repeat(60) },
    ...Array.from({ length: 6 }, (_, j) => ({ tool: "read", args: { path: at("src", `widget_${j}.py`) }, output: "x = 1\n".repeat(120) })),
  ];
}

const fixed = [
  { tool: "edit", args: { path: at("src", "auth.py") }, output: "ok" },
  { tool: "bash", args: { command: "pytest tests/test_auth.py" }, output: "1 passed" },
];

/**
 * A data folder for one test. Servers passed to `own` are closed first, then
 * the folder goes, in one hook, even when an assertion failed: Windows will
 * not delete a database a running server still holds, and a server left
 * running keeps the test process alive.
 */
const owned = new WeakMap();
async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "sochen-context-real-"));
  const servers = [];
  owned.set(t, servers);
  t.after(async () => {
    for (const ctx of servers) await ctx.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return dir;
}
const own = (t, ctx) => (owned.get(t).push(ctx), ctx);

test("the real server reports its version", { skip }, () => {
  const out = execFileSync(built, ["--version"], { encoding: "utf8" });
  assert.match(out, /^pagefault \d+\.\d+\.\d+\s*$/);
});

test("a compaction round trip against the real server", { skip }, async (t) => {
  const dataDir = await tempDir(t);
  const ctx = own(t, await startContext({ dataDir, binary: built }));
  assert.equal(ctx.available, true, ctx.reason);

  const s = await ctx.startSession({ repo: "acme/widgets", harness: "test", root: ROOT });
  assert.equal(s.available, true, s.reason);
  const added = await ctx.addEvents(s.sessionId, failingStart());
  assert.equal(added.steps, 10);

  // Re-running the failing command with nothing edited since earns a warning.
  const warned = await ctx.check(s.sessionId, "pytest tests/test_auth.py");
  assert.equal(warned.available, true);
  assert.match(warned.warning, /already failed/);

  const c = await ctx.compact(s.sessionId, { keepRecentTokens: 300, budgetTokens: 400 });
  assert.equal(c.available, true, c.reason);
  assert.match(c.summary, /Context paged out by pagefault/);
  assert.ok(c.evictedSteps > 0 && c.evictedTokens > 0, "older steps were paged out");
  assert.ok(c.kept.length > 0, "something was paged back in");
  for (const k of c.kept) assert.equal(typeof k.text, "string");

  const r = await ctx.recall(s.sessionId, "config.py USERS", { k: 2 });
  assert.equal(r.available, true);
  assert.ok(r.items.some((i) => i.text.includes("USERS")), "recall finds the config file");

  assert.equal((await ctx.addEvents(s.sessionId, fixed)).steps, 12);
  const end = await ctx.endSession(s.sessionId, { resolved: true });
  assert.equal(end.available, true);
  assert.equal(typeof end.learned.faults_seen, "number");

  // A token the server did not issue is refused.
  const outsider = await fetch(`${ctx.baseUrl}/v1/sessions`, {
    method: "POST",
    headers: { authorization: "Bearer not-the-token", "content-type": "application/json" },
    body: JSON.stringify({ repo: "acme/widgets" }),
  });
  assert.equal(outsider.status, 401);

  await ctx.close();
  assert.ok(existsSync(databasePath(dataDir)), "memory is one SQLite file in the data folder");
});

test("what the real server learned survives a restart", { skip }, async (t) => {
  const dataDir = await tempDir(t);
  const session = async (ctx) => {
    const s = await ctx.startSession({ repo: "acme/widgets", root: ROOT });
    await ctx.addEvents(s.sessionId, [...failingStart(), ...fixed]);
    assert.equal((await ctx.endSession(s.sessionId, { resolved: true })).available, true);
  };

  const first = own(t, await startContext({ dataDir, binary: built }));
  assert.equal(first.available, true, first.reason);
  await session(first);
  await first.close();

  const second = own(t, await startContext({ dataDir, binary: built }));
  assert.equal(second.available, true, second.reason);
  await session(second);
  // Both sessions saw the same command fail: the second server only knows
  // about the first one from the file.
  const fresh = await second.startSession({ repo: "acme/widgets", root: ROOT });
  const w = await second.check(fresh.sessionId, "pytest tests/test_auth.py");
  assert.equal(w.available, true);
  assert.match(w.warning ?? "", /In 2 past sessions `pytest tests\/test_auth\.py` ended with KeyError/);
});

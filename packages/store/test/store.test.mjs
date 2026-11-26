import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ftsQuery, migrations, openStore } from "../src/index.mjs";

const tempStore = async (options) => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-store-"));
  const path = join(dir, "board.db");
  const store = openStore(path, options);
  return { dir, path, store, cleanup: () => (store.close(), rm(dir, { recursive: true, force: true })) };
};

/** A clock that moves one second per reading, so every event has its own time. */
const ticking = (from = Date.parse("2026-11-01T09:00:00Z")) => {
  let t = from;
  return () => (t += 1_000);
};

test("a new store is in WAL mode, synchronous NORMAL, with foreign keys on, at the latest schema", async (t) => {
  const { store, path, cleanup } = await tempStore();
  t.after(cleanup);
  assert.equal(store.db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  assert.equal(store.db.prepare("PRAGMA synchronous").get().synchronous, 1); // NORMAL
  assert.equal(store.db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.equal(store.version, migrations().at(-1).version);
  assert.ok(existsSync(`${path}-wal`));
});

test("migrations run once: reopening the same file applies nothing again", async (t) => {
  const { store, path, cleanup } = await tempStore();
  t.after(cleanup);
  store.appendEvent({ kind: "note", payload: { text: "kept" } });
  store.close();
  const again = openStore(path);
  try {
    const rows = again.db.prepare("SELECT version FROM schema_version").all();
    assert.deepEqual(rows.map((r) => r.version), migrations().map((m) => m.version));
    assert.equal(again.events().length, 1);
  } finally {
    again.close();
  }
});

test("events are append-only, and come back in order with their payload", async (t) => {
  const { store, cleanup } = await tempStore({ now: ticking() });
  t.after(cleanup);
  const a = store.appendEvent({ kind: "started", taskId: "t1", payload: { name: "fix add" } });
  const b = store.appendEvent({ kind: "turn", taskId: "t1", payload: { verdict: "green", ms: 1200 } });
  assert.ok(b.id > a.id);
  assert.ok(a.ts < b.ts);
  assert.match(a.ts, /^2026-11-01T09:00:\d\d\.000Z$/);
  assert.deepEqual(store.events().map((e) => [e.kind, e.taskId, e.payload]), [
    ["started", "t1", { name: "fix add" }],
    ["turn", "t1", { verdict: "green", ms: 1200 }],
  ]);
  assert.deepEqual(store.events({ since: b.ts }).map((e) => e.id), [b.id]);
  assert.throws(() => store.db.exec("UPDATE events SET kind = 'x'"), /append-only/);
  assert.throws(() => store.db.exec("DELETE FROM events"), /append-only/);
  assert.equal(store.events().length, 2);
});

test("an event needs a kind and an object payload", async (t) => {
  const { store, cleanup } = await tempStore();
  t.after(cleanup);
  assert.throws(() => store.appendEvent({ kind: "" }), /kind/);
  assert.throws(() => store.appendEvent({ kind: "x", payload: [1] }), /object/);
  assert.throws(() => store.appendEvent({ kind: "x", payload: null }), /object/);
  assert.equal(store.events().length, 0);
});

test("tasks and projects are derived from events", async (t) => {
  const { store, cleanup } = await tempStore({ now: ticking() });
  t.after(cleanup);
  store.appendEvent({ kind: "started", taskId: "t1", payload: { name: "Fix add()", agent: "Claude Code", project: "/src/math", prompt: "Fix add() in src/math.mjs" } });
  store.appendEvent({ kind: "started", taskId: "t2", payload: { name: "Docs", agent: "Codex", project: "/src/web" } });
  store.appendEvent({ kind: "turn", taskId: "t1", payload: { verdict: "red", reply: "I changed add() to return a + b." } });
  store.appendEvent({ kind: "note" }); // no task: stored, projects nothing

  const tasks = store.listTasks();
  assert.deepEqual(tasks.map((x) => x.id), ["t1", "t2"]); // t1 was active last
  const [t1] = tasks;
  assert.equal(t1.title, "Fix add()");
  assert.equal(t1.agent, "Claude Code");
  assert.equal(t1.status, "done");
  assert.equal(t1.verdict, "red");
  assert.equal(t1.project, "/src/math");
  assert.equal(t1.lastPrompt, "Fix add() in src/math.mjs");
  assert.equal(t1.lastReply, "I changed add() to return a + b.");
  assert.deepEqual(store.listTasks({ status: "working" }).map((x) => x.id), ["t2"]);
  assert.deepEqual(store.listTasks({ project: "/src/web" }).map((x) => x.id), ["t2"]);
  assert.deepEqual(store.listProjects().map((p) => p.path).sort(), ["/src/math", "/src/web"]);

  store.appendEvent({ kind: "merged", taskId: "t1", payload: { sha: "abc1234" } });
  assert.equal(store.listTasks({ status: "merged" })[0].id, "t1");
  // A later event without a name keeps the title.
  assert.equal(store.listTasks({ status: "merged" })[0].title, "Fix add()");
});

test("needs you: blocked first, then the longest waiting; work moving on clears it", async (t) => {
  const { store, cleanup } = await tempStore({ now: ticking() });
  t.after(cleanup);
  store.appendEvent({ kind: "turn", taskId: "green", payload: { name: "green one", verdict: "green" } });
  store.appendEvent({ kind: "turn", taskId: "red", payload: { name: "red one", verdict: "red" } });
  store.appendEvent({ kind: "turn", taskId: "err", payload: { name: "broken", verdict: null, stopReason: "error" } });
  store.appendEvent({ kind: "turn", taskId: "busy", payload: { name: "busy", verdict: "green" } });
  store.appendEvent({ kind: "queue-sent", taskId: "busy", payload: { reason: "tests green" } });

  assert.deepEqual(
    store.needsYou().map((x) => [x.id, x.tier, x.reason]),
    [
      ["red", 0, "tests failing, checked by Sochen Board"],
      ["err", 0, "the turn ended with an error"],
      ["green", 1, "ready · tests green"],
    ],
  );

  // A held queue outranks the red turn that caused it.
  // It keeps its place: it has been waiting since the turn ended.
  store.appendEvent({ kind: "held", taskId: "red", payload: { reason: "tests red: exit code 1" } });
  assert.deepEqual(store.needsYou().slice(0, 2).map((x) => [x.id, x.reason]), [
    ["red", "next prompt held: tests red: exit code 1"],
    ["err", "the turn ended with an error"],
  ]);

  // Reading a finished turn clears it; reading a blocked one does not.
  store.appendEvent({ kind: "seen", taskId: "green" });
  store.appendEvent({ kind: "seen", taskId: "err" });
  assert.deepEqual(store.needsYou().map((x) => x.id), ["red", "err"]);

  store.appendEvent({ kind: "prompted", taskId: "red", payload: { prompt: "try again" } });
  store.appendEvent({ kind: "closed", taskId: "err" });
  assert.deepEqual(store.needsYou(), []);
});

test("a permission request waits on you until it is answered", async (t) => {
  const { store, cleanup } = await tempStore({ now: ticking() });
  t.after(cleanup);
  store.appendEvent({ kind: "turn", taskId: "t", payload: { verdict: "green" } });
  store.appendEvent({ kind: "permission", taskId: "t" });
  assert.deepEqual(store.needsYou().map((x) => [x.tier, x.reason]), [[0, "waiting for permission"]]);
  store.appendEvent({ kind: "answered", taskId: "t", payload: { from: "panel" } });
  assert.deepEqual(store.needsYou(), []);
});

test("search finds tasks by title, prompt or reply, one hit per task", async (t) => {
  const { store, cleanup } = await tempStore({ now: ticking() });
  t.after(cleanup);
  store.appendEvent({ kind: "started", taskId: "a", payload: { name: "Fix the parser", prompt: "The tokenizer drops unicode quotes" } });
  store.appendEvent({ kind: "turn", taskId: "a", payload: { reply: "Fixed: quotes are now kept by the tokenizer." } });
  store.appendEvent({ kind: "started", taskId: "b", payload: { name: "Café menu page", prompt: "Add a menu page" } });

  const parser = store.search("tokenizer");
  assert.deepEqual(parser.map((h) => h.task.id), ["a"]);
  assert.match(parser[0].snippet, /\[tokenizer\]/);

  // Prefix matching, and accents fold away.
  assert.deepEqual(store.search("cafe").map((h) => h.task.id), ["b"]);
  assert.deepEqual(store.search("pars").map((h) => [h.task.id, h.field]), [["a", "title"]]);
  // Every word must match.
  assert.deepEqual(store.search("menu tokenizer"), []);
  // Punctuation a person types is never an FTS syntax error.
  assert.deepEqual(store.search('"unbalanced AND (').map((h) => h.task.id), []);
  assert.deepEqual(store.search("   "), []);

  // A renamed task is found by its new title only.
  store.appendEvent({ kind: "turn", taskId: "b", payload: { title: "Bistro menu page" } });
  assert.deepEqual(store.search("bistro").map((h) => h.task.id), ["b"]);
  assert.deepEqual(store.search("café").map((h) => h.field), []);
});

test("ftsQuery quotes every word as a prefix", () => {
  assert.equal(ftsQuery("fix add()"), '"fix"* "add"*');
  assert.equal(ftsQuery('a "b" OR c*'), '"a"* "b"* "OR"* "c"*');
  assert.equal(ftsQuery(""), "");
});

test("close is safe to call twice", async () => {
  const { store, dir } = await tempStore();
  store.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
});

test("opening a store prints no ExperimentalWarning for node:sqlite", async () => {
  const { spawnSync } = await import("node:child_process");
  const script = `const { openStore } = await import(${JSON.stringify(new URL("../src/index.mjs", import.meta.url).href)}); openStore(":memory:").close();`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /ExperimentalWarning/);
});

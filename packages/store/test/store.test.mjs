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

test("a transaction commits everything it wrote, or nothing", async (t) => {
  const { store, cleanup } = await tempStore({ now: ticking() });
  t.after(cleanup);
  const id = store.transaction(() => {
    store.appendEvent({ kind: "started", taskId: "t1", payload: { name: "one" } });
    return store.appendEvent({ kind: "note", taskId: "t1" }).id;
  });
  assert.ok(id > 0);
  assert.throws(
    () =>
      store.transaction(() => {
        store.appendEvent({ kind: "started", taskId: "t2", payload: { name: "two" } });
        throw new Error("crash before commit");
      }),
    /crash before commit/,
  );
  assert.deepEqual(store.events().map((e) => e.taskId), ["t1", "t1"]);
  assert.deepEqual(store.listTasks().map((task) => task.id), ["t1"]);
});

test("a nested transaction is a savepoint: a failure inside it undoes only its own writes", async (t) => {
  const { store, cleanup } = await tempStore({ now: ticking() });
  t.after(cleanup);
  store.transaction(() => {
    store.appendEvent({ kind: "note", payload: { n: 1 } });
    try {
      store.transaction(() => {
        store.appendEvent({ kind: "note", payload: { n: 2 } });
        throw new Error("inner");
      });
    } catch {
      // the caller decides the outer work still stands
    }
    store.appendEvent({ kind: "note", payload: { n: 3 } });
  });
  assert.deepEqual(store.events().map((e) => e.payload.n), [1, 3]);
  assert.equal(store.depth, 0);
});

test("a transaction refuses an async function, and writes nothing", async (t) => {
  const { store, cleanup } = await tempStore();
  t.after(cleanup);
  assert.throws(() => store.transaction(async () => store.appendEvent({ kind: "note" })), /synchronous/);
  assert.equal(store.events().length, 0);
});

test("the orchestrator's tables exist and check their states", async (t) => {
  const { store, cleanup } = await tempStore();
  t.after(cleanup);
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  for (const name of ["workflows", "runs", "steps", "attempts", "outbox", "receipts", "mailbox", "checkpoints", "gate_results"]) {
    assert.ok(tables.includes(name), `missing table ${name}`);
  }
  store.db.exec("INSERT INTO workflows (name, version, digest, definition, created_at) VALUES ('w', 1, 'd', '{}', 'now')");
  store.db.exec("INSERT INTO runs (id, workflow_id, repo, wall_ms, max_attempts, created_at, updated_at) VALUES ('r', 1, '/repo', 1000, 5, 'now', 'now')");
  store.db.exec("INSERT INTO steps (run_id, name, kind, spec, ord, updated_at) VALUES ('r', 'build', 'agent', '{}', 0, 'now')");
  assert.throws(() => store.db.exec("INSERT INTO attempts (step_id, run_id, generation, status, created_at) VALUES (1, 'r', 1, 'maybe', 'now')"), /CHECK/);
  store.db.exec("INSERT INTO attempts (step_id, run_id, generation, status, created_at) VALUES (1, 'r', 1, 'unknown', 'now')");
  assert.throws(() => store.db.exec("INSERT INTO attempts (step_id, run_id, generation, created_at) VALUES (1, 'r', 1, 'now')"), /UNIQUE/);
  assert.throws(() => store.db.exec("INSERT INTO mailbox (to_address, type, created_at) VALUES ('run:r', 'shout', 'now')"), /CHECK/);
});

test("where the person was in a task comes from its latest ui event, without touching the task list", async (t) => {
  const { store, cleanup } = await tempStore({ now: ticking() });
  t.after(cleanup);
  store.appendEvent({ kind: "started", taskId: "t1", payload: { name: "fix add" } });
  const before = store.listTasks()[0].updatedAt;
  store.appendEvent({ kind: "ui", payload: { task: "t1", state: { tab: "diff", scroll: 120 } } });
  store.appendEvent({ kind: "ui", payload: { task: "t2", state: { tab: "terminal" } } });
  store.appendEvent({ kind: "ui", payload: { task: "t1", state: { tab: "preview" } } });
  assert.deepEqual(store.taskUi("t1").state, { tab: "preview" });
  assert.equal(store.taskUi("nope"), null);
  assert.deepEqual(store.recentTaskUi().map((u) => u.taskId), ["t1", "t2"]);
  // No task row was made for t2, and t1 kept its time.
  assert.deepEqual(store.listTasks().map((task) => task.id), ["t1"]);
  assert.equal(store.listTasks()[0].updatedAt, before);
  // A state that is not an object is kept as an empty one.
  store.appendEvent({ kind: "ui", payload: { task: "t3", state: "scrolled" } });
  assert.deepEqual(store.taskUi("t3").state, {});
});

test("a passkey keeps only its public key, and its counter only moves forward", async (t) => {
  const { store, cleanup } = await tempStore({ now: ticking() });
  t.after(cleanup);
  store.appendEvent({ kind: "passkey-registered", payload: { credentialId: "c1", publicKey: "MFkw", alg: -7, signCount: 0, user: "ada" } });
  // A second registration of the same credential changes nothing.
  store.appendEvent({ kind: "passkey-registered", payload: { credentialId: "c1", publicKey: "other", alg: -257 } });
  store.appendEvent({ kind: "passkey-used", payload: { credentialId: "c1", signCount: 7 } });
  store.appendEvent({ kind: "passkey-used", payload: { credentialId: "c1", signCount: 3 } });
  const [key] = store.passkeys();
  assert.equal(store.passkeys().length, 1);
  assert.equal(key.publicKey, "MFkw");
  assert.equal(key.alg, -7);
  assert.equal(key.signCount, 7);
  assert.equal(key.user, "ada");
  assert.ok(key.usedAt);
});

test("an item the OS was told about is remembered", async (t) => {
  const { store, cleanup } = await tempStore();
  t.after(cleanup);
  assert.equal(store.wasNotified("ask:t1:r1"), false);
  store.appendEvent({ kind: "notified", payload: { key: "ask:t1:r1" } });
  store.appendEvent({ kind: "notified", payload: { key: "ask:t1:r1" } });
  assert.equal(store.wasNotified("ask:t1:r1"), true);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM notified").get().n, 1);
});

test("the revision goes up with each event and each committed transaction, and not on reads", async (t) => {
  const { store, cleanup } = await tempStore({ now: ticking() });
  t.after(cleanup);
  const r0 = store.revision;
  store.appendEvent({ kind: "started", taskId: "t1", payload: { name: "one" } });
  assert.equal(store.revision, r0 + 1);
  store.needsYou();
  store.listTasks();
  store.events();
  assert.equal(store.revision, r0 + 1);
  store.transaction(() => store.sql("INSERT INTO receipts (request_id, scope, result, created_at) VALUES ('k', 's', '{}', 'now')").run());
  assert.equal(store.revision, r0 + 2);
});

test("renaming a task replaces its one title row in search, by rowid, however long the history", async (t) => {
  const { store, cleanup } = await tempStore({ now: ticking() });
  t.after(cleanup);
  for (let i = 0; i < 300; i++) store.appendEvent({ kind: "started", taskId: `t${i}`, payload: { name: `cart total ${i}`, prompt: `fix the cart ${i}` } });
  for (let n = 0; n < 50; n++) store.appendEvent({ kind: "note", taskId: "t7", payload: { name: `renamed basket ${n}` } });
  const titles = store.sql("SELECT count(*) AS n FROM search WHERE field = 'title'").get().n;
  assert.equal(titles, 300);
  assert.deepEqual(store.search("basket").map((h) => [h.task.id, h.field]), [["t7", "title"]]);
  assert.equal(store.search("renamed basket 49")[0].task.title, "renamed basket 49");
  assert.equal(store.search("renamed basket 48").length, 0);
  assert.ok(store.search("cart total 8").some((h) => h.task.id === "t8"));
  // The rename deletes by rowid (an equality the index answers), where the old
  // delete by UNINDEXED columns gave the index no constraint at all: a full read.
  const plan = (q) => store.db.prepare(`EXPLAIN QUERY PLAN ${q}`).all("t7").map((r) => r.detail).join(" | ");
  assert.match(plan("DELETE FROM search WHERE rowid = (SELECT search_rowid FROM search_titles WHERE task_id = ?)"), /search VIRTUAL TABLE INDEX \d+:=/);
  assert.doesNotMatch(plan("DELETE FROM search WHERE task_id = ? AND field = 'title'"), /search VIRTUAL TABLE INDEX \d+:=/);
});

test("a store from before the title index keeps one title row per task when it is opened", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-store-"));
  const path = join(dir, "board.db");
  let store = null;
  // Close before removing: Windows will not delete a database file that is still open.
  t.after(async () => {
    store?.close();
    await rm(dir, { recursive: true, force: true });
  });
  // The database as the previous release left it: migrations 1 to 4 only.
  const { DatabaseSync } = await import("node:sqlite");
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
  for (const m of migrations().filter((x) => x.version < 5)) {
    old.exec(m.sql);
    old.prepare("INSERT INTO schema_version VALUES (?, ?, ?)").run(m.version, m.name, "2026-11-01T00:00:00Z");
  }
  const add = old.prepare("INSERT INTO events (ts, task_id, kind, payload) VALUES (?, ?, ?, ?)");
  add.run("2026-11-01T09:00:01Z", "a", "started", JSON.stringify({ name: "first title" }));
  add.run("2026-11-01T09:00:02Z", "a", "note", JSON.stringify({ name: "second title" }));
  add.run("2026-11-01T09:00:03Z", "b", "started", JSON.stringify({ name: "other" }));
  old.close();
  store = openStore(path);
  assert.equal(store.version, migrations().at(-1).version);
  store.appendEvent({ kind: "note", taskId: "a", payload: { name: "third title" } });
  assert.deepEqual(store.sql("SELECT task_id, body FROM search WHERE field = 'title' ORDER BY task_id").all().map((r) => [r.task_id, r.body]), [["a", "third title"], ["b", "other"]]);
});

test("the inbox is derived from its events, without touching the task list", async (t) => {
  const { store, cleanup } = await tempStore({ now: ticking() });
  t.after(cleanup);
  const message = { id: "m1", thread: "task:t1", from: { address: "me", kind: "person" }, to: { address: "task:t1" }, text: "use the fixture", state: "queued" };
  store.appendEvent({ kind: "inbox-message", payload: { message } });
  // The same id again changes nothing: a message is recorded once.
  store.appendEvent({ kind: "inbox-message", payload: { message: { ...message, text: "replaced" } } });
  store.appendEvent({ kind: "inbox-message", payload: { message: { id: "m2", thread: "mate:k", text: "hello", state: "held" } } });
  // A message without an id or a thread is not one.
  store.appendEvent({ kind: "inbox-message", payload: { message: { thread: "x", text: "no id" } } });
  store.appendEvent({ kind: "inbox-state", payload: { id: "m1", state: "delivered" } });
  store.appendEvent({ kind: "inbox-state", payload: { id: "m2", state: "refused", reason: "only when you drive it" } });
  store.appendEvent({ kind: "inbox-read", payload: { thread: "mate:k" } });
  const rows = store.inbox();
  assert.deepEqual(rows.map((m) => [m.id, m.text, m.state, m.reason, m.read]), [
    ["m1", "use the fixture", "delivered", null, false],
    ["m2", "hello", "refused", "only when you drive it", true],
  ]);
  assert.equal(store.inboxMessage("m2").thread, "mate:k");
  assert.equal(store.inboxMessage("nope"), null);
  assert.equal(store.inbox({ limit: 1 })[0].id, "m2");
  assert.deepEqual(store.listTasks(), []);
  // The history stays: the state changes are events, not edits.
  assert.equal(store.events().filter((e) => e.kind.startsWith("inbox-")).length, 7);
});

test("a read of the inbox keeps every message still waiting on someone, however many came after it", async (t) => {
  const { store, cleanup } = await tempStore();
  t.after(cleanup);
  store.appendEvent({ kind: "inbox-message", payload: { message: { id: "old-held", thread: "task:a", at: "2026-01-01T00:00:00.000Z", text: "wait for me", state: "held" } } });
  store.appendEvent({ kind: "inbox-message", payload: { message: { id: "old-asked", thread: "task:a", at: "2026-01-01T00:00:01.000Z", text: "a question", state: "asked" } } });
  store.appendEvent({ kind: "inbox-message", payload: { message: { id: "old-done", thread: "task:a", at: "2026-01-01T00:00:02.000Z", text: "done", state: "delivered" } } });
  for (let i = 0; i < 30; i++) store.appendEvent({ kind: "inbox-message", payload: { message: { id: `new-${i}`, thread: "task:b", at: `2026-02-01T00:00:${String(i).padStart(2, "0")}.000Z`, text: "flood", state: "unread" } } });
  const rows = store.inbox({ limit: 10 });
  assert.deepEqual(rows.slice(0, 2).map((m) => m.id), ["old-held", "old-asked"], "oldest first, still there");
  assert.equal(rows.length, 12);
  assert.ok(!rows.some((m) => m.id === "old-done"), "a settled one may drop out");
  store.appendEvent({ kind: "inbox-state", payload: { id: "old-held", state: "dropped" } });
  assert.ok(!store.inbox({ limit: 10 }).some((m) => m.id === "old-held"));
});

test("auto-delivery from the person's own agents is a per-task choice that can be taken back", async (t) => {
  const { store, cleanup } = await tempStore();
  t.after(cleanup);
  store.appendEvent({ kind: "inbox-auto", payload: { task: "t1", on: true } });
  store.appendEvent({ kind: "inbox-auto", payload: { task: "t2", on: true } });
  store.appendEvent({ kind: "inbox-auto", payload: { task: "t2", on: false } });
  assert.deepEqual(store.inboxAuto(), ["t1"]);
});

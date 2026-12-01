import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "@sochen/store";
import { Journal, digest, today } from "../src/journal.mjs";

test("the digest counts only what the log shows", () => {
  const d = digest([
    { type: "turn", name: "api", verdict: "green", ms: 60_000 },
    { type: "turn", name: "web", verdict: "red", ms: 30_000 },
    { type: "turn", name: "web", verdict: "red", ms: 30_000 },
    { type: "turn", name: "cli", verdict: null, stopReason: "error", ms: 1_000 },
    { type: "queue-sent" },
    { type: "held" },
    { type: "merged" },
    { type: "answered", from: "notification" },
    { type: "answered", from: "panel" },
  ]);
  assert.deepEqual(d, {
    green: 1,
    red: 2,
    redNames: ["web"],
    errors: 1,
    queueSent: 1,
    held: 1,
    merged: 1,
    answeredFromNotifications: 1,
    agentMs: 121_000,
  });
});

test("one merge counts once, even when it was written down twice", () => {
  const d = digest([
    { type: "merged", id: "t1", sha: "abc1234", files: 2 },
    { type: "merged", id: "t1", sha: "abc1234", confirmedBy: "typed" },
    { type: "merged", id: "t2", sha: "def5678" },
  ]);
  assert.equal(d.merged, 2);
});

test("events survive a restart, and old ones are dropped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-journal-"));
  const file = join(dir, "board.db");
  let clock = Date.parse("2026-10-15T10:00:00Z");
  const store = openStore(file);
  const j = new Journal(store, { now: () => clock });
  j.add({ type: "turn", verdict: "green", id: "t1", name: "api" });
  clock += 40 * 86_400_000;
  j.add({ type: "merged", id: "t1" });
  store.close();
  const reopened = openStore(file);
  const again = await new Journal(reopened, { now: () => clock }).load();
  assert.deepEqual(again.events.map((e) => [e.type, e.id]), [["merged", "t1"]]);
  // Both are still in the store: the journal only reads the last 30 days.
  assert.equal(reopened.events().length, 2);
  reopened.close();
});

test("the journal writes through the store, so its tasks and needs-you follow", async () => {
  const store = openStore(":memory:");
  const j = new Journal(store);
  j.add({ type: "turn", id: "t1", name: "web", agent: "Codex", verdict: "red", stopReason: "end_turn", ms: 10 });
  j.add({ type: "held", id: "t1", name: "web", agent: "Codex", reason: "tests red: exit code 1" });
  assert.deepEqual(store.listTasks().map((t) => [t.id, t.title, t.agent, t.verdict]), [["t1", "web", "Codex", "red"]]);
  assert.deepEqual(store.needsYou().map((t) => t.reason), ["next prompt held: tests red: exit code 1"]);
  const [event] = store.events();
  assert.deepEqual(event.payload, { name: "web", agent: "Codex", verdict: "red", stopReason: "end_turn", ms: 10 });
  store.close();
});

test("a write the store refuses is logged, and the work goes on", () => {
  const store = openStore(":memory:");
  const lines = [];
  const j = new Journal(store, { log: (line) => lines.push(line) });
  store.close();
  const entry = j.add({ type: "turn", verdict: "green" });
  assert.equal(entry.type, "turn");
  assert.equal(j.events.length, 1);
  assert.match(lines[0], /could not write turn/);
});

test("an old JSON-lines journal is imported once, then set aside", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-journal-"));
  const legacy = join(dir, "journal.jsonl");
  const now = Date.parse("2026-10-20T12:00:00Z");
  await writeFile(
    legacy,
    [
      JSON.stringify({ at: "2026-10-19T09:00:00.000Z", type: "turn", id: "t1", name: "api", verdict: "green", ms: 5 }),
      "not json",
      JSON.stringify({ at: "2026-10-19T09:01:00.000Z", type: "merged", id: "t1", sha: "abc1234" }),
      "",
    ].join("\n"),
  );
  const store = openStore(join(dir, "board.db"));
  const j = new Journal(store, { now: () => now });
  assert.equal(await j.importJsonl(legacy), 2);
  assert.equal(existsSync(legacy), false);
  assert.equal(existsSync(`${legacy}.imported`), true);
  assert.deepEqual(j.events.map((e) => [e.at, e.type, e.id]), [
    ["2026-10-19T09:00:00.000Z", "turn", "t1"],
    ["2026-10-19T09:01:00.000Z", "merged", "t1"],
  ]);
  assert.equal(digest(j.events).merged, 1);
  assert.equal(await j.importJsonl(legacy), 0);
  store.close();
});

test("today means since local midnight", () => {
  const now = new Date(2026, 9, 15, 14, 0).getTime();
  const events = [
    { at: new Date(2026, 9, 14, 23, 0).toISOString(), type: "merged" },
    { at: new Date(2026, 9, 15, 9, 0).toISOString(), type: "merged" },
  ];
  assert.equal(today(events, now).length, 1);
});

test("the journal's today is the same as filtering the whole log, kept until an event comes in or the day turns", () => {
  let now = new Date(2026, 9, 15, 14, 0).getTime();
  const store = { appendEvent() {} };
  const journal = new Journal(store, { now: () => now });
  const at = (d, h) => new Date(2026, 9, d, h, 0).toISOString();
  journal.events = [
    { at: at(14, 22), type: "turn", verdict: "green", ms: 5 },
    { at: at(15, 9), type: "turn", verdict: "red", name: "a", ms: 7 },
    // Out of order, as an import leaves it: older than the day, after one of today's.
    { at: at(13, 9), type: "merged" },
    { at: at(15, 10), type: "merged" },
  ];
  const first = journal.today();
  assert.deepEqual(first.events, today(journal.events, now));
  assert.deepEqual(first.digest, digest(today(journal.events, now)));
  assert.equal(first.turns, 1);
  // Nothing new: the very same answer.
  assert.equal(journal.today(), first);
  journal.add({ type: "turn", verdict: "green", ms: 3 });
  const second = journal.today();
  assert.notEqual(second, first);
  assert.equal(second.turns, 2);
  assert.equal(second.digest.green, 1);
  // The next day: yesterday's events drop out.
  now = new Date(2026, 9, 16, 8, 0).getTime();
  assert.deepEqual(journal.today().events, []);
  journal.add({ type: "merged" });
  assert.equal(journal.today().digest.merged, 1);
});

test("today counts workflow and factory steps' turns and agent time, without making them tasks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-journal-"));
  const store = openStore(join(dir, "board.db"));
  try {
    const journal = await new Journal(store).load();
    journal.add({ type: "turn", id: "task-1", name: "api", verdict: "green", ms: 60_000 });
    journal.add({ type: "step-turn", session: "step-1", verdict: "green", ms: 120_000 });
    journal.add({ type: "step-turn", session: "step-2", verdict: "red", stopReason: "end_turn", ms: 30_000 });
    const day = journal.today();
    assert.equal(day.turns, 3);
    assert.equal(day.digest.agentMs, 210_000);
    assert.equal(day.digest.green, 2);
    assert.equal(day.digest.red, 0, "a step's red is its run's to show");
    assert.deepEqual(store.events({}).filter((e) => e.kind === "step-turn").map((e) => e.taskId), [null, null]);
  } finally {
    store.close?.();
  }
  const main = (await import("node:fs")).readFileSync(new URL("../../../apps/desktop/main/index.mjs", import.meta.url), "utf8");
  assert.match(main, /if \(workflowRunner\?\.owns\(event\.id\)\) \{\s*(\/\/.*\s*)*if \(event\.type === "turn"\) journal\.add\(\{ type: "step-turn"/);
});

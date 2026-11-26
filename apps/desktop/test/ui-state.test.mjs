/**
 * Per-task UI state in the store: Jump in restores the tab, scroll, diff
 * position and unsent comments; Ctrl+Tab goes back to the last task.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "@sochen/store";
import { TaskUiState, sanitizeUi } from "../main/ui-state.mjs";

/** Timers the test fires by hand. */
function manualTimers() {
  const timers = new Map();
  let next = 1;
  return {
    setTimer: (fn) => (timers.set(next, fn), next++),
    clearTimer: (id) => timers.delete(id),
    fire: () => {
      for (const [id, fn] of [...timers]) {
        timers.delete(id);
        fn();
      }
    },
    count: () => timers.size,
  };
}

const ticking = () => {
  let t = Date.parse("2026-11-26T09:00:00Z");
  return () => (t += 1_000);
};

test("only known fields survive, in their shapes and sizes", () => {
  assert.deepEqual(
    sanitizeUi({ tab: "diff", scroll: 120.6, diffFile: "src/a.ts", diffLine: 42, drafts: { "src/a.ts:42": "use the helper", "x:1": "  " }, composer: "half a reply", evil: "<script>", diffScroll: -5 }),
    { tab: "diff", scroll: 121, diffLine: 42, diffFile: "src/a.ts", composer: "half a reply", drafts: { "src/a.ts:42": "use the helper" } },
  );
  assert.deepEqual(sanitizeUi({ tab: "shell", drafts: ["no"] }), {});
  assert.deepEqual(sanitizeUi(null), {});
  assert.equal(sanitizeUi({ composer: "x".repeat(20_000) }).composer.length, 8_000);
});

test("changes are coalesced into one event, written after a pause", () => {
  const store = openStore(":memory:", { now: ticking() });
  const timers = manualTimers();
  const ui = new TaskUiState({ store, ...timers });
  ui.set("t1", { tab: "diff" });
  ui.set("t1", { scroll: 300 });
  ui.set("t1", { drafts: { "a.ts:3": "rename this" } });
  assert.deepEqual(ui.get("t1"), { tab: "diff", scroll: 300, drafts: { "a.ts:3": "rename this" } }, "read back before it is written");
  assert.equal(store.events().length, 0);
  assert.equal(timers.count(), 1);
  timers.fire();
  assert.equal(store.events().filter((e) => e.kind === "ui").length, 1);
  assert.deepEqual(store.taskUi("t1").state, { tab: "diff", scroll: 300, drafts: { "a.ts:3": "rename this" } });
  // A sent comment is removed with null.
  ui.set("t1", { drafts: null });
  timers.fire();
  assert.deepEqual(store.taskUi("t1").state, { tab: "diff", scroll: 300 });
});

test("jump in restores what was saved, after the app starts again", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-ui-"));
  try {
    const file = join(dir, "board.db");
    const store = openStore(file, { now: ticking() });
    const ui = new TaskUiState({ store, ...manualTimers() });
    ui.enter("t1");
    ui.set("t1", { tab: "terminal", scroll: 80, diffFile: "src/b.ts", diffLine: 7, drafts: { "src/b.ts:7": "and a test" } });
    ui.enter("t2"); // leaving t1 writes it at once
    store.close();
    const again = openStore(file);
    const restored = new TaskUiState({ store: again, ...manualTimers() });
    assert.deepEqual(restored.enter("t1"), { tab: "terminal", scroll: 80, diffFile: "src/b.ts", diffLine: 7, drafts: { "src/b.ts:7": "and a test" } });
    again.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Ctrl+Tab goes to the task you were in before, skipping ones that are gone", () => {
  const store = openStore(":memory:", { now: ticking() });
  const ui = new TaskUiState({ store, ...manualTimers() });
  ui.enter("a");
  ui.enter("b");
  ui.enter("c");
  assert.equal(ui.lastTask(), "b");
  ui.enter("b");
  assert.equal(ui.lastTask(), "c", "and back again");
  assert.equal(ui.lastTask("b", (id) => id !== "c"), "a");
  assert.deepEqual(ui.recent("b").map((r) => r.taskId), ["c", "a"]);
  assert.equal(new TaskUiState({ store: openStore(":memory:") }).lastTask("x"), null);
});

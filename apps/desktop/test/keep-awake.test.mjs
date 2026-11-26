import { test } from "node:test";
import assert from "node:assert/strict";
import { createKeepAwake } from "../main/keep-awake.mjs";

/** Electron's powerSaveBlocker, as far as the app uses it. */
function fakeBlocker() {
  const held = new Map();
  let next = 0;
  return {
    held,
    starts: 0,
    start(type) {
      this.starts++;
      held.set(++next, type);
      return next;
    },
    stop: (id) => held.delete(id),
    isStarted: (id) => held.has(id),
  };
}

/** Timers that fire only when told to. */
function fakeTimers() {
  const pending = new Map();
  let next = 0;
  return {
    pending,
    setTimeout: (fn) => (pending.set(++next, fn), next),
    clearTimeout: (id) => pending.delete(id),
    fire() {
      for (const [id, fn] of [...pending]) {
        pending.delete(id);
        fn();
      }
    },
  };
}

test("the blocker is held while runs work, once, and let go after a quiet grace period", () => {
  const blocker = fakeBlocker();
  const timers = fakeTimers();
  const awake = createKeepAwake(blocker, { timers });
  assert.equal(awake.sync(false), false);
  assert.equal(timers.pending.size, 0, "nothing to let go of");
  assert.equal(awake.sync(true), true);
  assert.equal(awake.sync(true), true);
  assert.deepEqual([...blocker.held.values()], ["prevent-app-suspension"]);

  // Between one step and the next nothing works for a moment: it stays held.
  assert.equal(awake.sync(false), true);
  assert.equal(awake.sync(true), true);
  timers.fire();
  assert.equal(blocker.held.size, 1);
  assert.equal(blocker.starts, 1);

  // Quiet for the whole grace period: let go.
  awake.sync(false);
  awake.sync(false);
  assert.equal(timers.pending.size, 1);
  timers.fire();
  assert.equal(blocker.held.size, 0);
  assert.equal(awake.holding, false);
});

test("quitting lets go at once, and a blocker that went away on its own is taken again", () => {
  const blocker = fakeBlocker();
  const timers = fakeTimers();
  const awake = createKeepAwake(blocker, { timers });
  awake.sync(true);
  blocker.held.clear();
  assert.equal(awake.sync(true), true);
  assert.equal(blocker.held.size, 1);
  awake.sync(false);
  awake.release();
  assert.equal(blocker.held.size, 0);
  assert.equal(timers.pending.size, 0);
});

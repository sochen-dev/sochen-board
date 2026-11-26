/**
 * The outbox: a state change and the side effects it implies commit in one
 * transaction; effects run under a lease, are retried with capped
 * exponential back-off, leave a receipt, and are never settled twice.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ManualClock } from "../src/clock.mjs";
import { ScriptedRunner, attempts, cleanupAll, kinds, reopen, settle, setup, stepRow, tempDir, tempRepo, until, workflow } from "./helpers.mjs";

after(cleanupAll);

const ONE_STEP = workflow(`name: one
steps:
  - id: build
    prompt: build it
`);

test("a state change and its side effects commit together, or not at all", async () => {
  const repo = await tempRepo();
  const { orch, store, runner } = await setup();
  orch.register(ONE_STEP);
  // The effect row cannot be written: the attempt that implies it must not be either.
  store.db.exec(`CREATE TRIGGER no_agent_start BEFORE INSERT ON outbox WHEN NEW.kind = 'agent.start'
    BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  orch.start();
  const id = orch.startRun({ workflow: "one", repo });
  await settle(orch, () => orch.run(id).worktree !== null);
  await orch.idle();

  assert.deepEqual(attempts(store, id), []);
  const step = stepRow(store, id, "build");
  assert.deepEqual([step.status, step.generation], ["pending", 0]);
  assert.equal(orch.run(id).attemptsUsed, 0);
  assert.ok(!kinds(store, id).includes("attempt.created"), "no event for a change that never happened");
  assert.equal(runner.starts.length, 0);

  // Once the effect can be written, the same change goes through whole.
  store.db.exec("DROP TRIGGER no_agent_start");
  orch.kick();
  await settle(orch, () => runner.starts.length === 1);
  assert.deepEqual(attempts(store, id).map((a) => [a.step, a.status, a.generation]), [["build", "running", 1]]);
  const effect = store.db.prepare("SELECT * FROM outbox WHERE kind = 'agent.start'").get();
  assert.equal(effect.status, "done");
  assert.ok(store.db.prepare("SELECT * FROM receipts WHERE request_id = ?").get(effect.idempotency_key), "a receipt for the done effect");
});

test("a failing effect backs off exponentially, capped at 30 s, and gives up after 5 tries", async () => {
  const repo = await tempRepo();
  const dir = await tempDir();
  // Worktrees cannot be made under a file: every try fails, and might not next time.
  const blocked = join(dir, "not-a-folder");
  await writeFile(blocked, "");
  const { orch, store, clock } = await setup({ worktrees: blocked, backoff: { baseMs: 10_000 } });
  orch.register(ONE_STEP);
  orch.start();
  const id = orch.startRun({ workflow: "one", repo });
  await orch.idle();

  const row = () => store.db.prepare("SELECT * FROM outbox WHERE kind = 'worktree.create'").get();
  const delays = [];
  for (let i = 0; i < 4; i++) {
    const r = row();
    assert.equal(r.status, "pending");
    assert.equal(r.tries, i + 1);
    assert.match(r.last_error, /not-a-folder|ENOTDIR|EEXIST|file/i);
    const wait = Date.parse(r.next_try_at) - clock.now();
    delays.push(wait);
    clock.advance(wait - 1);
    await orch.idle();
    assert.equal(row().tries, i + 1, "not before its time");
    clock.advance(1);
    await orch.idle();
  }
  assert.deepEqual(delays, [10_000, 20_000, 30_000, 30_000]);
  assert.equal(row().status, "failed");
  assert.equal(row().tries, 5);
  assert.equal(orch.run(id).status, "failed");
  assert.match(orch.run(id).reason, /its worktree could not be made/);
  assert.ok(store.needsYou().some((n) => n.id === id && /workflow stopped/.test(n.reason)));
});

test("requests carry ids: the same request twice is done once", async () => {
  const repo = await tempRepo();
  const { orch, store } = await setup();
  orch.register(workflow(`name: ask
steps:
  - id: ok
    person: "Go?"
`));
  orch.start();
  const id = orch.startRun({ workflow: "ask", repo, requestId: "start-1" });
  assert.equal(orch.startRun({ workflow: "ask", repo, requestId: "start-1" }), id);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM runs").get().n, 1);
  await settle(orch, () => orch.get(id).waiting.length === 1);

  const first = orch.answer({ runId: id, step: "ok", requestId: "answer-1" });
  const again = orch.answer({ runId: id, step: "ok", requestId: "answer-1" });
  assert.equal(again.duplicate, true);
  assert.equal(again.message, first.message);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM mailbox").get().n, 1);
  await settle(orch, () => orch.run(id).status === "succeeded");
  assert.deepEqual(store.db.prepare("SELECT scope FROM receipts WHERE request_id IN ('start-1', 'answer-1') ORDER BY request_id").all().map((r) => r.scope), ["mail", "run.start"]);
});

test("an effect whose lease ran out is taken over, and its first holder cannot settle it too", async () => {
  const repo = await tempRepo();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let stalled = false;
  const clockA = new ManualClock();
  const a = await setup({
    clock: clockA,
    // A stalls after doing the work, before recording it: a frozen worker.
    faults: {
      afterPerform: (row) => {
        if (row.kind !== "worktree.create") return undefined;
        stalled = true;
        return held;
      },
    },
  });
  a.orch.register(ONE_STEP);
  a.orch.start();
  const id = a.orch.startRun({ workflow: "one", repo });
  await until(() => stalled);

  // B's clock is past A's lease: B takes the effect over and finishes it.
  const clockB = new ManualClock(clockA.now() + 2 * 60_000);
  const b = reopen({ file: a.file, clock: clockB, worktrees: a.worktrees }, { runner: new ScriptedRunner() });
  b.orch.start();
  await settle(b.orch, () => b.orch.run(id).worktree !== null);
  const done = b.store.db.prepare("SELECT * FROM outbox WHERE kind = 'worktree.create'").get();
  assert.equal(done.status, "done");
  assert.equal(done.tries, 2);

  // A wakes up: its lease is gone, so it settles nothing.
  release();
  await a.orch.idle();
  assert.equal(kinds(b.store, id).filter((k) => k === "run.worktree").length, 1);
  assert.equal(b.store.db.prepare("SELECT count(*) AS n FROM receipts WHERE scope = 'effect:worktree.create'").get().n, 1);
});


test("an effect retried after it started its attempt carries on with it, rather than skipping it", async () => {
  const repo = await tempRepo();
  let calls = 0;
  const verify = async () => {
    if (++calls === 1) throw new Error("spawn EAGAIN");
    return { verdict: "green", reason: "1/1 passed" };
  };
  const { orch, store, clock, runner } = await setup({ verify });
  orch.register(workflow(`name: gated
steps:
  - id: build
    prompt: build it
  - id: test
    needs: [build]
    gate: {}
`));
  orch.start();
  const id = orch.startRun({ workflow: "gated", repo });
  await settle(orch, () => runner.starts.length === 1);
  runner.finish(runner.starts[0]);
  await settle(orch, () => calls === 1);
  await orch.idle();
  const gate = attempts(store, id).find((a) => a.step === "test");
  assert.equal(gate.status, "running");
  clock.advance(1_000);
  await settle(orch, () => orch.run(id).status === "succeeded");
  assert.equal(calls, 2);
  assert.equal(attempts(store, id).filter((a) => a.step === "test").length, 1, "the same attempt, tried again");
});

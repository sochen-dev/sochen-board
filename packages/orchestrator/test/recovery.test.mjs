/**
 * Restarts and crashes: running work becomes "unknown", never assumed dead
 * or done; each lost attempt is resumed exactly once, a few runs at a
 * time; stale workers are fenced off; and a step's strikes outlive the
 * process that counted them.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { git } from "@sochen/engine/worktree.mjs";
import { RESUME_PROMPT } from "../src/orchestrator.mjs";
import { ScriptedRunner, attempts, cleanupAll, kinds, reopen, settle, setup, stepRow, tempRepo, until, workflow } from "./helpers.mjs";

after(cleanupAll);

const ONE_STEP = workflow(`name: one
steps:
  - id: build
    prompt: build the thing
`);

/** A run whose agent is working, in an orchestrator that is then cut off. */
async function runningThenCrash(options = {}) {
  const repo = await tempRepo();
  const first = await setup(options);
  first.orch.register(ONE_STEP);
  first.orch.start();
  const id = first.orch.startRun({ workflow: "one", repo });
  await settle(first.orch, () => first.runner.starts.length === 1);
  first.runner.starts[0].hooks.session("sess-before");
  first.orch.stop(); // the app is gone; nothing is cleaned up
  return { ...first, id, repo };
}

test("after a restart the running attempt is unknown, and resumes once, told to check before repeating", async () => {
  const before = await runningThenCrash();
  const { orch, store, runner } = reopen(before);
  orch.start();
  assert.deepEqual(attempts(store, before.id).map((a) => a.status), ["unknown"], "never assumed dead or done");
  assert.ok(kinds(store, before.id).includes("attempt.unknown"));

  await settle(orch, () => runner.starts.length === 1);
  const [lost, resumed] = attempts(store, before.id);
  assert.ok(lost.resume_claimed_at, "the claim is recorded on the lost attempt");
  assert.deepEqual([resumed.cause, resumed.resume_of, resumed.generation, resumed.status], ["resume", lost.id, 2, "running"]);
  const { spec } = runner.starts[0];
  assert.ok(spec.prompt.startsWith(RESUME_PROMPT));
  assert.match(spec.prompt, /Before repeating anything, check what is already done in this worktree/);
  assert.match(spec.prompt, /The task:\nbuild the thing$/);
  assert.equal(spec.resume, "sess-before", "the agent's own conversation continues");
  assert.equal(spec.handoff, before.runner.starts[0].spec.handoff, "every attempt at a step is one task for context help");
  assert.match(spec.handoff, new RegExp(`^run-${before.id}-step-\\d+$`));
  assert.equal(stepRow(store, before.id, "build").strikes, 1, "a lost attempt is a strike");

  runner.finish(runner.starts[0]);
  await settle(orch, () => orch.run(before.id).status === "succeeded");
});

test("a crash between doing an effect and recording it never does the work twice", async () => {
  const repo = await tempRepo();
  // The agent starts, then the process freezes before the effect is marked done.
  const a = await setup({ faults: { afterPerform: (row) => (row.kind === "agent.start" ? new Promise(() => {}) : undefined) } });
  a.orch.register(ONE_STEP);
  a.orch.start();
  const id = a.orch.startRun({ workflow: "one", repo });
  await until(() => a.runner.starts.length === 1);
  a.orch.stop();
  assert.equal(a.store.db.prepare("SELECT status FROM outbox WHERE kind = 'agent.start'").get().status, "leased");

  const b = reopen(a);
  b.orch.start();
  await settle(b.orch, () => b.runner.starts.length === 1);
  // The old lease runs out; the effect is taken over, finds its attempt
  // is no longer pending, and is settled without starting anything.
  a.clock.advance(61_000);
  await settle(b.orch, () => b.store.db.prepare("SELECT count(*) AS n FROM outbox WHERE status != 'done'").get().n === 0);
  assert.equal(a.runner.starts.length, 1);
  assert.equal(b.runner.starts.length, 1, "only the resumed attempt started");
  assert.deepEqual(attempts(b.store, id).map((x) => [x.generation, x.status, x.cause]), [[1, "unknown", "start"], [2, "running", "resume"]]);
});

test("two orchestrators booting on one database resume a lost attempt exactly once", async () => {
  const before = await runningThenCrash();
  const b = reopen(before);
  const c = reopen(before);
  b.orch.start();
  c.orch.start();
  assert.ok(b.orch.wakeQueue.includes(before.id) && c.orch.wakeQueue.includes(before.id), "both mean to resume it");
  await Promise.all([settle(b.orch), settle(c.orch)]);
  await until(() => b.runner.starts.length + c.runner.starts.length === 1);
  await Promise.all([b.orch.idle(), c.orch.idle()]);
  assert.equal(b.runner.starts.length + c.runner.starts.length, 1);
  const rows = attempts(b.store, before.id);
  assert.equal(rows.filter((x) => x.cause === "resume").length, 1);
  assert.equal(rows.filter((x) => x.resume_of === rows[0].id).length, 1);

  // A later boot finds the claim and leaves the lost attempt alone.
  const d = reopen(before);
  d.orch.recover();
  assert.equal(attempts(d.store, before.id).filter((x) => x.resume_of === rows[0].id).length, 1);
});

test("a stale worker's report is refused: the generation fences it off", async () => {
  const repo = await tempRepo();
  const { orch, store, runner } = await setup();
  orch.register(ONE_STEP);
  orch.start();
  const id = orch.startRun({ workflow: "one", repo });
  await settle(orch, () => runner.starts.length === 1);
  const old = runner.starts[0];
  old.hooks.exit("the agent crashed");
  await settle(orch, () => runner.starts.length === 2);
  assert.equal(old.stopped, true);

  // The first worker turns up late, claiming success.
  old.hooks.session("late-session");
  old.hooks.turn({ stopReason: "end_turn", reply: "I finished!" });
  await orch.idle();
  const [first, second] = attempts(store, id);
  assert.deepEqual([first.status, first.session], ["failed", null]);
  assert.deepEqual([second.generation, second.status], [2, "running"]);
  assert.equal(stepRow(store, id, "build").status, "running");
  assert.equal(kinds(store, id).filter((k) => k === "attempt.fenced").length, 2);

  runner.finish(runner.starts[1], { reply: "the real result" });
  await settle(orch, () => orch.run(id).status === "succeeded");
  assert.equal(JSON.parse(stepRow(store, id, "build").output).reply, "the real result");
});

test("a worker from before a restart, still alive somewhere, is fenced off too", async () => {
  const repo = await tempRepo();
  const a = await setup();
  a.orch.register(ONE_STEP);
  a.orch.start();
  const id = a.orch.startRun({ workflow: "one", repo });
  await settle(a.orch, () => a.runner.starts.length === 1);
  // A second instance boots on the same database while the first one hangs on.
  const b = reopen(a);
  b.orch.start();
  await settle(b.orch, () => b.runner.starts.length === 1);
  a.runner.starts[0].hooks.turn({ stopReason: "end_turn", reply: "stale" });
  await a.orch.idle();
  assert.deepEqual(attempts(b.store, id).map((x) => x.status), ["unknown", "running"]);
  assert.ok(kinds(b.store, id).includes("attempt.fenced"));
});

test("once stopped, an orchestrator ignores its agents: quitting the app is not a failure", async () => {
  const before = await runningThenCrash();
  before.runner.starts[0].hooks.exit("closed by the app on its way out");
  before.runner.starts[0].hooks.turn({ stopReason: "error", error: "killed" });
  assert.deepEqual(attempts(before.store, before.id).map((x) => x.status), ["running"]);
  assert.equal(stepRow(before.store, before.id, "build").strikes, 0);
});

test("the circuit breaker opens at the third strike, and a restart does not reset it", async () => {
  const repo = await tempRepo();
  const a = await setup();
  a.orch.register(ONE_STEP);
  a.orch.start();
  const id = a.orch.startRun({ workflow: "one", repo });
  await settle(a.orch, () => a.runner.starts.length === 1);
  a.runner.starts[0].hooks.turn({ stopReason: "error", error: "rate limited" });
  await settle(a.orch, () => a.runner.starts.length === 2);
  a.runner.starts[1].hooks.turn({ stopReason: "error", error: "rate limited" });
  a.orch.stop(); // the third attempt is queued, not started, when the app closes
  assert.equal(stepRow(a.store, id, "build").strikes, 2);

  const b = reopen(a);
  b.orch.start();
  await settle(b.orch, () => b.runner.starts.length === 1);
  assert.equal(stepRow(b.store, id, "build").strikes, 2, "the count survived the restart");
  b.runner.starts[0].hooks.turn({ stopReason: "error", error: "rate limited" });
  await settle(b.orch, () => b.orch.run(id).status === "failed");
  const step = stepRow(b.store, id, "build");
  assert.deepEqual([step.status, step.strikes], ["failed", 3]);
  assert.match(step.reason, /stopped after 3 failed attempts \(circuit breaker\)/);
  assert.equal(attempts(b.store, id).length, 3, "no fourth attempt");
  assert.match(b.orch.run(id).reason, /circuit breaker/);
});

test("quitting the app mid-turn is not a strike: the step resumes, still unknown, with its count untouched", async () => {
  const repo = await tempRepo();
  const a = await setup();
  a.orch.register(ONE_STEP);
  a.orch.start();
  const id = a.orch.startRun({ workflow: "one", repo });
  await settle(a.orch, () => a.runner.starts.length === 1);
  a.orch.stop({ quitting: true });

  const b = reopen(a);
  b.orch.start();
  await settle(b.orch, () => b.runner.starts.length === 1);
  const [lost, resumed] = attempts(b.store, id);
  assert.equal(lost.status, "unknown");
  assert.match(lost.reason, /was quit while this was running; whether it finished is not known/);
  assert.equal(resumed.cause, "resume");
  assert.equal(stepRow(b.store, id, "build").strikes, 0);
});

test("lost attempts count as strikes, so a step that keeps taking the app down stops", async () => {
  let state = await runningThenCrash();
  for (let boot = 1; boot <= 3; boot++) {
    const next = reopen(state);
    next.orch.start();
    await settle(next.orch);
    next.orch.stop();
    state = { ...state, ...next };
  }
  const step = stepRow(state.store, state.id, "build");
  assert.deepEqual([step.status, step.strikes], ["failed", 3]);
  assert.equal(state.orch.run(state.id).status, "failed");
});

test("after a restart runs wake at most two at once, five seconds apart", async () => {
  const repo = await tempRepo();
  const a = await setup({ limits: { agents: { default: 9 }, accounts: { default: 9 } } });
  a.orch.register(ONE_STEP);
  a.orch.start();
  const ids = [];
  for (let i = 0; i < 5; i++) {
    ids.push(a.orch.startRun({ workflow: "one", repo }));
    a.clock.advance(10); // distinct creation times: the oldest wakes first
  }
  await settle(a.orch, () => a.runner.starts.length === 5);
  a.orch.stop();

  const { orch, runner, store } = reopen(a, { wake: { max: 2, staggerMs: 5_000 }, limits: { agents: { default: 9 }, accounts: { default: 9 } } });
  const woken = () => runner.starts.map((s) => ids.indexOf(s.spec.key.replace(/-a\d+$/, "")));
  orch.start();
  await settle(orch, () => runner.starts.length === 1);
  a.clock.advance(4_999);
  await orch.idle();
  assert.equal(runner.starts.length, 1, "not before the stagger");
  a.clock.advance(1);
  await settle(orch, () => runner.starts.length === 2);
  a.clock.advance(10_000);
  await orch.idle();
  assert.equal(runner.starts.length, 2, "two at once, no more");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM attempts WHERE status = 'unknown' AND resume_claimed_at IS NULL").get().n, 3);

  runner.finish(runner.starts[0]);
  await settle(orch, () => orch.run(ids[0]).status === "succeeded");
  a.clock.advance(1_000);
  await settle(orch, () => runner.starts.length === 3);
  assert.deepEqual(woken(), [0, 1, 2], "oldest first");
});

test("a worktree cut short after git made its branch is finished, not made again", async () => {
  const repo = await tempRepo();
  const { orch, worktrees } = await setup();
  await git(repo, ["branch", "sochen/half-made"]);
  const wt = await orch.ensureWorktree({ cwd: repo, id: "half-made" });
  assert.equal(wt.branch, "sochen/half-made");
  assert.ok(wt.path.startsWith(worktrees));
  assert.equal(await git(wt.path, ["rev-parse", "--abbrev-ref", "HEAD"]), "sochen/half-made");
  assert.deepEqual(await orch.ensureWorktree({ cwd: repo, id: "half-made" }), wt, "a second call finds it");
  assert.ok(existsSync(wt.path));
});

/**
 * Workflow steps and agents' usage limits: a step whose agent reported a
 * limit waits for the reset, in the same conversation, with no strike and
 * no attempt spent; never a quick loop of launches.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { LIMIT_PROMPT, THROTTLE_PROMPT } from "../src/orchestrator.mjs";
import { attempts, cleanupAll, kinds, settle, setup, stepRow, tempRepo, workflow } from "./helpers.mjs";

after(cleanupAll);

const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();

const ONE = workflow(`name: one
steps:
  - id: build
    agent: claude
    prompt: build it
`);

/** The engine's PlanLimits, as the orchestrator sees it: paused until `until` on the clock. */
function pausedUntil(clock, agent, until) {
  return {
    pausedFor: (a) => (a === agent && clock.now() < until ? { kind: "limit", until: iso(until), reason: "Claude Code reached its 5-hour limit; it resets at 12:00" } : null),
  };
}

async function started(options = {}) {
  const repo = await tempRepo();
  const ctx = await setup({ tickMs: 30_000, ...options });
  ctx.orch.register(ONE);
  ctx.orch.start();
  const id = ctx.orch.startRun({ workflow: "one", repo });
  return { ...ctx, id };
}

test("a step whose agent is at its limit waits, says why, and starts after the reset", async () => {
  const holder = {};
  const { orch, store, runner, clock, id } = await started({ planLimits: { pausedFor: (a) => holder.limits?.pausedFor(a) ?? null } });
  holder.limits = pausedUntil(clock, "claude", clock.now() + HOUR);
  await settle(orch, () => stepRow(store, id, "build").reason?.startsWith("paused: "));
  assert.equal(runner.starts.length, 0, "nothing launched while paused");
  assert.match(stepRow(store, id, "build").reason, /paused: Claude Code reached its 5-hour limit/);
  assert.ok(kinds(store, id).includes("step.paused"));
  clock.advance(HOUR + 10_000);
  await settle(orch, () => runner.starts.length === 1);
  assert.equal(stepRow(store, id, "build").reason, null, "the pause note goes once it starts");
  assert.ok(kinds(store, id).includes("step.resumed"));
  const run = orch.run(id);
  assert.ok(Date.parse(run.deadlineAt) >= Date.parse(run.startedAt) + run.wallMs + HOUR, "time spent waiting is not the run's");
  assert.equal(attempts(store, id).length, 1);
});

test("a limit the agent reports mid-step: no strike, no attempt spent, the same conversation after the reset", async () => {
  const { orch, store, runner, clock, id } = await started();
  await settle(orch, () => runner.starts.length === 1);
  const first = runner.starts[0];
  first.hooks.session("sess-1");
  const reset = clock.now() + 2 * HOUR;
  first.hooks.turn({ stopReason: "error", reply: null, error: "You've hit your session limit", limit: { window: "five_hour", resetsAt: iso(reset), source: "claude-error" } });
  await settle(orch, () => attempts(store, id).length === 2);
  const [a1, a2] = attempts(store, id);
  assert.equal(a1.status, "failed");
  assert.match(a1.reason, /usage limit; it resets at/);
  assert.equal(a2.cause, "resume");
  assert.equal(stepRow(store, id, "build").strikes, 0);
  assert.equal(orch.run(id).attemptsUsed, 1, "the carry-on attempt spends none of the budget");
  assert.ok(kinds(store, id).includes("attempt.limited"));
  assert.ok(first.stopped, "the limited session is closed");
  // Before the reset nothing starts, however often the orchestrator looks.
  clock.advance(HOUR);
  await orch.idle();
  assert.equal(runner.starts.length, 1);
  clock.advance(HOUR + MIN);
  await settle(orch, () => runner.starts.length === 2);
  const second = runner.starts[1];
  assert.equal(second.spec.resume, "sess-1");
  assert.ok(second.spec.prompt.startsWith(LIMIT_PROMPT));
  runner.finish(second);
  await settle(orch, () => orch.run(id).status === "succeeded");
});

test("a limit with no reset time is tried again after 15 minutes, then 30: never a quick loop, never the breaker", async () => {
  const { orch, store, runner, clock, id } = await started();
  await settle(orch, () => runner.starts.length === 1);
  const unknown = { window: null, resetsAt: null, source: "codex-error" };
  runner.starts[0].hooks.turn({ stopReason: "error", limit: unknown });
  await settle(orch, () => attempts(store, id).length === 2);
  const firstWait = Date.parse(JSON.parse(attempts(store, id)[1].output).notBefore) - clock.now();
  assert.equal(firstWait, 15 * MIN);
  clock.advance(14 * MIN);
  await orch.idle();
  assert.equal(runner.starts.length, 1);
  clock.advance(2 * MIN);
  await settle(orch, () => runner.starts.length === 2);
  runner.starts[1].hooks.turn({ stopReason: "error", limit: unknown });
  await settle(orch, () => attempts(store, id).length === 3);
  const secondWait = Date.parse(JSON.parse(attempts(store, id)[2].output).notBefore) - clock.now();
  assert.equal(secondWait, 30 * MIN);
  clock.advance(31 * MIN);
  await settle(orch, () => runner.starts.length === 3);
  runner.starts[2].hooks.turn({ stopReason: "error", limit: unknown });
  await settle(orch, () => attempts(store, id).length === 4);
  assert.equal(stepRow(store, id, "build").strikes, 0, "a limit is not the step's failure");
  assert.equal(orch.run(id).status, "running");
});

test("an error that is not a limit still counts a strike", async () => {
  const { orch, store, runner, id } = await started();
  await settle(orch, () => runner.starts.length === 1);
  runner.starts[0].hooks.turn({ stopReason: "error", error: "boom" });
  await settle(orch, () => attempts(store, id).length === 2);
  assert.equal(stepRow(store, id, "build").strikes, 1);
  assert.equal(attempts(store, id)[1].cause, "retry");
});

test("when the limits change (Resume now, a reset), a waiting step looks again at once", async () => {
  const holder = {};
  const { orch, store, runner, clock, id } = await started({ planLimits: { pausedFor: (a) => holder.limits?.pausedFor(a) ?? null } });
  holder.limits = pausedUntil(clock, "claude", clock.now() + 3 * HOUR);
  await settle(orch, () => stepRow(store, id, "build").reason?.startsWith("paused: "));
  holder.limits = null; // the person said it may go again
  await orch.idle();
  assert.equal(runner.starts.length, 0, "its next look is hours away");
  orch.limitsChanged();
  await settle(orch, () => runner.starts.length === 1);
});

const SHORT = workflow(`name: short
budget: { time: 1h, attempts: 5 }
steps:
  - id: build
    agent: claude
    prompt: build it
  - id: docs
    agent: claude
    prompt: write the docs
`);

/** Two steps side by side, a one-hour budget, and limits the test can switch. */
async function shortRun() {
  const repo = await tempRepo();
  const holder = {};
  const ctx = await setup({ tickMs: 30_000, planLimits: { pausedFor: (a) => holder.limits?.pausedFor(a) ?? null } });
  ctx.orch.register(SHORT);
  ctx.orch.start();
  const id = ctx.orch.startRun({ workflow: "short", repo });
  return { ...ctx, holder, id };
}

test("time spent waiting counts once: looking again moves no deadline, steps side by side do not add up, the run is not timed out meanwhile", async () => {
  const { orch, store, runner, clock, holder, id } = await shortRun();
  holder.limits = pausedUntil(clock, "claude", clock.now() + 3 * HOUR);
  await settle(orch, () => stepRow(store, id, "build").reason?.startsWith("paused: ") && stepRow(store, id, "docs").reason?.startsWith("paused: "));
  const first = orch.run(id).deadlineAt;
  const left = Date.parse(first) - clock.now();
  for (let i = 0; i < 3; i++) {
    clock.advance(10 * MIN);
    orch.limitsChanged();
    await orch.idle();
  }
  assert.equal(orch.run(id).deadlineAt, first, "looking again moves no deadline");
  clock.advance(3 * HOUR);
  await settle(orch, () => runner.starts.length === 2);
  assert.equal(orch.run(id).status, "running", "not timed out while it waited, though its hour is long gone");
  assert.equal(Date.parse(orch.run(id).deadlineAt), clock.now() + left, "the time it had left, once, from when the wait ended");
});

test("a limit with no reset time: after a day of waiting, the person decides", async () => {
  const { orch, store, runner, clock, holder, id } = await shortRun();
  holder.limits = { pausedFor: () => ({ kind: "limit", until: null, reason: "Codex reached its usage limit and did not say when it resets" }) };
  await settle(orch, () => stepRow(store, id, "build").reason?.startsWith("paused: "));
  for (let h = 0; h < 25; h++) {
    clock.advance(HOUR);
    await orch.idle();
  }
  await settle(orch, () => orch.run(id).status === "failed");
  assert.match(orch.run(id).reason, /did not say when it resets; retry the run once it has/);
  assert.equal(runner.starts.length, 0);
});

test("limits hit again and again without a reset time: after a day in all, the person decides", async () => {
  const { orch, store, runner, clock, id } = await started();
  await settle(orch, () => runner.starts.length === 1);
  runner.starts[0].hooks.turn({ stopReason: "error", limit: { window: null, resetsAt: null, source: "codex-error" } });
  await settle(orch, () => attempts(store, id).length === 2);
  // As if this had gone on since yesterday.
  const pending = attempts(store, id)[1];
  const output = { ...JSON.parse(pending.output), limitSince: new Date(clock.now() - 25 * HOUR).toISOString() };
  store.db.prepare("UPDATE attempts SET output = ? WHERE id = ?").run(JSON.stringify(output), pending.id);
  clock.advance(16 * MIN);
  await settle(orch, () => runner.starts.length === 2);
  runner.starts[1].hooks.turn({ stopReason: "error", limit: { window: null, resetsAt: null, source: "codex-error" } });
  await settle(orch, () => orch.run(id).status === "failed");
  assert.match(orch.run(id).reason, /without naming a time it resets/);
});

test("a short throttle is retried a minute later with no strike, then counts as a failure after five in a row", async () => {
  const { orch, store, runner, clock, id } = await started();
  await settle(orch, () => runner.starts.length === 1);
  runner.starts[0].hooks.turn({ stopReason: "error", error: "429 Too Many Requests", throttled: true });
  await settle(orch, () => attempts(store, id).length === 2);
  assert.equal(stepRow(store, id, "build").strikes, 0);
  assert.equal(orch.run(id).attemptsUsed, 1);
  clock.advance(30_000);
  await orch.idle();
  assert.equal(runner.starts.length, 1, "not before its minute");
  clock.advance(40_000);
  await settle(orch, () => runner.starts.length === 2);
  assert.ok(runner.starts[1].spec.prompt.startsWith(THROTTLE_PROMPT));
  for (let i = 2; i <= 5; i++) {
    runner.starts[i - 1].hooks.turn({ stopReason: "error", error: "429 Too Many Requests", throttled: true });
    await settle(orch, () => attempts(store, id).length === i + 1);
    // A minute, doubling: 2, 4, 8, 16.
    clock.advance(2 ** (i - 1) * MIN + 5_000);
    await settle(orch, () => runner.starts.length === i + 1);
  }
  assert.equal(stepRow(store, id, "build").strikes, 0);
  runner.starts[5].hooks.turn({ stopReason: "error", error: "429 Too Many Requests", throttled: true });
  await settle(orch, () => attempts(store, id).length === 7);
  assert.equal(stepRow(store, id, "build").strikes, 1, "the sixth in a row is a failed attempt");
  assert.equal(attempts(store, id)[6].cause, "retry");
});

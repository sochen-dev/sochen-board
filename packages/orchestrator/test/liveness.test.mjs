/**
 * Liveness: a quiet agent is nudged, then retried from its last
 * checkpoint; budgets stop runs that go on too long or try too often;
 * limits cap agents and accounts; nothing starts on battery when asked.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NUDGE_PROMPT } from "../src/orchestrator.mjs";
import { ScriptedRunner, attempts, cleanupAll, kinds, reopen, settle, setup, stepRow, tempRepo, workflow } from "./helpers.mjs";

after(cleanupAll);

const MIN = 60_000;
const ONE_STEP = workflow(`name: one
steps:
  - id: build
    prompt: build the thing
`);

test("a silent agent is nudged after 10 minutes, then retried from its last checkpoint", async () => {
  const repo = await tempRepo();
  // The first attempt leaves half-done work behind, then goes quiet.
  const runner = new ScriptedRunner({ onStart: (e) => e.spec.key.endsWith("a1") && writeFileSync(join(e.spec.cwd, "half-done.txt"), "…\n") });
  const { orch, store, clock } = await setup({ runner });
  orch.register(ONE_STEP);
  orch.start();
  const id = orch.startRun({ workflow: "one", repo });
  await settle(orch, () => runner.starts.length === 1);
  const first = runner.starts[0];
  const cwd = first.spec.cwd;
  assert.ok(existsSync(join(cwd, "half-done.txt")));

  clock.advance(9 * MIN);
  first.hooks.event(); // still talking at 9 minutes
  clock.advance(9 * MIN);
  await orch.idle();
  assert.deepEqual(first.nudges, [], "9 quiet minutes is not 10");

  clock.advance(1 * MIN);
  await settle(orch, () => first.nudges.length === 1);
  assert.equal(first.nudges[0], NUDGE_PROMPT.replace("{minutes}", "10"));
  assert.ok(kinds(store, id).includes("attempt.nudged"));
  assert.equal(attempts(store, id)[0].status, "running", "a nudge is not a verdict");

  clock.advance(10 * MIN);
  await settle(orch, () => runner.starts.length === 2);
  const [lost, retry] = attempts(store, id);
  assert.equal(lost.status, "failed");
  assert.match(lost.reason, /no word from the agent for 20 min, even after a nudge/);
  assert.deepEqual([retry.cause, retry.generation], ["retry", 2]);
  assert.equal(first.stopped, true);
  assert.equal(existsSync(join(cwd, "half-done.txt")), false, "the worktree is back at its checkpoint");
  assert.match(runner.starts[1].spec.prompt, /An earlier attempt at this did not finish: no word from the agent/);
  assert.equal(stepRow(store, id, "build").strikes, 1);
});

test("the person can nudge an agent themselves, and only one that is working", async () => {
  const repo = await tempRepo();
  const { orch, store, runner } = await setup();
  orch.register(ONE_STEP);
  orch.start();
  const id = orch.startRun({ workflow: "one", repo });
  await settle(orch, () => runner.starts.length === 1);
  orch.nudge(id, "build");
  await settle(orch, () => runner.starts[0].nudges.length === 1);
  runner.finish(runner.starts[0]);
  await settle(orch, () => orch.run(id).status === "succeeded");
  orch.nudge(id, "build");
  await orch.idle();
  assert.equal(runner.starts[0].nudges.length, 1);
  assert.ok(kinds(store, id).includes("mail.ignored"));
});

test("an agent waiting on the person is not silent, however long it waits", async () => {
  const repo = await tempRepo();
  const { orch, store, clock, runner } = await setup();
  orch.register(ONE_STEP);
  orch.start();
  const id = orch.startRun({ workflow: "one", repo });
  await settle(orch, () => runner.starts.length === 1);
  const entry = runner.starts[0];
  entry.hooks.blocked(true, { title: "run pnpm install" });
  assert.equal(attempts(store, id)[0].status, "waiting_person");
  assert.ok(store.needsYou().some((n) => n.id === id && n.reason === "build: the agent asks to run pnpm install"));
  clock.advance(45 * MIN);
  await orch.idle();
  assert.deepEqual(entry.nudges, []);

  entry.hooks.blocked(false, null);
  assert.equal(store.needsYou().some((n) => n.id === id), false);
  clock.advance(10 * MIN);
  await settle(orch, () => entry.nudges.length === 1);
});

test("a run that outlives its time budget stops, and its agent with it", async () => {
  const repo = await tempRepo();
  const { orch, clock, runner } = await setup({ silenceMs: 10 * 60 * MIN });
  orch.register(workflow(`name: short
budget: { time: 1h }
steps:
  - id: build
    prompt: build
`));
  orch.start();
  const id = orch.startRun({ workflow: "short", repo });
  await settle(orch, () => runner.starts.length === 1);
  clock.advance(60 * MIN);
  await settle(orch, () => orch.run(id).status === "failed");
  assert.equal(orch.run(id).reason, "ran out of time: its budget is 1 h");
  await settle(orch, () => runner.starts[0].stopped);
});

test("a run that uses up its attempts stops", async () => {
  const repo = await tempRepo();
  const { orch, store, runner } = await setup();
  orch.register(workflow(`name: tries
budget: { attempts: 2 }
steps:
  - id: build
    prompt: build
`));
  orch.start();
  const id = orch.startRun({ workflow: "tries", repo });
  await settle(orch, () => runner.starts.length === 1);
  runner.starts[0].hooks.turn({ stopReason: "error", error: "boom" });
  await settle(orch, () => runner.starts.length === 2);
  runner.starts[1].hooks.turn({ stopReason: "error", error: "boom" });
  await settle(orch, () => orch.run(id).status === "failed");
  assert.equal(orch.run(id).reason, "used its whole budget of 2 attempts");
  assert.equal(attempts(store, id).length, 2);
});

test("concurrency is capped per agent and per account", async () => {
  const repo = await tempRepo();
  const { orch, store, clock, runner } = await setup({
    limits: { agents: { default: 5, claude: 1 }, accounts: { default: 5 } },
  });
  orch.register(ONE_STEP);
  orch.start();
  const a = orch.startRun({ workflow: "one", repo });
  const b = orch.startRun({ workflow: "one", repo });
  await settle(orch, () => runner.starts.length === 1);
  clock.advance(5_000);
  await orch.idle();
  assert.equal(runner.starts.length, 1, "one claude at a time");
  const waiting = store.db.prepare("SELECT * FROM outbox WHERE kind = 'agent.start' AND status = 'pending'").get();
  assert.equal(waiting.tries, 0, "waiting for a slot is not a failed try");

  runner.finish(runner.starts[0]);
  await settle(orch, () => [a, b].some((id) => orch.run(id).status === "succeeded"));
  clock.advance(2_000);
  await settle(orch, () => runner.starts.length === 2);

  // Two agents on one account share its limit.
  const shared = await setup({ accountOf: () => "my-login", limits: { agents: { default: 5 }, accounts: { "my-login": 1 } } });
  shared.orch.register(ONE_STEP);
  shared.orch.register(workflow(`name: other
steps:
  - id: build
    agent: codex
    prompt: build
`));
  shared.orch.start();
  shared.orch.startRun({ workflow: "one", repo });
  shared.orch.startRun({ workflow: "other", repo });
  await settle(shared.orch, () => shared.runner.starts.length === 1);
  shared.clock.advance(5_000);
  await shared.orch.idle();
  assert.equal(shared.runner.starts.length, 1);
});

test("on battery, with the setting on, no run starts or resumes until the power is back", async () => {
  const repo = await tempRepo();
  let onBattery = true;
  const canStart = () => !onBattery;
  const { orch, runner, ...rest } = await setup({ canStart });
  orch.register(ONE_STEP);
  orch.start();
  const id = orch.startRun({ workflow: "one", repo });
  await orch.idle();
  assert.equal(orch.run(id).status, "queued");
  assert.equal(runner.starts.length, 0);

  onBattery = false;
  orch.kick();
  await settle(orch, () => runner.starts.length === 1);
  orch.stop();

  onBattery = true;
  const next = reopen({ ...rest }, { canStart });
  next.orch.start();
  await next.orch.idle();
  assert.equal(next.runner.starts.length, 0, "the resume waits for power too");
  onBattery = false;
  next.orch.kick();
  await settle(next.orch, () => next.runner.starts.length === 1);
});

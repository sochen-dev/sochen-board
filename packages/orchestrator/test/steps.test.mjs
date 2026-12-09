/**
 * The step kinds: a person's approval or answer, fan-out and join, the
 * test gate with its tree-hash cache and its fix loop, and waits.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "@sochen/engine/worktree.mjs";
import { policyFor } from "@sochen/engine/agent-policy.mjs";
import { nextTimeOfDay } from "../src/orchestrator.mjs";
import { parseWorkflow } from "../src/schema.mjs";
import { AGENTS, ScriptedRunner, attempts, cleanupAll, kinds, reopen, settle, setup, stepRow, tempRepo, workflow } from "./helpers.mjs";

after(cleanupAll);

const MIN = 60_000;
const GREEN = { verdict: "green", reason: "1/1 passed", counts: { total: 1, passed: 1, failed: 0 }, outputTail: "ok" };

// ── Person ─────────────────────────────────────────────────────────────

const ASK = workflow(`name: ask
steps:
  - id: build
    prompt: build it
  - id: approve
    needs: [build]
    person: "Ship it? The agent said: {{steps.build.reply}}"
  - id: after
    needs: [approve]
    prompt: "go on"
`);

async function waitingForPerson() {
  const repo = await tempRepo();
  const ctx = await setup();
  ctx.orch.register(ASK);
  ctx.orch.start();
  const id = ctx.orch.startRun({ workflow: "ask", repo });
  await settle(ctx.orch, () => ctx.runner.starts.length === 1);
  ctx.runner.finish(ctx.runner.starts[0], { reply: "all done, tests pass" });
  await settle(ctx.orch, () => ctx.orch.get(id).waiting.length === 1);
  return { ...ctx, id };
}

test("a person step waits in the store's needs-you list until approved, then the run goes on", async () => {
  const { orch, store, runner, id } = await waitingForPerson();
  assert.deepEqual(orch.get(id).waiting, [{ step: "approve", ask: "Ship it? The agent said: all done, tests pass", answer: "approve" }]);
  const needs = store.needsYou().find((n) => n.id === id);
  // No input to name the work by: the workflow's own name is the last resort.
  assert.deepEqual([needs.tier, needs.reason, needs.title], [0, "approve: Ship it? The agent said: all done, tests pass", "ask"]);
  assert.equal(attempts(store, id)[1].status, "waiting_person");

  orch.answer({ runId: id, step: "approve" });
  await settle(orch, () => runner.starts.length === 2);
  assert.equal(store.needsYou().some((n) => n.id === id), false);
  assert.deepEqual(JSON.parse(stepRow(store, id, "approve").output), { answer: "approved", approved: true });
});

test("rejecting a person step stops the run, and says so where the person looks", async () => {
  const { orch, store, id } = await waitingForPerson();
  orch.answer({ runId: id, step: "approve", approve: false, text: "not like this" });
  await settle(orch, () => orch.run(id).status === "failed");
  assert.equal(orch.run(id).reason, "approve: rejected: not like this");
  assert.equal(stepRow(store, id, "after").status, "canceled");
  assert.match(store.needsYou().find((n) => n.id === id).reason, /^workflow stopped: approve: rejected/);
});

test("a question that wants words is not settled by a bare approval", async () => {
  const repo = await tempRepo();
  const { orch, store, runner } = await setup();
  orch.register(workflow(`name: words
steps:
  - id: which
    person: { ask: "Which database?", answer: text }
  - id: build
    needs: [which]
    prompt: "use {{steps.which.answer}}"
`));
  orch.start();
  const id = orch.startRun({ workflow: "words", repo });
  await settle(orch, () => orch.get(id).waiting.length === 1);
  orch.answer({ runId: id, step: "which" });
  await orch.idle();
  assert.equal(orch.get(id).waiting.length, 1);
  assert.ok(kinds(store, id).includes("mail.ignored"));
  orch.answer({ runId: id, step: "which", text: "SQLite" });
  await settle(orch, () => runner.starts.length === 1);
  assert.equal(runner.starts[0].spec.prompt, "use SQLite");
});

// ── Fan-out and join ───────────────────────────────────────────────────

const writeItem = (e) => {
  const item = /write the (\w+) part/.exec(e.spec.prompt)?.[1] ?? "base";
  writeFileSync(join(e.spec.cwd, `${item}.txt`), `${item}\n`);
};

test("a fan-out runs 3 children at once, each in its own worktree, and the join brings their work together", async () => {
  const repo = await tempRepo();
  const runner = new ScriptedRunner({ onStart: writeItem });
  const { orch, store } = await setup({ runner, limits: { agents: { default: 3 } } });
  orch.register(workflow(`name: spread
steps:
  - id: base
    prompt: lay the groundwork
  - id: try
    needs: [base]
    fanout:
      each: [alpha, beta, gamma]
      prompt: "write the {{item}} part"
      parallel: 3
  - id: gather
    join: try
`));
  orch.start();
  const id = orch.startRun({ workflow: "spread", repo });
  await settle(orch, () => runner.starts.length === 1);
  runner.finish(runner.starts[0]);
  await settle(orch, () => runner.starts.length === 4);

  const children = runner.starts.slice(1);
  const runPath = orch.run(id).worktree.path;
  const cwds = children.map((c) => c.spec.cwd);
  assert.equal(new Set(cwds).size, 3, "three worktrees");
  assert.ok(!cwds.includes(runPath));
  for (const cwd of cwds) assert.ok(existsSync(join(cwd, "base.txt")), "each child starts from the work so far");
  assert.deepEqual(children.map((c) => c.spec.prompt).sort(), ["write the alpha part", "write the beta part", "write the gamma part"]);
  assert.deepEqual(store.db.prepare("SELECT name, parent FROM steps WHERE run_id = ? AND parent IS NOT NULL ORDER BY ord").all(id).map((r) => [r.name, r.parent]), [
    ["try.1", "try"], ["try.2", "try"], ["try.3", "try"],
  ]);
  assert.equal(stepRow(store, id, "gather").status, "pending", "the join waits for every child");

  for (const child of children) runner.finish(child, { reply: `${child.spec.prompt}: done` });
  await settle(orch, () => orch.run(id).status === "succeeded");
  for (const name of ["base", "alpha", "beta", "gamma"]) assert.equal(readFileSync(join(runPath, `${name}.txt`), "utf8"), `${name}\n`);
  for (const cwd of cwds) assert.equal(existsSync(cwd), false, "a joined child's worktree is removed");
  const gathered = JSON.parse(stepRow(store, id, "gather").output);
  assert.deepEqual(gathered.merged, ["try.1", "try.2", "try.3"]);
  assert.equal(gathered.replies.length, 3);
  assert.equal(JSON.parse(stepRow(store, id, "try").output).replies.length, 3);
});

test("with require: any, a fan-out succeeds on the children that did, and the join takes only theirs", async () => {
  const repo = await tempRepo();
  const runner = new ScriptedRunner({ onStart: writeItem });
  const { orch, store } = await setup({ runner, limits: { agents: { default: 3 } } });
  orch.register(workflow(`name: some
steps:
  - id: try
    fanout:
      each: [left, right]
      prompt: "write the {{item}} part"
      require: any
      parallel: 2
  - id: gather
    join: try
`));
  orch.start();
  const id = orch.startRun({ workflow: "some", repo });
  await settle(orch, () => runner.starts.length === 2);
  const [left, right] = [...runner.starts].sort((x, y) => x.spec.prompt.localeCompare(y.spec.prompt));
  left.hooks.turn({ stopReason: "cancelled" });
  runner.finish(right);
  await settle(orch, () => orch.run(id).status === "succeeded");
  const runPath = orch.run(id).worktree.path;
  assert.ok(existsSync(join(runPath, "right.txt")));
  assert.equal(existsSync(join(runPath, "left.txt")), false);
  assert.deepEqual(JSON.parse(stepRow(store, id, "gather").output).merged, ["try.2"]);
});

// ── The gate ───────────────────────────────────────────────────────────

const GATED = workflow(`name: gated
steps:
  - id: build
    prompt: build it
  - id: test
    needs: [build]
    gate: {}
`);

test("the gate keys results on the tree hash: the same tree is never tested twice", async () => {
  const repo = await tempRepo();
  let content = "one\n";
  let verdict = GREEN;
  const calls = [];
  const runner = new ScriptedRunner({ onStart: (e) => writeFileSync(join(e.spec.cwd, "work.txt"), content) });
  const verify = async (cwd, options) => (calls.push({ cwd, options }), verdict);
  const { orch, store } = await setup({ runner, verify });
  orch.register(GATED);
  orch.start();
  const go = async () => {
    const id = orch.startRun({ workflow: "gated", repo });
    await settle(orch, () => runner.starts.some((s) => s.spec.key.startsWith(id)));
    runner.finish(runner.starts.find((s) => s.spec.key.startsWith(id)));
    await settle(orch, () => ["succeeded", "failed"].includes(orch.run(id).status));
    return { id, gate: JSON.parse(stepRow(store, id, "test").output) };
  };

  const first = await go();
  assert.equal(calls.length, 1);
  assert.deepEqual({ command: calls[0].options.command, source: calls[0].options.source, script: calls[0].options.script }, { command: "npm test", source: "package.json", script: "test: node --test" });
  assert.equal(calls[0].options.repo, repo, "approval is for the person's repo");
  assert.equal(first.gate.cached, false);
  assert.match(first.gate.tree, /^[0-9a-f]{40}$/);

  // A second run that ends on exactly the same files: the result is reused.
  const second = await go();
  assert.equal(calls.length, 1, "not tested again");
  assert.deepEqual([second.gate.cached, second.gate.tree, second.gate.verdict], [true, first.gate.tree, "green"]);

  // Different files are a different tree.
  content = "two\n";
  verdict = { verdict: "red", reason: "1 of 1 failed", counts: { total: 1, passed: 0, failed: 1 }, outputTail: "not ok 1" };
  const third = await go();
  assert.equal(calls.length, 2);
  assert.equal(orch.run(third.id).status, "failed");
  assert.match(orch.run(third.id).reason, /^test: tests red: 1 of 1 failed/);
  // Red is an answer too, and stands for that tree.
  verdict = GREEN;
  const fourth = await go();
  assert.equal(calls.length, 2);
  assert.deepEqual([fourth.gate.verdict, fourth.gate.cached], ["red", true]);

  assert.deepEqual(store.db.prepare("SELECT verdict, suite FROM gate_results ORDER BY created_at").all().map((r) => [r.verdict, r.suite]), [
    ["green", "test:npm test"],
    ["red", "test:npm test"],
  ]);
});

test("an unclear result is not an answer: the same tree is tested again", async () => {
  const repo = await tempRepo();
  let calls = 0;
  const runner = new ScriptedRunner();
  const { orch } = await setup({ runner, verify: async () => (calls++, { verdict: "unknown", reason: "no result after 10 min" }) });
  orch.register(GATED);
  orch.start();
  for (const n of [1, 2]) {
    const id = orch.startRun({ workflow: "gated", repo });
    await settle(orch, () => runner.starts.length === n);
    runner.finish(runner.starts[n - 1]);
    await settle(orch, () => orch.run(id).status === "failed");
    assert.match(orch.run(id).reason, /tests unknown: no result after 10 min/, "unclear is never green");
  }
  assert.equal(calls, 2);
});

test("a red gate with a fix step sends the failure back to it, continuing its conversation", async () => {
  const repo = await tempRepo();
  let n = 0;
  const runner = new ScriptedRunner({ onStart: (e) => writeFileSync(join(e.spec.cwd, "impl.txt"), `version ${++n}\n`) });
  const verdicts = [
    { verdict: "red", reason: "1 of 3 failed", outputTail: "not ok 2 - adds negative numbers" },
    GREEN,
  ];
  const { orch, store } = await setup({ runner, verify: async () => verdicts.shift() });
  orch.register(workflow(`name: fixing
steps:
  - id: build
    prompt: add numbers
  - id: lint
    needs: [build]
    prompt: tidy up
  - id: test
    needs: [lint]
    gate: { fix: build }
`));
  orch.start();
  const id = orch.startRun({ workflow: "fixing", repo });
  await settle(orch, () => runner.starts.length === 1);
  runner.starts[0].hooks.session("sess-build");
  runner.finish(runner.starts[0]);
  await settle(orch, () => runner.starts.length === 2);
  runner.finish(runner.starts[1]);
  await settle(orch, () => runner.starts.length === 3);

  const fix = runner.starts[2];
  assert.equal(fix.spec.resume, "sess-build");
  assert.match(fix.spec.prompt, /^The repo's own tests are failing after your change \(1 of 3 failed\)/);
  assert.match(fix.spec.prompt, /not ok 2 - adds negative numbers/);
  assert.match(fix.spec.prompt, /The task was:\nadd numbers$/);
  assert.equal(stepRow(store, id, "lint").status, "pending", "steps between the fix and the gate run again");
  assert.equal(stepRow(store, id, "test").strikes, 1);

  runner.finish(fix);
  await settle(orch, () => runner.starts.length === 4); // lint again
  runner.finish(runner.starts[3]);
  await settle(orch, () => orch.run(id).status === "succeeded");
  assert.deepEqual(attempts(store, id).filter((a) => a.step === "build").map((a) => a.cause), ["start", "fix"]);
});

// ── The CI gate before a merge ─────────────────────────────────────────

const CI_FLOW = (merge = "merge: {}") => `name: shipping
steps:
  - id: build
    prompt: add numbers
  - id: ship
    needs: [build]
    ${merge}
`;

/** An agent that leaves a change behind each turn, so there is something to merge. */
const writer = () => {
  let n = 0;
  return new ScriptedRunner({ onStart: (e) => writeFileSync(join(e.spec.cwd, "impl.txt"), `version ${++n}\n`) });
};

test("CI gate: the merge waits while CI runs, saying so, and merges once it is green", async () => {
  const repo = await tempRepo();
  const answers = [{ state: "wait", reason: "CI is running", retryMs: 20_000 }, { state: "pass" }];
  const asked = [];
  const runner = writer();
  const { orch, store, clock } = await setup({ runner, ciGate: async (o) => (asked.push(o), answers.shift()) });
  orch.register(workflow(CI_FLOW()));
  orch.start();
  const id = orch.startRun({ workflow: "shipping", repo });
  await settle(orch, () => runner.starts.length === 1);
  runner.finish(runner.starts[0]);
  await settle(orch, () => asked.length === 1);
  assert.equal(asked[0].step.name, "ship");
  assert.equal(asked[0].worktree.branch, orch.run(id).worktree.branch, "asked about the run's own branch");
  await settle(orch, () => stepRow(store, id, "ship").reason === "waiting for CI: CI is running");
  assert.equal(await git(repo, ["log", "-1", "--format=%s"]), "init", "nothing merged while CI runs");
  clock.advance(20_000);
  await settle(orch, () => orch.run(id).status === "succeeded");
  assert.equal(stepRow(store, id, "ship").reason, null);
  assert.match(await git(repo, ["log", "-1", "--format=%s"]), /shipping/);
});

test("CI gate: red stops the run with the failing job named, and nothing is merged", async () => {
  const repo = await tempRepo();
  const runner = writer();
  const { orch } = await setup({ runner, ciGate: async () => ({ state: "red", reason: 'CI is red: test (step "Run tests") failed', prompt: "fenced" }) });
  orch.register(workflow(CI_FLOW()));
  orch.start();
  const id = orch.startRun({ workflow: "shipping", repo });
  await settle(orch, () => runner.starts.length === 1);
  runner.finish(runner.starts[0]);
  await settle(orch, () => orch.run(id).status === "failed");
  assert.match(orch.run(id).reason, /CI red: CI is red: test \(step "Run tests"\) failed/);
  assert.equal(runner.starts.length, 1, "no merge fix named: nobody is sent the failure");
  assert.equal(await git(repo, ["log", "-1", "--format=%s"]), "init");
});

test("CI gate: with the merge's fix, red goes back to that agent as a fenced prompt, a limited number of times", async () => {
  const repo = await tempRepo();
  const runner = writer();
  const prompt = "CI failed on the work you pushed. …\n\n````text\nnot ok 1\n````";
  const answers = [{ state: "red", reason: "test failed", prompt }, { state: "pass" }];
  const { orch, store } = await setup({ runner, ciGate: async () => answers.shift() });
  orch.register(workflow(CI_FLOW("merge: { fix: build }")));
  orch.start();
  const id = orch.startRun({ workflow: "shipping", repo });
  await settle(orch, () => runner.starts.length === 1);
  runner.starts[0].hooks.session("sess-build");
  runner.finish(runner.starts[0]);
  await settle(orch, () => runner.starts.length === 2);
  const fix = runner.starts[1];
  assert.equal(fix.spec.resume, "sess-build", "the same conversation");
  assert.equal(fix.spec.prompt, `${prompt}\n\nThe task was:\nadd numbers`);
  assert.equal(stepRow(store, id, "ship").strikes, 1);
  assert.ok(kinds(store, id).includes("ci"));
  runner.finish(fix);
  await settle(orch, () => orch.run(id).status === "succeeded");
  assert.deepEqual(attempts(store, id).filter((a) => a.step === "build").map((a) => a.cause), ["start", "fix"]);

  // Red every time: the step's strikes stop it.
  const repo2 = await tempRepo();
  const runner2 = writer();
  const again = await setup({ runner: runner2, strikes: 2, ciGate: async () => ({ state: "red", reason: "still red", prompt }) });
  again.orch.register(workflow(CI_FLOW("merge: { fix: build }")));
  again.orch.start();
  const id2 = again.orch.startRun({ workflow: "shipping", repo: repo2 });
  for (let i = 1; i <= 2; i++) {
    await settle(again.orch, () => runner2.starts.length === i);
    runner2.finish(runner2.starts[i - 1]);
  }
  await settle(again.orch, () => again.orch.run(id2).status === "failed");
  assert.match(again.orch.run(id2).reason, /circuit breaker/);
  assert.equal(runner2.starts.length, 2, "one fix, then the limit");
});

test("CI gate: a fix agent that may run only when the person drives it is never sent the failure", async () => {
  const repo = await tempRepo();
  const runner = writer();
  let interactive = false;
  const policyOf = (agent) => (interactive ? { use: "interactive", why: "Its terms say a person drives it." } : policyFor(agent));
  const { orch } = await setup({ runner, policyOf, ciGate: async () => ({ state: "red", reason: "test failed", prompt: "fenced" }) });
  orch.register(workflow(CI_FLOW("merge: { fix: build }")));
  orch.start();
  const id = orch.startRun({ workflow: "shipping", repo });
  await settle(orch, () => runner.starts.length === 1);
  interactive = true;
  runner.finish(runner.starts[0]);
  await settle(orch, () => orch.run(id).status === "failed");
  assert.equal(runner.starts.length, 1);
  assert.match(orch.run(id).reason, /CI red: test failed/);
});

test("a merge's fix must name an agent step it waits for", () => {
  const bad = parseWorkflow("name: x\nsteps:\n  - id: a\n    prompt: hi\n  - id: m\n    needs: [a]\n    merge: { fix: nope }\n", { agents: AGENTS });
  assert.match(bad.errors[0].message, /the merge's fix names "nope"/);
  const good = parseWorkflow(CI_FLOW("merge: { fix: build, message: Ship it }"), { agents: AGENTS });
  assert.deepEqual(good.errors, []);
  assert.equal(good.workflow.steps[1].fix, "build");
});

// ── Waits ──────────────────────────────────────────────────────────────

test("a wait holds its step until the time comes, and a restart neither moves the time nor counts a strike", async () => {
  const repo = await tempRepo();
  const ctx = await setup();
  ctx.orch.register(workflow(`name: later
steps:
  - id: nap
    wait: { for: 30m }
  - id: build
    needs: [nap]
    prompt: build
`));
  ctx.orch.start();
  const id = ctx.orch.startRun({ workflow: "later", repo });
  await settle(ctx.orch, () => stepRow(ctx.store, id, "nap").status === "waiting");
  const wakeAt = stepRow(ctx.store, id, "nap").wake_at;
  ctx.clock.advance(20 * MIN);
  ctx.orch.stop();

  const next = reopen(ctx);
  next.orch.start();
  await next.orch.idle();
  const nap = stepRow(next.store, id, "nap");
  assert.deepEqual([nap.status, nap.wake_at, nap.strikes], ["waiting", wakeAt, 0]);
  ctx.clock.advance(10 * MIN - 1);
  await next.orch.idle();
  assert.equal(next.runner.starts.length, 0);
  ctx.clock.advance(1);
  await settle(next.orch, () => next.runner.starts.length === 1);
});

test("until a time of day: the next one on an allowed day, in local time", () => {
  const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi).getTime();
  const friday = at(2026, 11, 27, 22, 0); // a Friday evening
  assert.equal(nextTimeOfDay(friday, "02:30"), at(2026, 11, 28, 2, 30));
  assert.equal(nextTimeOfDay(friday, "23:15"), at(2026, 11, 27, 23, 15));
  assert.equal(nextTimeOfDay(friday, "02:30", ["mon", "tue", "wed", "thu", "fri"]), at(2026, 11, 30, 2, 30), "the weekend is skipped");
});

test("git notes nothing on the person's branch while a run works", async () => {
  const repo = await tempRepo();
  const before = await git(repo, ["log", "--oneline"]);
  const runner = new ScriptedRunner({ onStart: (e) => writeFileSync(join(e.spec.cwd, "x.txt"), "x\n") });
  const { orch } = await setup({ runner, verify: async () => GREEN });
  orch.register(GATED);
  orch.start();
  const id = orch.startRun({ workflow: "gated", repo });
  await settle(orch, () => runner.starts.length === 1);
  runner.finish(runner.starts[0]);
  await settle(orch, () => orch.run(id).status === "succeeded");
  assert.equal(await git(repo, ["log", "--oneline"]), before);
  assert.equal(await git(repo, ["status", "--porcelain"]), "");
  assert.ok((await git(repo, ["for-each-ref", "--format=%(refname)", "refs/sochen/checkpoints"])).includes(`refs/sochen/checkpoints/${id}/build/1`));
});

// ── Merge, and the person's retry ──────────────────────────────────────

test("a merge your dirty checkout refuses stops the run without retrying; your retry finishes it", async () => {
  const repo = await tempRepo();
  const runner = new ScriptedRunner({ onStart: (e) => writeFileSync(join(e.spec.cwd, "feature.txt"), "new\n") });
  const { orch, store } = await setup({ runner });
  orch.register(workflow(`name: ship
inputs:
  task: {}
steps:
  - id: build
    prompt: "{{inputs.task}}"
  - id: merge
    needs: [build]
    merge: {}
`));
  orch.start();
  const id = orch.startRun({ workflow: "ship", repo, inputs: { task: "add the feature" } });
  await settle(orch, () => runner.starts.length === 1);
  writeFileSync(join(repo, "package.json"), "{}"); // the person is mid-edit
  runner.finish(runner.starts[0]);
  await settle(orch, () => orch.run(id).status === "failed");
  assert.match(orch.run(id).reason, /^merge: your checkout has uncommitted changes/);
  assert.equal(attempts(store, id).filter((a) => a.step === "merge").length, 1, "nothing a retry could fix is retried");
  assert.ok(existsSync(join(orch.run(id).worktree.path, "feature.txt")), "the work is kept");

  await git(repo, ["checkout", "--", "package.json"]);
  orch.retry(id);
  await settle(orch, () => orch.run(id).status === "succeeded");
  assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "new\n");
  assert.equal(await git(repo, ["log", "-1", "--format=%s"]), "ship: add the feature");
  assert.equal(stepRow(store, id, "build").generation, 1, "what succeeded is not redone");
  assert.equal(store.listTasks().find((t) => t.id === id).status, "merged");
});

// ── Names ──────────────────────────────────────────────────────────────

test("a run and its agents are named for the work, with the workflow and step beside it", async () => {
  const repo = await tempRepo();
  const { orch, store, runner } = await setup();
  orch.register(workflow(`name: build-and-check
inputs:
  task:
    description: What to build.
steps:
  - id: build
    prompt: "{{inputs.task}}"
  - id: approve
    needs: [build]
    person: "Ship it?"
`));
  orch.start();
  const id = orch.startRun({ workflow: "build-and-check", repo, inputs: { task: "Show skeleton rows while prices load.\nKeep the layout still." } });
  await settle(orch, () => runner.starts.length === 1);
  const { spec } = runner.starts[0];
  assert.equal(spec.name, "Show skeleton rows while prices load.");
  assert.deepEqual(spec.step, { runId: id, workflow: "build-and-check", step: "build", index: 1, total: 2, repo });
  assert.equal(orch.get(id).title, "Show skeleton rows while prices load.");
  assert.equal(orch.get(id).inputs.task.startsWith("Show skeleton rows"), true);
  assert.equal(store.listTasks({ limit: 5 }).find((t) => t.id === id).title, "Show skeleton rows while prices load.");
});

test("a run's given title, then its source's, come before its input", async () => {
  const { runTitle } = await import("../src/orchestrator.mjs");
  const source = JSON.stringify({ service: "github", ref: "acme/web#7", url: null, title: "Cart total ignores quantity" });
  assert.equal(runTitle({ task: "The text below comes from GitHub…", _source: source, _title: "Cart total, again" }, "fix"), "Cart total, again");
  assert.equal(runTitle({ task: "The text below comes from GitHub…", _source: source }, "fix"), "Cart total ignores quantity");
  assert.equal(runTitle({ other: "", task: "Tidy the logs" }, "fix"), "Tidy the logs");
  assert.equal(runTitle({ bug: "  \n  Null address on guest checkout\nmore" }, "fix"), "Null address on guest checkout");
  assert.equal(runTitle({}, "fix"), "fix");
  assert.ok(runTitle({ task: "x".repeat(400) }, "fix").length <= 120);
});

// ── Fan-out on a personal plan ─────────────────────────────────────────

const SPREAD = (extra = "") => workflow(`name: spread
steps:
  - id: try
    fanout:
      each: [alpha, beta, gamma]
      prompt: "write the {{item}} part"
${extra}  - id: gather
    join: try
`);

test("on a personal plan, a fan-out runs its children one at a time, and says an API key allows more", async () => {
  const repo = await tempRepo();
  const runner = new ScriptedRunner({ onStart: writeItem });
  const { orch, store } = await setup({ runner, limits: { agents: { default: 3 } } });
  orch.register(SPREAD());
  orch.start();
  const id = orch.startRun({ workflow: "spread", repo });
  await settle(orch, () => runner.starts.length === 1);
  const fanout = store.events({ taskId: id }).find((e) => e.kind === "fanout");
  assert.equal(fanout.payload.parallel, 1);
  assert.match(fanout.payload.note, /one child at a time: claude runs on your personal plan/);
  for (let n = 1; n <= 3; n++) {
    await settle(orch, () => runner.starts.length === n);
    assert.equal(runner.starts.length, n, "the next child waits for the one before");
    runner.finish(runner.starts[n - 1]);
  }
  await settle(orch, () => orch.run(id).status === "succeeded");
});

test("a fan-out's own parallel, or an API-key sign-in, runs children together", async () => {
  for (const [options, extra] of [[{}, "      parallel: 3\n"], [{ policyOf: (agent) => ({ ...policyFor(agent), onPlan: false }) }, ""]]) {
    const repo = await tempRepo();
    const runner = new ScriptedRunner({ onStart: writeItem });
    const { orch } = await setup({ runner, limits: { agents: { default: 3 } }, ...options });
    orch.register(SPREAD(extra));
    orch.start();
    const id = orch.startRun({ workflow: "spread", repo });
    await settle(orch, () => runner.starts.length === 3);
    for (const child of runner.starts) runner.finish(child);
    await settle(orch, () => orch.run(id).status === "succeeded");
  }
});

test("a fan-out's parallel is a whole number of children", () => {
  const { errors } = parseWorkflow(`name: w
steps:
  - id: try
    fanout:
      each: [a, b]
      prompt: "{{item}}"
      parallel: 0
`, { agents: AGENTS });
  assert.match(errors.map((e) => e.message).join("\n"), /try's parallel should be a whole number from 1 to 16|parallel should be a whole number from 1 to 16/);
});

test("a gate whose test command the person has not approved fails the step without a fix, and passes the trust record to the runner", async () => {
  const repo = await tempRepo();
  const runner = new ScriptedRunner();
  const seen = [];
  const trust = { check: () => "pending" };
  const verify = async (cwd, options) => (seen.push(options), { verdict: "unapproved", reason: "tests not run: the test command needs your OK", line: options.command });
  const { orch, store } = await setup({ runner, verify, testTrust: trust });
  orch.register(GATED);
  orch.start();
  const id = orch.startRun({ workflow: "gated", repo });
  await settle(orch, () => runner.starts.length === 1);
  runner.finish(runner.starts[0]);
  await settle(orch, () => orch.run(id).status === "failed");
  assert.match(orch.run(id).reason, /tests not run: the test command needs your OK/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].trust, trust);
  assert.equal(seen[0].repo, repo, "approval is for the person's repo, not the run's worktree");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM gate_results").get().n, 0, "a command that was not run says nothing about the tree");
});

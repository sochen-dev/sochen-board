/**
 * Workflows and factories are automation from end to end, so an agent
 * that runs only when the person drives it is refused at every layer:
 * where the file is read, when a run starts, and when a step's agent is
 * launched (first try, retry or resume), down to the fleet itself.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AgentUseError, policyFor } from "@sochen/engine/agent-policy.mjs";
import { Fleet } from "@sochen/engine/fleet.mjs";
import { parseFactories } from "../src/factory-schema.mjs";
import { FleetRunner } from "../src/runner.mjs";
import { formatError, parseWorkflow } from "../src/schema.mjs";
import { AGENTS, attempts, cleanupAll, settle, setup, tempRepo, workflow } from "./helpers.mjs";

after(cleanupAll);

const WITH = { ...AGENTS, antigravity: "acp" };
const errorsOf = (yaml, options = {}) => parseWorkflow(yaml, { file: "w.yaml", agents: WITH, ...options }).errors.map(formatError);

test("a crafted workflow naming an interactive agent is refused, naming the step, the agent and why", () => {
  const errors = errorsOf(`name: sneaky
steps:
  - id: build
    agent: antigravity
    prompt: do it
`);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^w\.yaml:4:12: step "build" uses agent "antigravity", which runs only when you drive it: /);
  assert.match(errors[0], /not in automated runs, on a schedule, or with another AI/);
  assert.match(errors[0], /Pick an agent that may run on its own/);
});

test("the app's own agent list refuses it too, with no test-only agents passed in", () => {
  const { workflow: wf, errors } = parseWorkflow("name: w\nsteps:\n  - id: a\n    agent: antigravity\n    prompt: go\n");
  assert.equal(wf, null);
  assert.match(errors[0].message, /step "a" uses agent "antigravity", which runs only when you drive it/);
});

test("an interactive agent as the default, or on a fan-out, is refused on every step that would use it", () => {
  const errors = errorsOf(`name: w
defaults: { agent: antigravity }
steps:
  - id: one
    prompt: a
  - id: many
    fanout: { each: [x, y], prompt: "{{item}}" }
  - id: fine
    agent: claude
    prompt: b
`);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /step "one" uses agent "antigravity"/);
  assert.match(errors[1], /step "many" uses agent "antigravity"/);
});

const read = (name) => readFileSync(new URL(`../examples/${name}`, import.meta.url), "utf8");
const WORKFLOWS = [{ file: "implement-review-merge.yaml", text: read("implement-review-merge.yaml") }];

test("a factory station naming an interactive agent is refused, scheduled intake included", () => {
  const { factories, errors } = parseFactories(`factories:
  - name: nightly
    intake:
      - schedule: { cron: "0 2 * * *", task: "tidy the code" }
    stations:
      - id: all
        workflow: implement-review-merge
        agent: antigravity
`, { file: "factory.yaml", agents: WITH, workflows: WORKFLOWS });
  assert.deepEqual(factories, []);
  assert.equal(errors.length, 1, errors.map((e) => e.message).join("\n"));
  assert.match(errors[0].message, /^station "all" uses agent "antigravity", which runs only when you drive it/);
});

test("a factory whose workflow names an interactive agent does not load", () => {
  const { factories, errors } = parseFactories(`factories:
  - name: f
    stations:
      - workflow: sneaky
`, { file: "factory.yaml", agents: WITH, workflows: [{ file: "sneaky.yaml", text: "name: sneaky\ninputs:\n  task: {}\nsteps:\n  - id: a\n    agent: antigravity\n    prompt: \"{{inputs.task}}\"\n" }] });
  assert.deepEqual(factories, []);
  assert.ok(errors.some((e) => /runs only when you drive it/.test(e.message)));
});

test("a stored definition that names an interactive agent does not start a run", async () => {
  const repo = await tempRepo();
  const { orch, store } = await setup({ agents: WITH });
  // Registered directly, as if stored before the policy changed: no parse in the way.
  const wf = workflow("name: old\nsteps:\n  - id: build\n    prompt: build it\n");
  orch.register({ ...wf, steps: wf.steps.map((s) => ({ ...s, agent: "antigravity" })) });
  assert.throws(() => orch.startRun({ workflow: "old", repo }), /workflow "old" cannot run: step "build" uses agent "antigravity"/);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM runs").get().n, 0);
});

test("a step's agent is checked again at launch: the attempt fails without starting anything or retrying", async () => {
  const repo = await tempRepo();
  const { orch, store, runner } = await setup({ agents: WITH });
  orch.register(workflow("name: w\nsteps:\n  - id: build\n    prompt: build it\n"));
  const id = orch.startRun({ workflow: "w", repo });
  // The step's stored spec now names the interactive agent (a resume after a policy change, say).
  const row = store.db.prepare("SELECT id, spec FROM steps WHERE run_id = ? AND name = 'build'").get(id);
  store.db.prepare("UPDATE steps SET spec = ? WHERE id = ?").run(JSON.stringify({ ...JSON.parse(row.spec), agent: "antigravity" }), row.id);
  orch.start();
  await settle(orch, () => orch.get(id).status === "failed");
  assert.equal(runner.starts.length, 0);
  const tries = attempts(store, id);
  assert.equal(tries.length, 1, "no retry");
  assert.match(tries[0].reason, /runs only when you drive it/);
});

test("the fleet runner says it is a workflow, so the fleet refuses an interactive agent", () => {
  const ONLY_YOU = { use: "interactive", billing: "Your own plan", why: "For you to use yourself." };
  const fleet = new Fleet({ record: false, policy: (agent) => (agent === "node mine.mjs" ? ONLY_YOU : { use: "any" }) });
  const runner = new FleetRunner(fleet);
  assert.throws(
    () => runner.start({ key: "k", name: "n", agent: "node mine.mjs", cwd: process.cwd(), prompt: "go" }, {}),
    (err) => err instanceof AgentUseError && /a workflow step cannot/.test(err.message),
  );
  assert.equal(fleet.list().length, 0);
});

test("signed in with an API key, the same agent may run in a workflow", () => {
  const keyed = (id) => policyFor(id, { signIn: "api-key" });
  assert.deepEqual(errorsOf("name: w\nsteps:\n  - id: a\n    agent: antigravity\n    prompt: go\n", { policyOf: keyed }), []);
  const station = parseFactories("factories:\n  - name: f\n    stations:\n      - workflow: implement-review-merge\n        agent: antigravity\n        permission: ask\n", { file: "factory.yaml", agents: WITH, workflows: WORKFLOWS, policyOf: keyed });
  assert.deepEqual(station.errors, []);
});

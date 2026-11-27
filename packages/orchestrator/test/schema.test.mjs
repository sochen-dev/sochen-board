/**
 * Workflow definitions: what validates, and errors that point at the
 * line and column a person has to fix.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { digestOf, formatError, loadWorkflows, parseDuration, parseWorkflow } from "../src/schema.mjs";
import { AGENTS, cleanupAll, tempDir } from "./helpers.mjs";

after(cleanupAll);

const EXAMPLE = new URL("../examples/implement-review-merge.yaml", import.meta.url);
const errorsOf = (yaml) => parseWorkflow(yaml, { file: "w.yaml", agents: { ...AGENTS, goose: "acp" } }).errors.map(formatError);

test("the example workflow validates: implement, gate, second-agent review, approve, merge", async () => {
  const { workflow, errors } = parseWorkflow(await readFile(EXAMPLE, "utf8"));
  assert.deepEqual(errors, []);
  assert.equal(workflow.name, "implement-review-merge");
  assert.deepEqual(workflow.steps.map((s) => [s.id, s.kind, s.needs]), [
    ["implement", "agent", []],
    ["test", "gate", ["implement"]],
    ["review", "agent", ["test"]],
    ["approve", "person", ["review"]],
    ["merge", "merge", ["approve"]],
  ]);
  const [implement, gate, review] = workflow.steps;
  assert.deepEqual([implement.agent, implement.permission, implement.silenceMs], ["claude", "edits", 600_000]);
  assert.deepEqual([review.agent, review.permission], ["codex", "read-only"]);
  assert.equal(gate.fix, "implement");
  assert.deepEqual(workflow.budget, { timeMs: 4 * 3_600_000, attempts: 12 });
  assert.deepEqual(workflow.inputs.task.required, true);
});

test("defaults fill in, and a join needs its fan-out without saying so", () => {
  const { workflow } = parseWorkflow(`name: d
steps:
  - id: try
    fanout:
      each: [a, b]
      prompt: "try {{item}}"
  - id: pick
    join: try
  - id: nap
    needs: pick
    wait: { for: 90s }
`, { agents: AGENTS });
  const [fanout, join, wait] = workflow.steps;
  assert.deepEqual([fanout.agent, fanout.permission, fanout.require, fanout.silenceMs], ["claude", "ask", "all", null]);
  assert.deepEqual(join.needs, ["try"]);
  assert.deepEqual(wait.needs, ["pick"]);
  assert.equal(wait.forMs, 90_000);
  assert.deepEqual(workflow.budget, { timeMs: 8 * 3_600_000, attempts: 30 });
});

test("every error carries its line and column, sorted, all at once", () => {
  const errors = errorsOf(`name: Has Spaces
colour: blue
steps:
  - id: build
    prompt: "{{inputs.missing}}"
    agent: robot
    permission: root
  - id: build
    gate: {}
  - id: check
    needs: [build, ghost]
    gate: { timeout: soon }
  - prompt: no id
  - id: both
    prompt: hi
    merge: {}
`);
  assert.deepEqual(errors, [
    "w.yaml:1:7: name should be lowercase letters, digits and dashes, such as implement-and-review",
    'w.yaml:2:1: a workflow has no "colour"; it takes "name", "description", "inputs", "budget", "defaults", "steps", "notify"',
    'w.yaml:5:13: {{inputs.missing}} names input "missing", which "inputs" does not declare',
    'w.yaml:6:12: step "build" names agent "robot", which Sochen Board does not know; use one of "claude", "codex", "goose"',
    'w.yaml:7:17: step "build"\'s permission should be one of "read-only", "ask", "edits"',
    'w.yaml:8:9: step id "build" is used twice',
    'w.yaml:11:20: step "check" needs "ghost", and there is no step with that id',
    "w.yaml:12:22: the gate's timeout should be a duration such as 30s, 10m, 4h or 2d",
    'w.yaml:13:5: every step needs an "id"',
    'w.yaml:16:5: step "both" has both "prompt" and "merge"; a step does one thing',
  ]);
});

test("a cycle is reported where it closes", () => {
  assert.deepEqual(errorsOf(`name: c
steps:
  - id: a
    needs: [c]
    prompt: one
  - id: b
    needs: [a]
    prompt: two
  - id: c
    needs: [b]
    prompt: three
`), ["w.yaml:7:13: steps wait on each other in a circle: a → c → b → a"]);
});

test("placeholders must name something that exists by then", () => {
  assert.deepEqual(errorsOf(`name: p
steps:
  - id: a
    prompt: "{{steps.b.reply}} {{item}}"
  - id: b
    needs: [a]
    person:
      ask: "{{steps.a.verdict}} {{nonsense}}"
`), [
    'w.yaml:4:13: {{steps.b.reply}} reads step "b", which "a" does not wait for; add it to needs',
    "w.yaml:4:13: {{item}} only means something in a fanout's prompt",
    'w.yaml:8:12: {{steps.a.verdict}}: a agent step has "reply"',
    "w.yaml:8:12: {{nonsense}} is not something a workflow can fill in; use {{inputs.<name>}}, {{steps.<id>.reply}} or, in a fanout, {{item}}",
  ]);
});

test("kinds check their own fields", () => {
  assert.deepEqual(errorsOf(`name: k
steps:
  - id: a
    agent: goose
    permission: edits
    prompt: hi
  - id: try
    needs: [a]
    fanout:
      each: [only-one]
      prompt: go
  - id: pick
    join: a
  - id: nap
    needs: [pick]
    wait: { for: 1m, until: "25:00" }
  - id: ok
    needs: [nap]
    gate: { fix: pick }
  - id: ask
    needs: [ok]
    person: { answer: maybe }
`), [
    'w.yaml:5:17: step "a" uses agent "goose", which speaks ACP and only runs with permission "ask"',
    'w.yaml:10:13: step "try"\'s each should list 2 to 16 items',
    'w.yaml:13:11: step "pick" joins "a", which is not a fanout',
    'w.yaml:16:11: step "nap"\'s wait takes exactly one of "for" (a duration) and "until" (a time of day)',
    'w.yaml:16:29: step "nap"\'s until should be a 24-hour time such as "02:30"',
    "w.yaml:19:18: the gate's fix should be an agent step; \"pick\" is a join step",
    'w.yaml:22:13: step "ask" needs "ask": what to ask the person',
    'w.yaml:22:23: step "ask"\'s answer should be one of "approve", "text"',
  ]);
});

test("broken YAML and an empty file say where", () => {
  assert.deepEqual(errorsOf("name: x\nsteps:\n  - id: a\n    prompt: [unclosed\n"), [
    "w.yaml:5:1: not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ]",
  ]);
  assert.deepEqual(errorsOf("name: x\nname: y\nsteps: []\n"), ["w.yaml:2:1: not valid YAML: Map keys must be unique"]);
  assert.deepEqual(errorsOf(""), ["w.yaml:1:1: the file is empty; a workflow needs a name and steps"]);
  assert.deepEqual(errorsOf("name: x\nsteps: []\n"), ['w.yaml:2:1: a workflow needs "steps", a list of at least one']);
});

test("durations read in their units, and nothing else is one", () => {
  assert.equal(parseDuration("30s"), 30_000);
  assert.equal(parseDuration("10m"), 600_000);
  assert.equal(parseDuration("1.5h"), 5_400_000);
  assert.equal(parseDuration("2d"), 172_800_000);
  for (const bad of ["10", "soon", "-1m", "0s", "", null]) assert.equal(parseDuration(bad), null, String(bad));
});

test("a repo's workflows load file by file: good ones register, bad ones report, names are unique", async () => {
  const repo = await tempDir();
  const dir = join(repo, ".sochen", "workflows");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "a.yaml"), "name: one\nsteps:\n  - id: s\n    prompt: hi\n");
  await writeFile(join(dir, "b.yml"), "name: one\nsteps:\n  - id: s\n    prompt: again\n");
  await writeFile(join(dir, "c.yaml"), "name: two\nsteps:\n  - id: s\n    wait: {}\n");
  await writeFile(join(dir, "notes.txt"), "not a workflow");
  const { workflows, errors } = await loadWorkflows(repo, { agents: AGENTS });
  assert.deepEqual(workflows.map((w) => w.workflow.name), ["one"]);
  assert.deepEqual(errors.map((e) => [e.file.endsWith("b.yml") ? "b" : "c", e.line, e.message]), [
    ["b", 1, `workflow "one" is also defined in ${join(dir, "a.yaml")}`],
    ["c", 4, 'step "s"\'s wait needs "for" (a duration) or "until" (a time of day)'],
  ]);
  assert.deepEqual(await loadWorkflows(await tempDir()), { workflows: [], errors: [] });
});

test("the digest follows the definition, not the file's formatting", () => {
  const a = parseWorkflow("name: d\nsteps:\n  - id: s\n    prompt: hi\n", { agents: AGENTS }).workflow;
  const b = parseWorkflow("# a comment\nname: d\nsteps: [{ id: s, prompt: hi }]\n", { agents: AGENTS }).workflow;
  const c = parseWorkflow("name: d\nsteps:\n  - id: s\n    prompt: hello\n", { agents: AGENTS }).workflow;
  assert.equal(digestOf(a), digestOf(b));
  assert.notEqual(digestOf(a), digestOf(c));
});

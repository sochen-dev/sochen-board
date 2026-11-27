/**
 * Notifications when a run finishes, and runs started from an issue: the
 * `notify` list and an input's `from`. The orchestrator sends nothing
 * itself; it hands each notification to the app's notifier once per
 * finish, through the outbox, with one key for every try.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { ManualClock } from "../src/clock.mjs";
import { NOTIFY_FIELDS, digestOf, parseWorkflow } from "../src/schema.mjs";
import { AGENTS, cleanupAll, kinds, reopen, settle, setup, tempRepo, until, workflow } from "./helpers.mjs";

after(cleanupAll);

const ASK = workflow(`name: ask
inputs:
  task:
    description: What to do.
    from: [github, sentry]
notify:
  - to: slack
  - to: source
    on: [succeeded]
    fields: [workflow, status]
  - to: linear
    issue: ENG-12
    state: Done
    on: [failed]
steps:
  - id: ok
    person: "Go ahead with {{inputs.task}}?"
`);

const errors = (yaml) => parseWorkflow(yaml, { agents: AGENTS }).errors.map((e) => `${e.line}:${e.col} ${e.message}`);

test("notify and from parse, with defaults; a definition without them keeps its shape and digest", () => {
  assert.deepEqual(ASK.inputs.task.from, ["github", "sentry"]);
  assert.deepEqual(ASK.notify, [
    { to: "slack", on: ["succeeded", "failed"] },
    { to: "source", on: ["succeeded"], fields: ["workflow", "status"] },
    { to: "linear", on: ["failed"], issue: "ENG-12", state: "Done" },
  ]);
  const plain = workflow("name: plain\ninputs:\n  task: {}\nsteps:\n  - id: a\n    prompt: hi\n");
  assert.ok(!("notify" in plain));
  assert.ok(!("from" in plain.inputs.task));
  assert.equal(digestOf(plain), digestOf(JSON.parse(JSON.stringify(plain))));
});

test("notify mistakes say where", () => {
  const found = errors(`name: bad
inputs:
  task:
    from: [jira]
notify:
  - to: email
  - to: github
  - to: github
    issue: not-an-issue
  - to: slack
    issue: ENG-1
    fields: [workflow, diff]
    on: [later]
  - to: source
  - on: [failed]
steps:
  - id: a
    prompt: hi
`);
  assert.deepEqual(found, [
    '4:12 input "task" can be filled from "github", "linear", "sentry", "hubspot", not "jira"',
    '6:9 a notification\'s to should be one of "slack", "github", "linear", "hubspot", "source"',
    '7:5 a notification to github needs "issue", such as owner/repo#12',
    "9:12 a github issue looks like owner/repo#12",
    '11:5 a notification to slack takes no "issue"',
    `12:24 "diff" is not a field a notification can carry; use ${NOTIFY_FIELDS.map((f) => `"${f}"`).join(", ")}`,
    '13:10 "later" is not how a run ends; use "succeeded", "failed", "canceled"',
    '15:5 a notification needs "to": one of "slack", "github", "linear", "hubspot", "source"',
  ]);
  assert.deepEqual(errors("name: s\nnotify:\n  - to: source\nsteps:\n  - id: a\n    prompt: hi\n"), [
    '3:9 a notification to "source" needs an input with "from", so the run has an issue to answer',
  ]);
});

test("a finished run hands each matching notification to the notifier once, with its source, and records it", async () => {
  const repo = await tempRepo();
  const calls = [];
  const notifier = async (request) => {
    calls.push(request);
    return { url: `https://example.invalid/${request.target.to}` };
  };
  const { orch, store } = await setup({ notifier });
  orch.register(ASK);
  orch.start();
  const source = { service: "github", ref: "acme/web#7", url: "https://github.com/acme/web/issues/7", title: "Cart total" };
  const id = orch.startRun({ workflow: "ask", repo, inputs: { task: "fix the cart" }, source });
  await settle(orch, () => orch.get(id).waiting.length === 1);
  assert.deepEqual(orch.get(id).source, source);
  assert.deepEqual(orch.get(id).inputs, { task: "fix the cart" }, "the source is not an input");
  assert.equal(calls.length, 0, "nothing before it finishes");

  orch.answer({ runId: id, step: "ok" });
  await settle(orch, () => orch.get(id).notifications.every((n) => n.status === "sent") && orch.get(id).notifications.length === 2);
  assert.deepEqual(calls.map((c) => [c.target.to, c.status, c.key, c.retry]), [
    ["slack", "succeeded", `${id}/notify/0/1`, false],
    ["source", "succeeded", `${id}/notify/1/1`, false],
  ]);
  assert.deepEqual(calls[1].run.source, source);
  assert.equal(calls[1].run.status, "succeeded");
  assert.deepEqual(orch.get(id).notifications.map((n) => [n.to, n.status, n.url]), [["slack", "sent", "https://example.invalid/slack"], ["source", "sent", "https://example.invalid/source"]]);
  assert.equal(kinds(store, id).filter((k) => k === "run.notified").length, 2);
  await orch.idle();
  assert.equal(calls.length, 2, "and never again");
});

test("a run that fails notifies the failed ones; a retried run that finishes again is a new round", async () => {
  const repo = await tempRepo();
  const calls = [];
  const { orch } = await setup({ notifier: async (r) => (calls.push(r), {}) });
  orch.register(ASK);
  orch.start();
  const id = orch.startRun({ workflow: "ask", repo, inputs: { task: "x" } });
  await settle(orch, () => orch.get(id).waiting.length === 1);
  orch.answer({ runId: id, step: "ok", approve: false });
  await settle(orch, () => calls.length === 2);
  assert.deepEqual(calls.map((c) => [c.target.to, c.key]), [["slack", `${id}/notify/0/1`], ["linear", `${id}/notify/2/1`]]);

  orch.retry(id);
  await settle(orch, () => orch.get(id).waiting.length === 1);
  orch.answer({ runId: id, step: "ok" });
  await settle(orch, () => calls.length === 4);
  assert.deepEqual(calls.slice(2).map((c) => [c.target.to, c.key]), [["slack", `${id}/notify/0/2`], ["source", `${id}/notify/1/2`]]);
});

test("a notification cut short after it was sent is tried again after a restart with the same key, marked as a retry", async () => {
  const repo = await tempRepo();
  const clockA = new ManualClock();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let frozen = false;
  const keysA = [];
  const a = await setup({
    clock: clockA,
    notifier: async (r) => (keysA.push(r.key), {}),
    // The post went out; the app froze before writing that down.
    faults: { afterPerform: (row) => (row.kind === "notify.send" ? ((frozen = true), held) : undefined) },
  });
  a.orch.register(workflow(`name: one
notify:
  - to: slack
steps:
  - id: ok
    person: "Go?"
`));
  a.orch.start();
  const id = a.orch.startRun({ workflow: "one", repo });
  await settle(a.orch, () => a.orch.get(id).waiting.length === 1);
  a.orch.answer({ runId: id, step: "ok" });
  await until(() => frozen);
  a.orch.stop();

  const keysB = [];
  const b = reopen({ file: a.file, clock: new ManualClock(clockA.now() + 2 * 60_000), worktrees: a.worktrees }, { notifier: async (r) => (keysB.push([r.key, r.retry]), { already: true }) });
  b.orch.start();
  await settle(b.orch, () => b.orch.get(id).notifications[0]?.status === "sent");
  assert.deepEqual(keysA, [`${id}/notify/0/1`]);
  assert.deepEqual(keysB, [[`${id}/notify/0/1`, true]], "the same key, so the notifier can find the post it already made");
  release();
  await a.orch.idle().catch(() => {});
  assert.equal(b.store.db.prepare("SELECT count(*) AS n FROM receipts WHERE scope = 'effect:notify.send'").get().n, 1);
});

test("without a notifier, a notification fails on its own and the run keeps its result", async () => {
  const repo = await tempRepo();
  const { orch, store } = await setup();
  orch.register(ASK);
  orch.start();
  const id = orch.startRun({ workflow: "ask", repo, inputs: { task: "x" } });
  await settle(orch, () => orch.get(id).waiting.length === 1);
  orch.answer({ runId: id, step: "ok" });
  await settle(orch, () => orch.get(id).notifications.length === 2 && orch.get(id).notifications.every((n) => n.status === "failed"));
  assert.equal(orch.get(id).status, "succeeded");
  assert.match(orch.get(id).notifications[0].error, /no integrations are set up/);
  assert.ok(kinds(store, id).includes("run.notify-failed"));
});

test("a source must name a service and a ref; a link that is not https is dropped", async () => {
  const repo = await tempRepo();
  const { orch } = await setup();
  orch.register(ASK);
  assert.throws(() => orch.startRun({ workflow: "ask", repo, inputs: { task: "x" }, source: { ref: "1" } }), /service and a ref/);
  const id = orch.startRun({ workflow: "ask", repo, inputs: { task: "x" }, source: { service: "sentry", ref: "77", url: "javascript:alert(1)" } });
  assert.equal(orch.get(id).source.url, null);
});

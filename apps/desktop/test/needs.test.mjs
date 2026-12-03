/**
 * The Needs-you queue: live tasks, workflow person steps and the store's
 * needs_you view, in one order, each with what can be done about it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CODEX_NOTE, failingLines, leadsToMerge, mergeWarning, needsQueue, stepLine, taskItem } from "../main/needs.mjs";

const live = (over = {}) => ({
  id: "t1",
  name: "Webhooks v2",
  agent: "claude",
  agentLabel: "Claude Code",
  cwd: "/work/api",
  status: "done",
  queue: [],
  evidence: { testsFailed: 0 },
  attention: { tier: 1, reason: "turn ended", since: "2026-11-26T09:00:00Z" },
  ...over,
});

test("a permission ask is answered in one click; merging is the risky one", () => {
  const ask = taskItem(live({ status: "blocked", pendingPermission: { requestId: "r", toolCall: { title: "npm ci", kind: "execute" }, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] }, attention: { tier: 0, reason: "waiting for permission", since: "x" } }));
  assert.equal(ask.kind, "permission");
  assert.equal(ask.title, "Claude Code wants to run a command");
  assert.equal(ask.command, "npm ci");
  assert.deepEqual(ask.actions.map((a) => [a.id, a.option, Boolean(a.risky)]), [["approve", "yes", false], ["deny", "no", false]]);
  const ready = taskItem(live({ worktree: { repo: "/work/api", branch: "b" }, verified: { verdict: "green", counts: { passed: 18, total: 18 } }, changes: { files: 2, added: 38, removed: 6 } }));
  assert.equal(ready.kind, "ready");
  assert.equal(ready.actions[0].id, "merge");
  assert.equal(ready.actions[0].risky, true);
  assert.deepEqual(ready.chips.map((c) => c.text), ["18/18 tests · checked by Sochen Board", "+38 −6 · 2 files"]);
  assert.equal(taskItem(live({ attention: { tier: 2, reason: "working" } })), null);
});

test("a held step shows the failing tests and, for Codex, why it could not ask", () => {
  const held = taskItem(live({
    agent: "codex",
    agentLabel: "Codex",
    held: { reason: "tests red: 2 failed" },
    queue: ["Document the signature check"],
    verified: { verdict: "red", counts: { passed: 31, total: 33 }, outputTail: "✔ ok one\n✖ webhooks/retry › backs off after a 429\nnot ok 3 - rejects an old timestamp\n" },
    attention: { tier: 0, reason: "next prompt held", since: "x" },
  }));
  assert.equal(held.kind, "held");
  assert.equal(held.title, "Next step held: tests red");
  assert.equal(held.note, CODEX_NOTE);
  assert.deepEqual(held.failing, ["webhooks/retry › backs off after a 429", "rejects an old timestamp"]);
  assert.deepEqual(held.queue, ["Document the signature check"]);
  assert.deepEqual(held.actions.map((a) => a.id), ["sendNext", "dropNext"]);
  assert.deepEqual(failingLines(""), []);
});

test("approving a workflow step that leads to a merge is risky; one that does not is not", () => {
  const run = {
    id: "run1",
    workflow: "ship",
    repo: "/work/web",
    status: "running",
    createdAt: "2026-11-26T08:00:00Z",
    steps: [
      { name: "review", kind: "agent", needs: [], status: "succeeded" },
      { name: "approve", kind: "person", needs: ["review"], status: "waiting", attempt: { id: 7 } },
      { name: "notify", kind: "agent", needs: ["approve"], status: "pending" },
      { name: "merge", kind: "merge", needs: ["notify"], status: "pending" },
      { name: "ask", kind: "person", needs: [], status: "waiting" },
    ],
    waiting: [{ step: "approve", ask: "Merge it?", answer: "approve" }, { step: "ask", ask: "Which name?", answer: "text" }],
  };
  assert.equal(leadsToMerge(run, "approve"), true);
  assert.equal(leadsToMerge(run, "ask"), false);
  const items = needsQueue({ runs: [run] });
  assert.deepEqual(items.map((i) => [i.step, i.actions[0].id, Boolean(i.actions[0].risky)]), [["approve", "runApprove", true], ["ask", "runAnswer", false]]);
  assert.equal(items[0].actions[0].label, "Approve and merge");
  assert.equal(items[0].title, "Merge it?");
});

test("workflow work is named for the work, with the workflow and step as small text, and never a run id", () => {
  const run = {
    id: "run-2c5977711d74",
    title: "Show skeleton rows while prices load",
    workflow: "implement-review-merge",
    repo: "/work/web",
    status: "running",
    createdAt: "2026-11-26T08:00:00Z",
    steps: ["implement", "test", "review", "approve", "merge"].map((name, i, all) => ({ name, kind: name === "approve" ? "person" : name === "merge" ? "merge" : "agent", needs: i ? [all[i - 1]] : [], status: name === "approve" ? "waiting" : "pending", parent: null })),
    waiting: [{ step: "approve", ask: "Merge it?", answer: "approve" }],
  };
  const [item] = needsQueue({ runs: [run] });
  assert.equal(item.name, "Show skeleton rows while prices load");
  assert.equal(item.meta, "approve · step 4 of 5 in implement-review-merge · web");
  assert.equal(item.agentLabel, "Workflow");
  assert.doesNotMatch(`${item.name} ${item.meta} ${item.title}`, /run-[0-9a-f]/);

  const step = { runId: run.id, workflow: "implement-review-merge", step: "implement", index: 1, total: 5, repo: "/work/web" };
  assert.equal(stepLine(step), "implement · step 1 of 5 in implement-review-merge");
  const agent = taskItem(live({ name: "Show skeleton rows while prices load", cwd: "/data/wt/run-2c5977711d74", repo: "/work/web", step }));
  assert.equal(agent.name, "Show skeleton rows while prices load");
  assert.equal(agent.meta, "implement · step 1 of 5 in implement-review-merge · web");
  assert.equal(agent.project, "/work/web");
});

test("one queue: blocked first, then the longest waiting; stored rows only for tasks not running", () => {
  const items = needsQueue({
    sessions: [
      live({ id: "a", attention: { tier: 1, reason: "turn ended", since: "2026-11-26T09:00:00Z" } }),
      live({ id: "b", status: "error", error: "boom", attention: { tier: 0, reason: "boom", since: "2026-11-26T09:30:00Z" } }),
    ],
    stored: [
      { id: "a", title: "dup", tier: 1, since: "2026-11-26T08:00:00Z" },
      { id: "old", title: "Docs", agent: "Codex", project: "/work/docs", tier: 0, reason: "tests failing", since: "2026-11-26T08:00:00Z" },
      { id: "run1", title: "a run", tier: 0, since: "2026-11-26T07:00:00Z" },
    ],
    runs: [{ id: "run1", status: "succeeded", steps: [], waiting: [] }],
  });
  assert.deepEqual(items.map((i) => i.key), ["stored:old", "task:b", "task:a"]);
  assert.deepEqual(items[0].actions.map((a) => a.id), ["dismiss"]);
});

test("merging with red or unclear tests stays possible, but the confirmation says so first", () => {
  assert.equal(mergeWarning({ verdict: "green", reason: "12 passed" }), null);
  assert.equal(mergeWarning({ verdict: "red", reason: "2 failed" }), "The last test run was red (2 failed). Merging puts failing code into your branch.");
  assert.match(mergeWarning({ verdict: "unknown", reason: "no tests ran" }), /^The last test run was unclear \(no tests ran\)/);
  assert.match(mergeWarning(null), /^No test run has checked this task/);
  const main = readFileSync(new URL("../main/index.mjs", import.meta.url), "utf8");
  assert.match(main, /const warning = mergeWarning\(s\.snapshot\(\)\.verified\);/);
  assert.match(main, /return \{ \.\.\.passkeys\.begin\(purpose\), expected, describe, warning, files, filesWarning: mergeCodeWarning\(files\) \};/);
  const dialog = readFileSync(new URL("../renderer/src/Confirm.tsx", import.meta.url), "utf8");
  assert.ok(dialog.indexOf("c.warning") > 0 && dialog.indexOf("c.warning") < dialog.indexOf('phase === "typed"'), "shown before the key or the typed name");
});

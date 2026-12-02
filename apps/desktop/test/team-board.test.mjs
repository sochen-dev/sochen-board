/**
 * Teammates' requests on the board: they wait in Needs you until the
 * person answers, only a request interrupts, finished work is offered
 * back (never sent by itself), and big texts stay out of the page state.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { borrowPrompt, localReviewPrompt, requestView, teamItems, teamNote, teammateReviewPrompt, teammateSwitchItems } from "../main/team-board.mjs";

const review = { id: "r1", kind: "review", direction: "in", peer: "BOB", peerName: "Bob", title: "Retry jitter", repo: "api", paths: ["src/retry.mjs"], branch: "sochen/jitter", note: "Is the cap right?", patch: "diff --git a/x b/x\n+```js\n+code\n", state: "waiting", at: "2026-11-27T09:00:00.000Z", taskId: null };
const run = { id: "r2", kind: "run", direction: "in", peer: "BOB", peerName: "Bob", title: "Add a CSV export", repo: "web", prompt: "Add a CSV export to the invoices page", state: "waiting", at: "2026-11-27T09:05:00.000Z", taskId: null };

test("a teammate's request waits in Needs you with accept and decline, and nothing is running", () => {
  const items = teamItems([requestView(review), requestView(run), { ...review, id: "out", direction: "out" }], { agentLabel: "Claude Code" });
  assert.deepEqual(items.map((i) => [i.key, i.kind, i.actions.map((a) => a.id)]), [
    ["team:r1", "team-request", ["teamAccept", "teamDecline"]],
    ["team:r2", "team-request", ["teamAccept", "teamDecline"]],
  ]);
  assert.match(items[0].title, /Bob asks you to review "Retry jitter"/);
  assert.match(items[0].note, /runs it here, on your plan, read-only/);
  assert.ok(items.every((i) => i.actions.every((a) => !a.risky)));
});

test("a handoff waits in Needs you with no one-click accept: accepting takes a repo and an agent, picked in the window", () => {
  const handoff = { id: "h1", kind: "handoff", direction: "in", peer: "BOB", peerName: "Bob", title: "Add mul", repo: "calc", base: "0123456789abcdef", summary: "S".repeat(2_000), patch: "diff --git a/m b/m\n+x\n", note: "", state: "waiting", at: "2026-11-27T09:00:00.000Z", taskId: null };
  const [item] = teamItems([requestView(handoff), requestView({ ...handoff, id: "h2", state: "declined" })]);
  assert.equal(item.kind, "team-handoff");
  assert.deepEqual(item.actions.map((a) => a.id), ["handoffAccept", "teamDecline"]);
  assert.match(item.title, /Bob hands "Add mul" off to you/);
  assert.deepEqual(item.chips.map((c) => c.text), ["their diff · 3 lines", "base 0123456", "shared with you only"]);
  assert.equal(item.detail.length, 600, "a preview of the summary, not all of it");
  const view = requestView(handoff);
  assert.equal(view.patch, undefined);
  assert.equal(view.summary, undefined);
  assert.equal(teamNote("request", handoff).yourMove, true);
  assert.match(teamNote("answer", { ...handoff, state: "accepted" }).title, /Bob took over/);
  assert.match(teamNote("answer", { ...handoff, state: "declined" }).title, /Bob declined/);
});

test("an accepted request is offered back only once its task has finished", () => {
  const accepted = { ...review, state: "accepted", taskId: "local-1" };
  const working = teamItems([accepted], { taskOf: () => ({ status: "working" }) });
  assert.deepEqual(working, []);
  const done = teamItems([accepted], { taskOf: () => ({ status: "done", lastReply: "Cap it at 30 s." }) });
  assert.equal(done[0].kind, "team-result");
  assert.equal(done[0].detail, "Cap it at 30 s.");
  assert.deepEqual(done[0].actions.map((a) => a.id), ["teamSend", "teamKeep"]);
  assert.deepEqual(teamItems([{ ...accepted, state: "sent" }]), []);
  assert.deepEqual(teamItems([{ ...accepted, state: "kept" }]), []);
});

test("only a request is your move; answers and results wait in the digest", () => {
  assert.equal(teamNote("request", review).yourMove, true);
  assert.equal(teamNote("answer", { ...review, state: "declined" }).yourMove, false);
  assert.equal(teamNote("result", review).yourMove, false);
  assert.notEqual(teamNote("request", review).key, teamNote("result", review).key);
});

test("the page state carries sizes, not the patch", () => {
  const v = requestView({ ...review, result: { text: "ok", patch: "a\nb\nc", branch: "x", at: "t" } });
  assert.equal("patch" in v, false);
  assert.equal(v.patchLines, 4);
  assert.deepEqual(v.result, { text: "ok", branch: "x", at: "t", patchLines: 3 });
});

test("Ctrl K finds teammates' tasks by title or file", () => {
  const mates = [{ key: "BOB", name: "Bob", tasks: [{ id: "1", title: "Retry jitter", agent: "Codex", status: "working", repo: "api", branch: null, paths: ["src/retry.mjs"] }] }];
  assert.equal(teammateSwitchItems(mates).length, 1);
  assert.equal(teammateSwitchItems(mates, "retry.mjs")[0].id, "team:BOB:1");
  assert.equal(teammateSwitchItems(mates, "billing").length, 0);
});

test("prompts: a teammate's diff is fenced so it cannot close its own block", () => {
  const p = teammateReviewPrompt(review);
  assert.match(p, /^"Bob", a teammate, asked for a review of their task "Retry jitter" \(branch "sochen\/jitter"\)/);
  assert.ok(p.includes("````diff\n"), "the fence is longer than any run of backticks in the diff");
  assert.match(borrowPrompt(run), /asked you to run this task:\n\nAdd a CSV export/);
  assert.match(localReviewPrompt({ name: "Fix it", base: "abc123" }), /git diff abc123/);
});

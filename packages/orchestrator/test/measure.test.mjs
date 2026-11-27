/**
 * Each measurement, from fixture git repos, events as the orchestrator
 * writes them, and fake Sentry and PostHog readings: reverts (git revert
 * and a revert pull request), a person's follow-up edits within the
 * window, the record's attempts, first-pass gates and person waits, the
 * per-day roll-up, and nothing made up when there is nothing to go on.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "@sochen/engine/worktree.mjs";
import { localDay } from "../src/cron.mjs";
import { findFollowUps, findReverts, laterCommits, mergedCommit, rollup, runFacts } from "../src/measure.mjs";
import { FakeSignals, factories, factoryRepo } from "./factory-helpers.mjs";
import { cleanupAll, setup, tempRepo } from "./helpers.mjs";

after(cleanupAll);

const DAY = 86_400_000;
const T0 = Date.parse("2026-11-01T09:00:00Z"); // the tests' manual clock starts here

/** Commit with dates `at`, as a person or as Sochen Board's merge would. */
async function commitAt(repo, at, message, files = {}) {
  for (const [rel, text] of Object.entries(files)) await writeFile(join(repo, rel), text);
  await git(repo, ["add", "-A"]);
  const date = new Date(at).toISOString();
  await git(repo, ["commit", "-q", "--allow-empty", "-m", message], { env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  return git(repo, ["rev-parse", "HEAD"]);
}

async function revertAt(repo, at, sha) {
  const date = new Date(at).toISOString();
  await git(repo, ["revert", "--no-edit", sha], { env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  return git(repo, ["rev-parse", "HEAD"]);
}

/**
 * A history: a merge of a.txt, a person's fix to it the next day, one of
 * Sochen Board's own merges touching it, a git revert of it, an edit to
 * another file, and an edit to a.txt after the window.
 */
async function history() {
  const repo = await tempRepo();
  const merge = await commitAt(repo, T0, "implement: add a", { "a.txt": "a\n" });
  const fix = await commitAt(repo, T0 + DAY, "Handle the empty case", { "a.txt": "a\nempty\n" });
  const ours = await commitAt(repo, T0 + 2 * DAY, "fix-with-test: crash on save", { "a.txt": "a\nempty\nsave\n" });
  const other = await commitAt(repo, T0 + 2 * DAY + 1000, "Docs", { "b.txt": "b\n" });
  const revert = await revertAt(repo, T0 + 3 * DAY, merge).catch(async () => {
    // a.txt changed since; undo by hand, the way a conflicted revert ends, with git's own message.
    await git(repo, ["revert", "--abort"]).catch(() => {});
    await git(repo, ["rm", "-q", "a.txt"]);
    return commitAt(repo, T0 + 3 * DAY, `Revert "implement: add a"\n\nThis reverts commit ${merge}.`);
  });
  const late = await commitAt(repo, T0 + 10 * DAY, "Bring a back", { "a.txt": "a again\n" });
  return { repo, merge, fix, ours, other, revert, late };
}

test("a merge as the repo has it: full sha, subject, time, files, on the branch", async () => {
  const h = await history();
  const m = await mergedCommit(h.repo, h.merge.slice(0, 7));
  assert.deepEqual(m, { sha: h.merge, subject: "implement: add a", at: T0, files: ["a.txt"], onHead: true });
  assert.equal(await mergedCommit(h.repo, "0000000"), null, "a merge the repo does not have is not guessed at");
});

test("reverts: git revert names the commit; a revert pull request repeats its subject", async () => {
  const h = await history();
  const merge = await mergedCommit(h.repo, h.merge);
  const later = await laterCommits(h.repo, merge.sha);
  assert.deepEqual(later.map((c) => c.sha), [h.fix, h.ours, h.other, h.revert, h.late]);
  assert.deepEqual(findReverts(merge, later).map((c) => c.sha), [h.revert]);

  // A squash-merged revert pull request, whose body does not name the commit.
  const repo = await tempRepo();
  const c = await commitAt(repo, T0, "implement-review-merge: add c (#13)", { "c.txt": "c\n" });
  await commitAt(repo, T0 + DAY, 'Revert "implement-review-merge: add c (#13)" (#14)', { "c.txt": "" });
  const mc = await mergedCommit(repo, c);
  assert.equal(findReverts(mc, await laterCommits(repo, c)).length, 1);
  // A different subject is not a revert of this one.
  assert.equal(findReverts({ ...mc, subject: "something else" }, await laterCommits(repo, c)).length, 0);
});

test("follow-ups: a person's later edits to the same files, within the window, not ours and not reverts", async () => {
  const h = await history();
  const merge = await mergedCommit(h.repo, h.merge);
  const later = await laterCommits(h.repo, merge.sha);
  const reverts = findReverts(merge, later);
  const found = findFollowUps(merge, later, { windowMs: 7 * DAY, exclude: [h.ours.slice(0, 7)], reverts });
  assert.deepEqual(found.map((c) => c.subject), ["Handle the empty case"]);
  // With a longer window, the late edit counts too.
  assert.equal(findFollowUps(merge, later, { windowMs: 14 * DAY, exclude: [h.ours.slice(0, 7)], reverts }).length, 2);
});

test("from the record: attempts, the first gate, red runs, and waits on a person until answered or the run ended", async () => {
  const { store } = await setup();
  const at = (min) => new Date(T0 + min * 60_000).toISOString();
  const ev = (task, kind, min, payload = {}) => store.appendEvent({ kind, taskId: task, ts: at(min), payload });
  ev("run-a", "gate", 1, { verdict: "red" });
  ev("run-a", "gate", 2, { verdict: "unknown" });
  ev("run-a", "gate", 3, { verdict: "green" });
  ev("run-a", "attention", 4, { step: "approve", reason: "approve: merge it?" });
  ev("run-a", "answered", 34, { step: "approve", approved: true });
  ev("run-b", "attention", 40, { step: "implement", reason: "implement: the agent asks to run npm i" });
  ev("run-b", "attention", 41, { reason: "workflow stopped: no step, so not a wait" });
  ev("run-b", "run.failed", 50, {});
  const facts = runFacts(store, ["run-a", "run-b"], T0 + 999 * 60_000);
  assert.deepEqual(facts, { attempts: 0, gates: ["red", "unknown", "green"], firstPass: 0, red: 2, personWaitMs: 40 * 60_000 });
  assert.deepEqual(runFacts(store, [], T0), { attempts: 0, gates: [], firstPass: null, red: 0, personWaitMs: 0 });
});

test("the roll-up says how many items each number rests on, and gives no number for none", () => {
  const item = (status, measures) => ({ status, measures: Object.fromEntries(Object.entries(measures).map(([k, v]) => [k, { value: v, final: true }])) });
  const r = rollup([
    item("merged", { lead: 60, first_pass: 1, attempts: 3, person_wait: 10, reverted: 0, followup: 2 }),
    item("merged", { lead: 120, first_pass: 0, attempts: 5, person_wait: 30, reverted: 1, followup: 0 }),
    item("merged", { lead: 300, attempts: 4, reverted: 0 }),
    item("failed", { first_pass: 0, attempts: 9, person_wait: 0 }),
  ]);
  assert.deepEqual(r.merged, { value: 3, n: 3 });
  assert.deepEqual(r.lead, { value: 120, n: 3 }, "the median");
  assert.deepEqual(r.first_pass, { value: 1 / 3, n: 3 });
  assert.deepEqual(r.attempts, { value: 4, n: 3 }, "per merged item only");
  assert.deepEqual(r.person_wait, { value: 40 / 3, n: 3 });
  assert.deepEqual(r.reverted, { value: 1 / 3, n: 3 });
  assert.deepEqual(r.followup, { value: 1 / 2, n: 2 });
  assert.deepEqual(r.sentry_new, { value: null, n: 0 });
  assert.deepEqual(r.posthog, { value: null, n: 0 });
  const none = rollup([]);
  for (const [k, v] of Object.entries(none)) assert.deepEqual(v, k === "merged" ? { value: 0, n: 0 } : { value: null, n: 0 }, k);
});

const MEASURED = `factories:
  - name: measured
    stations:
      - workflow: hold
    measure:
      followup: 7d
      sentry: { project: web, release: "web@{tag}" }
      posthog: { insight: 77, after: 2d }
`;

/** A loaded factory with one item merged as `sha`, finished at the clock's now. */
async function mergedItem(signals) {
  const repo = await factoryRepo(MEASURED);
  const sha = await commitAt(repo, T0, "hold: tidy the logs", { "log.txt": "quiet\n" });
  const ctx = await setup();
  const f = factories(ctx, { signals });
  const { factories: [{ id }] } = await f.load(repo);
  const at = new Date(T0).toISOString();
  const { id: itemId } = ctx.store.sql(
    "INSERT INTO factory_items (factory_id, source, ref, title, status, claimed_at, finished_at, merge_sha, updated_at) VALUES (?, 'manual', 'm1', 'tidy', 'merged', ?, ?, ?, ?) RETURNING id",
  ).get(id, new Date(T0 - 3 * 3_600_000).toISOString(), at, sha.slice(0, 7), at);
  return { ...ctx, repo, sha, f, id, itemId };
}

test("Sentry: new issues in the release a merge went out in, once there is one; PostHog: the insight at the merge and two days on", async () => {
  const signals = new FakeSignals({ sentry: ({ release }) => (release === "web@v1.4.0" ? 3 : 0), posthog: () => (signals.reads.filter((r) => r.service === "posthog").length === 1 ? 100 : 112) });
  const ctx = await mergedItem(signals);
  await ctx.f.pass();
  let m = ctx.f.measuresOf(ctx.itemId);
  assert.equal(m.sentry_new.value, null);
  assert.equal(m.sentry_new.detail.why, "not in a release yet");
  assert.equal(m.posthog.value, null, "only the before reading so far");
  assert.equal(m.posthog.detail.before, 100);
  assert.equal(m.reverted.value, 0);
  assert.equal(m.followup.value, 0);
  assert.equal(m.attempts.value, 0, "the record has no runs for this item, and says so");
  assert.equal(m.first_pass.value, null, "no gate ran; no first-pass number");

  ctx.clock.t += 3_600_000;
  await ctx.f.pass();
  assert.equal(signals.reads.filter((r) => r.service === "posthog").length, 1, "not read again before its wait is over");

  await git(ctx.repo, ["tag", "v1.4.0"]);
  ctx.clock.t += 2 * DAY + 60_000;
  await ctx.f.pass({ force: true });
  m = ctx.f.measuresOf(ctx.itemId);
  assert.deepEqual([m.sentry_new.value, m.sentry_new.detail.release], [3, "web@v1.4.0"]);
  assert.deepEqual([m.posthog.value, m.posthog.detail.before, m.posthog.detail.after, m.posthog.final], [12, 100, 112, true]);
  assert.deepEqual(signals.reads.find((r) => r.service === "sentry" && r.params.release), { service: "sentry", signal: "newIssues", params: { project: "web", release: "web@v1.4.0" } });
  assert.equal(ctx.store.sql("SELECT merge_sha FROM factory_items WHERE id = ?").get(ctx.itemId).merge_sha, ctx.sha, "the full sha, once looked up");
});

test("a person's later edit and a revert show up on the next look; the follow-up window closes the number", async () => {
  const ctx = await mergedItem(null);
  await ctx.f.pass();
  assert.equal(ctx.f.measuresOf(ctx.itemId).followup.value, 0);
  await commitAt(ctx.repo, T0 + DAY, "Quieter still", { "log.txt": "quieter\n" });
  await commitAt(ctx.repo, T0 + DAY + 1000, `Revert "hold: tidy the logs"\n\nThis reverts commit ${ctx.sha}.`, { "log.txt": "" });
  ctx.clock.t += 8 * DAY;
  await ctx.f.pass({ force: true });
  const m = ctx.f.measuresOf(ctx.itemId);
  assert.equal(m.followup.value, 1);
  assert.equal(m.followup.final, true, "the 7-day window has closed");
  assert.equal(m.reverted.value, 1);
  assert.equal(m.reverted.final, false, "a revert is watched for 30 days");
  assert.equal(m.sentry_new, undefined, "Sentry is not connected: not measured, not zero");
  assert.equal(m.posthog, undefined);
});

test("per day and in the view: stored per day, and a headline only with enough items", async () => {
  const ctx = await mergedItem(null);
  ctx.store.sql("INSERT INTO factory_measures (item_id, metric, value, final, measured_at) VALUES (?, 'lead', 10800000, 1, ?)").run(ctx.itemId, new Date(T0).toISOString());
  await ctx.f.pass();
  const day = localDay(T0);
  const rows = ctx.store.sql("SELECT metric, value, n FROM factory_days WHERE factory_id = ? AND day = ? ORDER BY metric").all(ctx.id, day).map((r) => ({ ...r }));
  assert.deepEqual(rows.find((r) => r.metric === "merged"), { metric: "merged", value: 1, n: 1 });
  assert.deepEqual(rows.find((r) => r.metric === "lead"), { metric: "lead", value: 10_800_000, n: 1 });
  assert.deepEqual(rows.find((r) => r.metric === "first_pass"), { metric: "first_pass", value: null, n: 0 });
  const view = ctx.f.get(ctx.id);
  assert.deepEqual(view.measures.summary.lead, { value: 10_800_000, n: 1 });
  assert.equal(view.measures.minSample, 3, "the view shows one item as not enough data");
  assert.equal(view.measures.series.lead.at(-1).value, 10_800_000);
  assert.equal(view.measures.series.lead.length, 14);
  assert.ok(view.measures.series.lead.slice(0, -1).every((d) => d.value === null && d.n === 0), "days with nothing are gaps, not zeros");
});

test("a merge that is not on the checked-out branch is not measured as if it were", async () => {
  const ctx = await mergedItem(null);
  await git(ctx.repo, ["checkout", "-q", "-b", "elsewhere", `${ctx.sha}~1`]);
  await ctx.f.pass();
  const m = ctx.f.measuresOf(ctx.itemId);
  assert.deepEqual([m.reverted.value, m.reverted.detail.why], [null, "the merge is not on the checked-out branch"]);
});

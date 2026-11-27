/**
 * What a factory's work came to, from the record, never from an agent's
 * own account of it.
 *
 *   From the orchestrator's tables (`runFacts`): how many attempts an item
 *   took, whether the repo's tests were green the first time the gate ran
 *   them, how many test runs were red or unclear, and how long the work
 *   waited on a person (each "attention" event to the "answered" that
 *   settles it, or the run's end).
 *
 *   From the repo's git history (`mergedCommit`, `laterCommits`,
 *   `findReverts`, `findFollowUps`): whether a merge was later reverted
 *   (a `git revert`, whose message names the commit, or a revert pull
 *   request, whose title is `Revert "<subject>"`), and later commits that
 *   touched the same files within a window, other than merges Sochen Board
 *   made itself: a person coming back to fix or finish the work.
 *
 * Nothing here leaves the computer; the service readings (Sentry, PostHog)
 * go through the person's own connections, in factory.mjs.
 */
import { git } from "@sochen/engine/worktree.mjs";

const SEP = "\x1f";
const REC = "\x1e";

const json = (text, fallback = {}) => {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
};

/**
 * A merge commit as the repo has it: full sha, subject, commit time, the
 * files it changed, and whether it is on the checked-out branch. Null when
 * the repo does not have it (a rewritten history, another clone).
 */
export async function mergedCommit(repo, sha) {
  if (!sha) return null;
  const full = await git(repo, ["rev-parse", "--verify", "-q", `${sha}^{commit}`]).catch(() => null);
  if (!full) return null;
  const [at, subject] = (await git(repo, ["show", "-s", `--format=%ct${SEP}%s`, full])).split(SEP);
  const files = (await git(repo, ["show", "--name-only", "--format=", full])).split(/\r?\n/).filter(Boolean);
  const onHead = await git(repo, ["merge-base", "--is-ancestor", full, "HEAD"]).then(() => true, () => false);
  return { sha: full, subject, at: Number(at) * 1000, files, onHead };
}

/** Commits on the checked-out branch after `sha`, oldest first, with the files each touched. Merge commits are left out. */
export async function laterCommits(repo, sha) {
  const out = await git(repo, ["log", "--reverse", "--no-merges", "--name-only", `--format=${REC}%H${SEP}%ct${SEP}%s${SEP}%b${SEP}`, `${sha}..HEAD`]);
  return out.split(REC).filter((r) => r.trim()).map((record) => {
    const end = record.lastIndexOf(SEP);
    const [hash, at, subject, ...body] = record.slice(0, end).split(SEP);
    return { sha: hash.trim(), at: Number(at) * 1000, subject, body: body.join(SEP), files: record.slice(end + 1).split(/\r?\n/).map((f) => f.trim()).filter(Boolean) };
  });
}

const withoutPr = (subject) => String(subject ?? "").replace(/\s+\(#\d+\)$/, "").trim();
const REVERT_TITLE = /^Revert "(.+)"$/;

/** Later commits that undo the merge: `git revert` names it; a revert pull request repeats its subject. */
export function findReverts(merge, commits) {
  return commits.filter((c) => {
    if (c.body.includes(`This reverts commit ${merge.sha}`)) return true;
    const m = REVERT_TITLE.exec(withoutPr(c.subject));
    return Boolean(m && withoutPr(m[1]) === withoutPr(merge.subject));
  });
}

/**
 * Later commits, within `windowMs` of the merge, that touched any file the
 * merge did: not reverts, and not merges Sochen Board made (`exclude`
 * holds their shas, full or short).
 */
export function findFollowUps(merge, commits, { windowMs, exclude = [], reverts = [] }) {
  const files = new Set(merge.files);
  const skip = new Set(reverts.map((c) => c.sha));
  const ours = (sha) => exclude.some((e) => e && sha.startsWith(e));
  return commits.filter((c) => c.at >= merge.at && c.at <= merge.at + windowMs && !skip.has(c.sha) && !ours(c.sha) && c.files.some((f) => files.has(f)));
}

/** The release a merge went out in, by the factory's template: {tag} is the first tag that contains it. Null until there is one. */
export async function releaseOf(repo, sha, template) {
  let tag = null;
  if (template.includes("{tag}")) {
    tag = (await git(repo, ["tag", "--contains", sha, "--sort=creatordate"]).catch(() => "")).split(/\r?\n/).find(Boolean) ?? null;
    if (!tag) return null;
  }
  return template.replaceAll("{tag}", tag ?? "").replaceAll("{sha}", sha).replaceAll("{short}", sha.slice(0, 7));
}

/** Every sha Sochen Board recorded merging, a task's or a run's: these are not a person's follow-up. */
export function mergedByUs(store) {
  return store.sql("SELECT json_extract(payload, '$.sha') AS sha FROM events WHERE kind = 'merged'").all().map((r) => r.sha).filter((s) => typeof s === "string" && s.length >= 7);
}

/**
 * What the orchestrator recorded about an item's runs: attempts, the
 * gate's verdicts in order, and the time spent waiting on a person.
 */
export function runFacts(store, runIds, now = Date.now()) {
  if (!runIds.length) return { attempts: 0, gates: [], firstPass: null, red: 0, personWaitMs: 0 };
  const ids = JSON.stringify(runIds);
  const attempts = store.sql("SELECT count(*) AS n FROM attempts WHERE run_id IN (SELECT value FROM json_each(?))").get(ids).n;
  const events = store.sql(
    `SELECT task_id, ts, kind, payload FROM events WHERE task_id IN (SELECT value FROM json_each(?))
     AND kind IN ('gate', 'attention', 'answered', 'run.succeeded', 'run.failed', 'run.canceled') ORDER BY id`,
  ).all(ids);
  const gates = [];
  let personWaitMs = 0;
  const open = new Map(); // "<run>/<step>" → since
  for (const e of events) {
    const p = json(e.payload);
    const t = Date.parse(e.ts);
    if (e.kind === "gate") gates.push(p.verdict ?? "unknown");
    else if (e.kind === "attention" && p.step) {
      const key = `${e.task_id}/${p.step}`;
      if (!open.has(key)) open.set(key, t);
    } else if (e.kind === "answered" && p.step) {
      const key = `${e.task_id}/${p.step}`;
      if (open.has(key)) personWaitMs += Math.max(0, t - open.get(key));
      open.delete(key);
    } else if (e.kind.startsWith("run.")) {
      for (const [key, since] of open) if (key.startsWith(`${e.task_id}/`)) {
        personWaitMs += Math.max(0, t - since);
        open.delete(key);
      }
    }
  }
  for (const since of open.values()) personWaitMs += Math.max(0, now - since);
  return {
    attempts,
    gates,
    firstPass: gates.length ? (gates[0] === "green" ? 1 : 0) : null,
    red: gates.filter((g) => g !== "green").length,
    personWaitMs,
  };
}

/** The middle value; the mean of the two middle ones for an even count. */
export function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);

/**
 * The factory's numbers from per-item measurements, for any set of items
 * (a day's, or the last two weeks'). Each is `{ value, n }`: `n` is how
 * many items it rests on, and `value` is null when there are none.
 *
 *   merged       items merged
 *   lead         median time from intake to merge (merged items)
 *   first_pass   share of items whose first test run was green
 *   attempts     mean attempts per merged item, retries included
 *   person_wait  mean time an item's work waited on a person
 *   reverted     share of merged items later reverted
 *   followup     share of merged items a person later edited the files of
 *   sentry_new   new Sentry issues in the releases the merges went out in
 *   posthog      mean change in the chosen insight, merge to a while after
 */
export function rollup(items) {
  const merged = items.filter((i) => i.status === "merged");
  const vals = (list, metric) => list.map((i) => i.measures[metric]?.value).filter((v) => typeof v === "number");
  const of = (value, n) => ({ value: n ? value : null, n });
  const lead = vals(merged, "lead");
  const firstPass = vals(items, "first_pass");
  const attempts = vals(merged, "attempts");
  const wait = vals(items, "person_wait");
  const reverted = vals(merged, "reverted");
  const followup = vals(merged, "followup").map((v) => (v > 0 ? 1 : 0));
  const sentry = vals(merged, "sentry_new");
  const posthog = merged.filter((i) => i.measures.posthog?.final).map((i) => i.measures.posthog.value).filter((v) => typeof v === "number");
  return {
    merged: { value: merged.length, n: merged.length },
    lead: of(median(lead), lead.length),
    first_pass: of(mean(firstPass), firstPass.length),
    attempts: of(mean(attempts), attempts.length),
    person_wait: of(mean(wait), wait.length),
    reverted: of(mean(reverted), reverted.length),
    followup: of(mean(followup), followup.length),
    sentry_new: of(sentry.reduce((a, b) => a + b, 0), sentry.length),
    posthog: of(mean(posthog), posthog.length),
  };
}

export const METRICS = ["merged", "lead", "first_pass", "attempts", "person_wait", "reverted", "followup", "sentry_new", "posthog"];

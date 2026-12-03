/**
 * CI states in one vocabulary, whatever the provider calls them, and how
 * often to look again.
 *
 *   queued · running · success · failure · cancelled · skipped
 *
 * plus "none" for a commit no CI has picked up (yet). Only "success" is
 * green: a cancelled run, a run that waits for approval, or no run at all
 * is never green.
 */

/** A provider's status and conclusion (GitHub's words) as one state. */
export function stateOf(status, conclusion) {
  if (status && status !== "completed") return status === "in_progress" ? "running" : "queued";
  switch (conclusion) {
    case "success":
      return "success";
    case "skipped":
    case "neutral":
      return "skipped";
    case "cancelled":
    case "stale":
      return "cancelled";
    case null:
    case undefined:
      return status === "completed" ? "failure" : "queued";
    default:
      // failure, timed_out, startup_failure, action_required: not green, and the person's move.
      return "failure";
  }
}

/** Worst first: what a group of states amounts to. */
const ORDER = ["failure", "cancelled", "running", "queued", "success", "skipped"];

/**
 * Several states as one. A failure shows as soon as it happens, even while
 * other jobs still run; all skipped is "skipped", not green.
 */
export function combine(states) {
  const list = states.filter(Boolean);
  if (!list.length) return "none";
  return ORDER.find((s) => list.includes(s)) ?? "none";
}

/** Whether nothing more will change: every run and check is completed. */
export const finished = (items) => items.length > 0 && items.every((i) => i.status === "completed");

/**
 * A commit's whole CI: its runs (the latest attempt of each) and other
 * apps' checks. `failing` names the jobs that failed, for the gate and
 * the notification.
 */
export function summarize({ runs: all = [], checks = [] } = {}) {
  const runs = current(all);
  const items = [...runs, ...checks];
  const state = combine(items.map((i) => stateOf(i.status, i.conclusion)));
  const failing = [];
  for (const r of runs) {
    for (const j of r.jobs ?? []) {
      if (j.attempt === r.attempt && stateOf(j.status, j.conclusion) === "failure") {
        failing.push({ run: r.name, runId: r.id, job: j.name, jobId: j.id, url: j.url, step: failedStep(j)?.name ?? null });
      }
    }
    if (stateOf(r.status, r.conclusion) === "failure" && !(r.jobs ?? []).some((j) => j.attempt === r.attempt && stateOf(j.status, j.conclusion) === "failure")) {
      failing.push({ run: r.name, runId: r.id, job: null, jobId: null, url: r.url, step: null });
    }
  }
  for (const c of checks) if (stateOf(c.status, c.conclusion) === "failure") failing.push({ run: null, runId: null, job: c.name, jobId: null, url: c.url, step: null, check: true });
  return { state, complete: finished(items), green: state === "success" && finished(items), failing };
}

/**
 * The runs that still count: a run cancelled because a newer run of the
 * same workflow on the same commit took its place (a concurrency group
 * with cancel-in-progress) is not red; the newer one decides.
 */
export function current(runs) {
  return runs.filter((r) => {
    if (stateOf(r.status, r.conclusion) !== "cancelled") return true;
    const same = (x) => x !== r && (x.path ?? x.name) === (r.path ?? r.name) && (x.event ?? null) === (r.event ?? null);
    return !runs.some((x) => same(x) && (x.createdAt ?? "") > (r.createdAt ?? "") && x.id !== r.id);
  });
}

/** The step a failed job failed at: the first that failed, else the last that did not succeed. */
export function failedStep(job) {
  const steps = job?.steps ?? [];
  return steps.find((s) => s.conclusion === "failure") ?? [...steps].reverse().find((s) => s.conclusion && !["success", "skipped"].includes(s.conclusion)) ?? null;
}

export const POLL = {
  runningMs: 10_000, // first look again while jobs run
  queuedMs: 20_000,
  capMs: 60_000, // the slowest it gets while nothing changes
  startMs: 10_000, // after a push, before any run shows up
  startForMs: 2 * 60_000,
  laterMs: 30_000,
  giveUpMs: 10 * 60_000, // no run 10 minutes after a push: this commit has no CI (unless the gate is on)
  settleMs: 60_000, // finished, and nothing new for this long: no late run is coming
  minAfterPushMs: 30_000, // and at least one read this long after the push
  settleCheckMs: 20_000, // how often it looks while it settles
  keepAliveMs: 5 * 60_000, // with the CI gate on, a settled commit is still looked at this often
  idleMs: 3 * 60_000, // while nobody looks and no agent works, at most this often
  lowRate: 50, // requests left before it waits for the rate limit's reset
};

/**
 * Whether a finished CI can be believed finished: runs register late (a
 * check app, a pull request's workflows, a workflow_run chain, a re-run),
 * so every run must have finished, nothing may have changed for a while,
 * and it must have been read a while after the push.
 */
export function settledNow({ complete, lastChangeAt, pushedAt, readAt }, p = POLL) {
  return Boolean(complete) && readAt - pushedAt >= p.minAfterPushMs && readAt - lastChangeAt >= p.settleMs;
}

/**
 * When to look again, in ms, or null to stop.
 *
 * Fast while something runs, slower each time nothing changed (up to a
 * minute). Once every run has finished, every 20 s until it has settled
 * (settledNow), then never again, or, with the CI gate on (`keep`), every
 * five minutes, since a late run can still turn it red. Right after a push
 * the runs may not exist yet, so it looks every 10 s for two minutes, then
 * every 30 s, and gives up after ten (with `keep`, it goes on every five
 * minutes: a repo whose CI runs only for pull requests). While nobody
 * looks and no agent works (`idle`), at most every three minutes. Close
 * to the rate limit, it waits for the limit's reset.
 */
export function nextPollMs({ state, complete, settled = complete, keep = false, idle = false, unchanged = 0, sincePushMs = 0, rate = null, now = Date.now() }, p = POLL) {
  let ms;
  if (complete && settled) {
    if (!keep) return null;
    ms = p.keepAliveMs;
  } else if (complete) {
    ms = p.settleCheckMs;
  } else if (state === "none") {
    if (sincePushMs >= p.giveUpMs) {
      if (!keep) return null;
      ms = p.keepAliveMs;
    } else ms = sincePushMs < p.startForMs ? p.startMs : p.laterMs;
  } else {
    const base = state === "queued" ? p.queuedMs : p.runningMs;
    ms = Math.min(p.capMs, Math.round(base * 1.5 ** Math.max(0, unchanged)));
  }
  if (idle) ms = Math.max(ms, p.idleMs);
  if (rate && Number.isFinite(rate.remaining) && rate.remaining < p.lowRate && Number.isFinite(rate.resetAt)) {
    ms = Math.max(ms, rate.resetAt - now + 1_000);
  }
  return ms;
}

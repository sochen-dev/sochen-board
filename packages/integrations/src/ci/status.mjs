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
export function summarize({ runs = [], checks = [] } = {}) {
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
  giveUpMs: 10 * 60_000, // no run 10 minutes after a push: this commit has no CI
  lowRate: 50, // requests left before it waits for the rate limit's reset
};

/**
 * When to look again, in ms, or null to stop.
 *
 * Fast while something runs, slower each time nothing changed (up to a
 * minute), and never after every run has finished. Right after a push the
 * runs may not exist yet, so it looks every 10 s for two minutes, then
 * every 30 s, and gives up after ten. Close to the rate limit, it waits
 * for the limit's reset.
 */
export function nextPollMs({ state, complete, unchanged = 0, sincePushMs = 0, rate = null, now = Date.now() }, p = POLL) {
  let ms;
  if (complete) return null;
  if (state === "none") {
    if (sincePushMs >= p.giveUpMs) return null;
    ms = sincePushMs < p.startForMs ? p.startMs : p.laterMs;
  } else {
    const base = state === "queued" ? p.queuedMs : p.runningMs;
    ms = Math.min(p.capMs, Math.round(base * 1.5 ** Math.max(0, unchanged)));
  }
  if (rate && Number.isFinite(rate.remaining) && rate.remaining < p.lowRate && Number.isFinite(rate.resetAt)) {
    ms = Math.max(ms, rate.resetAt - now + 1_000);
  }
  return ms;
}

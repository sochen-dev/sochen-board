/**
 * "Where you left off": the card the switcher shows for a task, built
 * only from the store's events and the task's live state.
 *
 *   You said    the last thing the person sent the agent before they left
 *   Since then  what the log shows happened after they last looked
 *   Now         the state it is in at this moment
 *
 * Nothing here is guessed: a line exists only for an event that exists.
 */

const PERSON = new Set(["started", "prompted"]);
const QUIET = new Set(["seen", "ui", "notified"]);
const MAX_LINES = 4;

const clip = (text, max = 160) => {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).replace(/\s+\S*$/, "")}…` : t;
};

const countsOf = (c) => (c && Number.isFinite(c.total) ? ` ${c.passed}/${c.total}` : "");

/** One event as one line of "since then", or null when it says nothing new. */
export function describe(event) {
  const p = event.payload ?? {};
  switch (event.kind) {
    case "turn":
      if (p.stopReason === "error") return { text: "A turn ended with an error", tone: "failed" };
      if (p.stopReason === "cancelled") return { text: "A turn was stopped", tone: "plain" };
      if (p.verdict === "green") return { text: `A turn finished: tests green${countsOf(p.counts)} · checked by Sochen Board`, tone: "pass" };
      if (p.verdict === "red") return { text: `A turn finished: tests red${countsOf(p.counts)} · checked by Sochen Board`, tone: "failed" };
      return { text: "A turn finished, with no test run to check it", tone: "plain" };
    case "queue-sent":
      return { text: "Your next step went out after green tests", tone: "plain" };
    case "held":
      return { text: `Next step held: ${clip(p.reason ?? "no reason given", 90)}`, tone: "failed" };
    case "permission":
      return { text: `Asked to: ${clip(p.title ?? "do something that needs your permission", 90)}`, tone: "needs" };
    case "answered":
      return { text: p.from === "notification" ? "You answered from a notification" : "You answered it", tone: "plain" };
    case "prompted":
      // A diff comment goes out as a prompt that names its line.
      if (p.comment) return { text: `You commented on ${p.comment.path ?? "the diff"}${p.comment.line ? `:${p.comment.line}` : ""}`, tone: "plain" };
      return { text: `You sent: "${clip(p.prompt, 90)}"`, tone: "plain" };
    case "merged":
      return { text: `Merged as one commit${p.sha ? `, ${p.sha}` : ""}`, tone: "pass" };
    case "discarded":
      return { text: "Its worktree was discarded", tone: "plain" };
    default:
      return null;
  }
}

/** The task's state now, from its live snapshot (with attention) or its stored row. */
export function nowLine(live, task = null) {
  if (live?.attention) {
    const a = live.attention;
    const reason = a.reason ? a.reason[0].toUpperCase() + a.reason.slice(1) : "";
    if (a.tier === 0) return { text: reason || "Needs you", tone: "needs" };
    if (a.tier === 1) return { text: `Ready for you: ${a.reason}`, tone: "needs" };
    if (a.tier === 2) return { text: `Working: ${a.reason}`, tone: "working" };
    return { text: reason || "Idle", tone: "plain" };
  }
  const status = task?.status;
  if (status === "merged") return { text: "Merged", tone: "pass" };
  if (status === "discarded") return { text: "Discarded", tone: "plain" };
  if (status === "closed") return { text: "Closed", tone: "plain" };
  return { text: "Not running now", tone: "plain" };
}

/**
 * @param {object} o
 * @param {{ ts: string, kind: string, payload: object }[]} o.events  the task's events, oldest first
 * @param {string | null} [o.visitedAt]  when the person was last in the task
 * @param {object | null} [o.live]       its live snapshot, ranked (with attention)
 * @param {object | null} [o.task]       its stored row, when it is not live
 */
export function leftOff({ events = [], visitedAt = null, live = null, task = null }) {
  const said = events.filter((e) => PERSON.has(e.kind) && (e.payload?.prompt || e.payload?.text));
  const before = visitedAt ? said.filter((e) => e.ts <= visitedAt) : said;
  const last = before.at(-1) ?? null;
  const youSaid = last ? { text: clip(last.payload.comment?.text ?? last.payload.prompt ?? last.payload.text), at: last.ts } : null;
  const cutoff = visitedAt ?? last?.ts ?? null;
  const after = events.filter((e) => (!cutoff || e.ts > cutoff) && !QUIET.has(e.kind) && e !== last);
  const lines = after.map(describe).filter(Boolean);
  const shown = lines.slice(-MAX_LINES);
  return {
    youSaid,
    since: shown,
    more: lines.length - shown.length,
    now: nowLine(live, task),
    visitedAt,
  };
}

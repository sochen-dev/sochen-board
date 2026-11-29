/**
 * The timeline home: one row per live task under its agent, with clips
 * drawn from the store's events (a turn from the prompt that started it
 * to the "turn" event that ended it, a wait from a permission ask to its
 * answer, a hold from "held" until the next prompt). Only events make
 * clips: no estimates, no progress bars, nothing after "now" except the
 * "Then…" steps the person queued.
 *
 * The view runs from a start time to a little past now, so "now" sits at
 * NOW_AT of the width and the rest holds the queued steps.
 */

export const NOW_AT = 0.88;
const HOUR = 3_600_000;
const STEPS = [5, 10, 15, 30, 60, 120, 180].map((m) => m * 60_000);

const OPENS = new Set(["started", "prompted", "queue-sent"]);
const t = (iso) => Date.parse(iso);

const TEAM_LIVE = new Set(["starting", "working", "checking", "waiting", "idle", "done"]);

/** A teammate's task as a row: a clip from when its status began, only while it works. */
function teammateRow(mate, x, { now, start, overlaps }) {
  const key = `${mate.key}:${x.id}`;
  const working = ["starting", "working", "checking"].includes(x.status);
  const from = x.since ? Math.max(t(x.since), start) : null;
  const red = x.gate?.verdict === "red";
  return {
    taskId: key,
    name: x.title,
    agent: `team:${mate.key}`,
    agentLabel: x.agent,
    owner: mate.name,
    teammate: true,
    project: x.repo,
    external: false,
    status: x.status,
    mark: red ? "failed" : working ? "working" : "idle",
    reason: x.status === "waiting" ? `waiting on ${mate.name}` : red ? "tests red" : x.status,
    tier: 3,
    queued: 0,
    clips: working && from !== null && from <= now ? [{ kind: "turn", from, to: null, label: null }] : [],
    overlaps: overlaps.get(key) ?? [],
    branch: x.branch,
    gate: x.gate,
    paths: x.paths,
  };
}

/** Local midnight before `now`. */
export function startOfDay(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Clips for one task from its events, oldest first. Times are ms. */
export function clipsOf(events, { now, live = null } = {}) {
  const clips = [];
  let open = null; // the turn in flight
  let wait = null; // a permission ask in flight
  let held = null;
  let turns = 0;
  const close = (at) => {
    if (open) clips.push({ ...open, to: at });
    open = null;
  };
  for (const e of events) {
    const at = t(e.ts);
    const p = e.payload ?? {};
    if (OPENS.has(e.kind)) {
      if (held) clips.push({ ...held, to: at });
      held = null;
      close(at);
      turns++;
      open = { kind: "turn", from: at, turn: turns, label: null };
    } else if (e.kind === "permission") {
      close(at);
      wait = { kind: "wait", from: at, label: p.title ?? "asked you" };
    } else if (e.kind === "answered") {
      if (wait) clips.push({ ...wait, to: at });
      wait = null;
      if (!open) open = { kind: "turn", from: at, turn: turns, label: null };
    } else if (e.kind === "turn") {
      if (wait) clips.push({ ...wait, to: at });
      wait = null;
      if (open) {
        const counts = p.counts && Number.isFinite(p.counts.total) ? `${p.counts.passed}/${p.counts.total}` : null;
        open.verdict = p.stopReason === "error" ? "error" : (p.verdict ?? null);
        open.label = counts ?? (open.verdict === "red" ? "red" : null);
        close(at);
      }
    } else if (e.kind === "held") {
      held = { kind: "held", from: at, label: "next step held" };
    } else if (["merged", "discarded", "closed"].includes(e.kind)) {
      close(at);
      if (wait) clips.push({ ...wait, to: at });
      if (held) clips.push({ ...held, to: at });
      wait = held = null;
    }
  }
  // Still going: drawn up to now, but only if the task is really still at it.
  const busy = live && ["working", "checking", "blocked", "starting"].includes(live.status);
  if (open) clips.push({ ...open, to: busy ? null : now });
  if (wait) clips.push({ ...wait, to: live?.status === "blocked" ? null : now });
  if (held) clips.push({ ...held, to: live?.held ? null : now });
  return clips.sort((a, b) => a.from - b.from);
}

/** Where the view starts for a zoom: the last hour, today, or since the person left. */
export function windowFor({ zoom, now, sinceLeft = null, earliest = null }) {
  let start;
  if (zoom === "since" && sinceLeft) start = Math.min(t(sinceLeft), now - 15 * 60_000) - 5 * 60_000;
  else if (zoom === "today") start = Math.max(startOfDay(now), Math.min(earliest ?? now, now - HOUR) - 10 * 60_000);
  else start = now - HOUR;
  const end = now + ((now - start) * (1 - NOW_AT)) / NOW_AT;
  const span = now - start;
  const step = STEPS.find((s) => span / s <= 7) ?? STEPS.at(-1);
  const ticks = [];
  for (let at = Math.ceil(start / step) * step; at <= now; at += step) ticks.push(at);
  return { start, end, now, ticks };
}

const MARK = (s) => {
  if (s.status === "error" || s.verified?.verdict === "red" || s.held || s.evidence?.testsFailed > 0) return s.attention.tier <= 1 ? "failed" : "working";
  if (s.attention.tier <= 1) return "needs";
  if (s.attention.tier === 2) return "working";
  return "idle";
};

/** A short label for the clip in flight: the plan's step when the agent sent one. */
function liveLabel(s, now) {
  const plan = Array.isArray(s.plan) ? s.plan : null;
  if (plan?.length) {
    const done = plan.filter((p) => p.status === "completed").length;
    return `step ${Math.min(done + 1, plan.length)} of ${plan.length}`;
  }
  if (s.turnStartedAt && ["working", "checking", "blocked"].includes(s.status)) {
    const minutes = Math.max(0, Math.round((now - t(s.turnStartedAt)) / 60_000));
    return `turn ${Math.max(1, s.turns)} · ${minutes}m`;
  }
  return null;
}

/**
 * @param {object} o
 * @param {object[]} o.sessions        ranked live snapshots
 * @param {Map<string, object[]>} o.events  store events per task id
 * @param {object[]} [o.done]          finished turns today: { taskId, name, at }
 * @param {string} [o.zoom]            "1h" | "today" | "since"
 * @param {string | null} [o.sinceLeft] when the person last put the app away
 * @param {{ key: string, name: string, tasks: object[] }[]} [o.teammates]  what each teammate shares (team-share.mjs)
 * @param {Map<string, object[]>} [o.overlaps]  the conflict radar, by row key (conflicts.mjs)
 */
export function buildTimeline({ sessions, events, done = [], zoom = "today", now = Date.now(), sinceLeft = null, teammates = [], overlaps = new Map() }) {
  const rows = sessions.map((s) => {
    const clips = clipsOf(events.get(s.id) ?? [], { now, live: s });
    // A live task the store has no events for (one from a terminal, say):
    // its current turn is still worth a clip.
    if (!clips.length && s.turnStartedAt && ["working", "checking", "blocked"].includes(s.status)) {
      clips.push({ kind: "turn", from: t(s.turnStartedAt), to: null, turn: s.turns, label: null });
    }
    const last = clips.at(-1);
    if (last && last.to === null && last.kind === "turn") last.label = liveLabel(s, now);
    return {
      taskId: s.id,
      name: s.name,
      agent: s.agent,
      agentLabel: s.agentLabel,
      owner: "you", // teammates come later; every row says whose it is
      project: s.repo ?? s.worktree?.repo ?? s.cwd,
      external: Boolean(s.external),
      status: s.status,
      mark: MARK(s),
      reason: s.attention.reason,
      tier: s.attention.tier,
      queued: s.queue?.length ?? 0,
      clips,
      overlaps: overlaps.get(s.id) ?? [],
    };
  });
  // "Today" reaches back to the first thing that happened today, finished work included.
  const earliest = Math.min(...rows.flatMap((r) => r.clips.map((c) => c.from)), ...done.map((d) => t(d.at)), now);
  const view = windowFor({ zoom, now, sinceLeft, earliest });
  for (const row of rows) row.clips = row.clips.filter((c) => (c.to ?? now) >= view.start);

  const groups = [];
  for (const row of rows) {
    let g = groups.find((x) => x.agent === row.agent);
    if (!g) groups.push((g = { agent: row.agent, label: row.agentLabel, rows: [] }));
    g.rows.push(row);
  }
  // A teammate's live tasks: one group per teammate, drawn only from what they share.
  for (const mate of teammates) {
    const live = mate.tasks.filter((x) => TEAM_LIVE.has(x.status));
    if (!live.length) continue;
    groups.push({ agent: `team:${mate.key}`, label: mate.name, teammate: true, rows: live.map((x) => teammateRow(mate, x, { now, start: view.start, overlaps })) });
  }
  for (const g of groups) {
    g.working = g.rows.filter((r) => r.mark === "working").length;
    g.needs = g.rows.filter((r) => r.mark === "needs" || r.mark === "failed").length;
  }
  return {
    ...view,
    zoom,
    sinceLeft: sinceLeft && t(sinceLeft) > view.start ? t(sinceLeft) : null,
    groups,
    done: done.map((d) => ({ ...d, at: t(d.at) })).filter((d) => d.at >= view.start && d.at <= now),
  };
}

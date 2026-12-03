/**
 * Plans and limits, as the page shows them: per agent, what the agent
 * itself reported about its plan (the engine's PlanLimits), what this app
 * measured on this computer (the journal's turns), the last limit it hit,
 * and the person's soft caps. Every value says where it came from; where
 * an agent reports nothing, the page says so instead of a number.
 *
 * Pure functions: index.mjs feeds them the limits, the journal and the
 * catalog. Nothing here reads a login or asks anyone for anything.
 */
import { LIMIT_NAMES, SOURCES, WINDOW_LABELS } from "@sochen/engine/plan-limits.mjs";

const DAY = 86_400_000;

/** What each kind of agent reports about its plan, in the page's words. */
export function reportsOf(driver) {
  if (driver === "claude") {
    return {
      windows: true,
      text: "Claude Code reports its plan's windows (the 5-hour and weekly limits: how much is used, when each resets) in its own stream-json output after a request, when it is signed in with a subscription. With an API key it reports none.",
    };
  }
  if (driver === "codex-exec") {
    return {
      windows: false,
      text: "Codex reports the tokens of each turn in codex exec --json, not its plan's windows. When it reaches its usage limit, its error says when to try again, and that is read.",
    };
  }
  return {
    windows: false,
    text: "ACP agents may report their context and cost (ACP's usage_update), but ACP has nothing standard about plan limits. A usage limit is read from the agent's error, when its words say so.",
  };
}

/** The person's soft caps, kept only where they make sense: agent → window → a whole percent, 1 to 100. */
export function cleanCaps(caps) {
  const out = {};
  if (!caps || typeof caps !== "object") return out;
  for (const [agent, windows] of Object.entries(caps)) {
    if (typeof agent !== "string" || !agent || agent.length > 200 || !windows || typeof windows !== "object") continue;
    for (const [window, pct] of Object.entries(windows)) {
      if (!/^[a-z_]{1,40}$/.test(window)) continue;
      const n = Number(pct);
      if (!Number.isInteger(n) || n < 1 || n > 100) continue;
      (out[agent] ??= {})[window] = n;
    }
  }
  return out;
}

/** One cap set or cleared (`pct` null), as the caps to save. */
export function withCap(caps, agent, window, pct) {
  const next = cleanCaps(caps);
  if (pct === null || pct === undefined || pct === "") {
    if (next[agent]) delete next[agent][window];
    if (next[agent] && !Object.keys(next[agent]).length) delete next[agent];
    return next;
  }
  return cleanCaps({ ...next, [agent]: { ...(next[agent] ?? {}), [window]: pct } });
}

const empty = () => ({ turns: 0, agentMs: 0, input: 0, output: 0, tokenTurns: 0 });

/**
 * Turns, agent time and the tokens agents reported, per agent, today and
 * over the last 7 days, from the journal: tasks' turns and workflow
 * steps' alike. `labels` maps an agent's label to its id, for turns
 * journaled before turns carried the id.
 */
export function measuredUse(events, { now = Date.now(), labels = {} } = {}) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const today = start.getTime();
  const week = today - 6 * DAY;
  const out = {};
  for (const e of events) {
    if (e.type !== "turn" && e.type !== "step-turn") continue;
    const at = Date.parse(e.at);
    if (!(at >= week)) continue;
    const agent = e.agentId ?? labels[e.agent] ?? null;
    if (!agent) continue;
    const row = (out[agent] ??= { today: empty(), week: empty() });
    for (const span of at >= today ? [row.today, row.week] : [row.week]) {
      span.turns++;
      span.agentMs += Number(e.ms) || 0;
      if (e.tokens && typeof e.tokens === "object") {
        span.input += Number(e.tokens.input) || 0;
        span.output += Number(e.tokens.output) || 0;
        span.tokenTurns++;
      }
    }
  }
  return out;
}

const sourceLabel = (source) => SOURCES[source] ?? "reported by the agent";

/**
 * Every agent worth a row: the ones set up on this computer, and any other
 * with something known. `catalog` is the app's agent list; `limits` is
 * PlanLimits.view(); `events` the journal's.
 */
export function limitsView({ catalog = [], limits = {}, events = [], caps = {}, now = Date.now() } = {}) {
  const labels = Object.fromEntries(catalog.map((a) => [a.label, a.id]));
  const used = measuredUse(events, { now, labels });
  const clean = cleanCaps(caps);
  const ids = [
    ...catalog.filter((a) => a.available && !a.assistant).map((a) => a.id),
    ...Object.keys(limits),
    ...Object.keys(used),
  ];
  const rows = [];
  for (const id of new Set(ids)) {
    const info = catalog.find((a) => a.id === id);
    const known = limits[id] ?? {};
    const reports = reportsOf(info?.driver ?? "acp");
    const windows = known.windows
      ? known.windows.windows.map((w) => ({ ...w, label: w.label ?? WINDOW_LABELS[w.id] ?? w.id, cap: clean[id]?.[w.id] ?? null }))
      : null;
    rows.push({
      id,
      label: info?.label ?? id,
      driver: info?.driver ?? "acp",
      reports,
      plan: known.windows
        ? { at: known.windows.at, source: known.windows.source, sourceLabel: sourceLabel(known.windows.source), status: known.windows.status, overage: known.windows.overage === true, windows }
        : null,
      hit: known.hit ? { ...known.hit, sourceLabel: sourceLabel(known.hit.source), limitName: known.hit.window ? LIMIT_NAMES[known.hit.window] ?? null : null } : null,
      paused: known.paused ?? null,
      context: known.context ? { ...known.context, sourceLabel: sourceLabel(known.context.source) } : null,
      measured: { ...(used[id] ?? { today: empty(), week: empty() }), sourceLabel: SOURCES.app },
      caps: clean[id] ?? {},
    });
  }
  return { agents: rows, at: new Date(now).toISOString() };
}

/**
 * The sidebar's compact meter: per agent that reports its windows, the
 * fullest current one; and any agent paused. Nothing for an agent that
 * reports nothing and is not paused.
 */
export function meterOf(view, now = Date.now()) {
  const out = [];
  for (const a of view?.agents ?? []) {
    const current = (a.plan?.windows ?? []).filter((w) => w.usedPct !== null && (!w.resetsAt || Date.parse(w.resetsAt) > now));
    const top = current.sort((x, y) => y.usedPct - x.usedPct)[0] ?? null;
    if (!top && !a.paused) continue;
    out.push({
      id: a.id,
      label: a.label,
      window: top ? { id: top.id, label: top.label, usedPct: top.usedPct, resetsAt: top.resetsAt } : null,
      paused: a.paused ? { kind: a.paused.kind, until: a.paused.until ?? null } : null,
    });
  }
  return out;
}

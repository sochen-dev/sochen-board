/**
 * Plan usage and limits, from what each agent itself reports.
 *
 * Nothing here asks anyone for anything: it reads the frames the drivers
 * already receive from the person's own CLIs, and keeps the latest of
 * each in memory (and, through the desktop's journal, in the store).
 * No login, token or credential file is read, and no vendor is called.
 *
 * What each agent reports (checked 3 Dec 2026, see docs/guide/limits.md):
 *
 *   Claude Code  stream-json `rate_limit_event`: `rate_limit_info.status`
 *                ("allowed", "allowed_warning", "rejected"), `resetsAt`
 *                (unix seconds), `utilization` (a fraction), and on 2.1
 *                builds `rateLimitType` and `unifiedWindows` (five_hour,
 *                seven_day…, each { utilization, resetsAt, status }). Only
 *                on a subscription login: API-key sessions send none.
 *                A refused request is an assistant message with
 *                `error: "rate_limit"` and the text "You've hit your
 *                session limit · resets 3:45pm" (2.1 builds also send
 *                `api_error: "usage_limit_reached"` with the same
 *                `rate_limit_info`). A result's `usage` is the turn's tokens.
 *   Codex        `codex exec --json` reports tokens on `turn.completed`
 *                (the thread's total) and no plan windows. A refused turn
 *                fails with "You've hit your usage limit. … Try again at
 *                3:45 PM." in its error message.
 *   ACP          `usage_update` session updates: context `used` / `size`
 *                and an optional cumulative `cost`. Nothing standard about
 *                plan limits: a limit is read from an error's text only.
 *
 * Text is parsed conservatively: only an agent's own error (never its
 * reply or a tool's output), only phrases that say a usage limit was hit,
 * and a reset time only when the text states one plainly.
 */
import { EventEmitter } from "node:events";
import { agentEntry } from "./agents/registry.mjs";

/** Where a value came from, in words the page shows next to it. */
export const SOURCES = {
  "claude-stream": "reported by Claude Code (its stream-json rate_limit_event)",
  "claude-error": "from Claude Code's error message",
  "codex-error": "from Codex's error message",
  "codex-json": "reported by Codex (codex exec --json)",
  "acp-usage": "reported by the agent (ACP usage_update)",
  "agent-error": "from the agent's error message",
  app: "measured by Sochen Board on this computer",
};

/** Claude Code's window names, as the page says them. */
export const WINDOW_LABELS = {
  five_hour: "5-hour window",
  seven_day: "Weekly",
  seven_day_opus: "Weekly, Opus",
  seven_day_sonnet: "Weekly, Sonnet",
  seven_day_overage_included: "Weekly, with usage credits",
  overage: "Usage credits",
};

const DAY = 86_400_000;
/** A reset further away than this is not believed. */
const MAX_RESET_MS = 31 * DAY;
const STATUSES = new Set(["allowed", "allowed_warning", "rejected"]);

const clip = (text, max = 240) => {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
};

/** Unix seconds to an ISO time; null for anything that is not a plausible one. */
function isoFromUnix(seconds, now) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return null;
  const ms = seconds * 1000;
  if (ms < now - 366 * DAY || ms > now + MAX_RESET_MS) return null;
  return new Date(Math.round(ms)).toISOString();
}

const pct = (fraction) => (typeof fraction === "number" && Number.isFinite(fraction) && fraction >= 0 && fraction <= 10 ? Math.round(fraction * 1000) / 10 : null);
const status = (s) => (STATUSES.has(s) ? s : null);

/** The windows in a Claude Code `rate_limit_info`, as `{ id, label, usedPct, resetsAt, status }`. */
export function claudeWindows(info, now = Date.now()) {
  if (!info || typeof info !== "object") return [];
  const out = [];
  const windows = info.unifiedWindows && typeof info.unifiedWindows === "object" ? info.unifiedWindows : null;
  if (windows) {
    for (const [id, w] of Object.entries(windows)) {
      if (!w || typeof w !== "object" || !/^[a-z_]{1,40}$/.test(id)) continue;
      const usedPct = pct(w.utilization);
      const resetsAt = isoFromUnix(w.resetsAt, now);
      if (usedPct === null && !resetsAt) continue;
      out.push({ id, label: WINDOW_LABELS[id] ?? id.replace(/_/g, " "), usedPct, resetsAt, status: status(w.status) });
    }
  }
  // An older build: only the window that limits now, named or not.
  if (!out.length) {
    const usedPct = pct(info.utilization);
    const resetsAt = isoFromUnix(info.resetsAt, now);
    const id = typeof info.rateLimitType === "string" && /^[a-z_]{1,40}$/.test(info.rateLimitType) ? info.rateLimitType : "current";
    if (usedPct !== null || resetsAt) {
      out.push({ id, label: WINDOW_LABELS[id] ?? (id === "current" ? "The window that limits now" : id.replace(/_/g, " ")), usedPct, resetsAt, status: status(info.status) });
    }
  }
  return out;
}

// ── Reading a limit from text ─────────────────────────────────────────

/**
 * Where an agent's own error message starts: an optional "Error:" or
 * "API Error 429:" before its words. Every phrase below must come right
 * after it, so text an error merely quotes (a file, a tool's output)
 * further on never counts.
 */
const LEAD = String.raw`^\s*(?:(?:api\s+)?error(?:\s*\(?\d{3}\)?)?\s*[:·-]\s*)?`;
const lead = (body) => new RegExp(LEAD + body, "i");

/** Phrases that say a plan's usage limit was hit, and what they say about which one. */
const HIT = [
  // Claude Code: "You've hit your session limit", "… weekly limit", "… Opus limit",
  // "… monthly spend limit"; Codex: "You've hit your usage limit", "… usage limit for <model>".
  lead(String.raw`you(?:'|’)?ve hit your ((?:[\w'’-]+ ){0,3})limit\b`),
  // Codex's spend caps: "You hit your spend cap set in your workspace."
  lead(String.raw`you hit your ((?:[\w'’-]+ ){0,3})(?:limit|cap)\b`),
  lead(String.raw`(usage|plan) limit (?:reached|exceeded|hit)\b`),
  lead(String.raw`(?:you have |you've )?(?:reached|exceeded) (?:your|the) ((?:[\w'’-]+ ){0,2}(?:usage|plan|weekly|daily|monthly) )limit\b`),
  // Codex: "Your workspace is out of credits."
  lead(String.raw`your (?:workspace|account|organi[sz]ation)(?:'s)? (?:is )?out of (credits)\b`),
  lead(String.raw`you exceeded your current (quota)\b`),
];

/**
 * A short-lived throttle rather than a plan's limit: a 429, "rate
 * limited", a quota per minute or per second. Retried after a short
 * wait, never a pause until the person resumes.
 */
const THROTTLE = lead(String.raw`(?:429\b|too many requests|rate[- ]?limit|request rate|server is temporarily limiting|quota exceeded|resource exhausted|overloaded)`);
const PER_SHORT = /\b(?:per|a|each) (?:minute|second)\b|\brequests? per\b|\b[RT]PM\b/i;

/** Words that make an apparent match about something else: the context window, a file size. */
const NOT_A_PLAN = /\b(context|token|prompt|output|file|size|tool|turn|character|request too large)\b/i;

const WINDOW_WORDS = [
  [/\bsession\b|\b5-?hour\b/i, "five_hour"],
  [/\bopus\b/i, "seven_day_opus"],
  [/\bsonnet\b/i, "seven_day_sonnet"],
  [/\bweekly\b|\bweek\b/i, "seven_day"],
  [/\bspend\b|\bcredits?\b|\bbudget\b/i, "spend"],
];

/** A unit of time in "try again in …", longest spelling first. */
const UNIT = "(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)";
const unitMs = (unit) => {
  const u = unit.toLowerCase();
  if (u.startsWith("d")) return DAY;
  if (u.startsWith("h")) return 3_600_000;
  if (u.startsWith("m")) return 60_000;
  return 1_000;
};

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const to24 = (h, m, ampm) => {
  let hour = Number(h);
  const minute = Number(m ?? 0);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute > 59) return null;
  if (ampm) {
    if (hour < 1 || hour > 12) return null;
    const pm = /p/i.test(ampm);
    hour = (hour % 12) + (pm ? 12 : 0);
  } else if (hour > 23) {
    return null;
  }
  return { hour, minute };
};

/** The next local time at `hour:minute` (on `weekday`, when named) after `now`. */
function nextLocal(now, { hour, minute }, weekday = null) {
  const d = new Date(now);
  d.setSeconds(0, 0);
  d.setHours(hour, minute);
  if (weekday !== null) {
    const ahead = (weekday - d.getDay() + 7) % 7;
    d.setDate(d.getDate() + ahead);
    if (d.getTime() <= now - 60_000) d.setDate(d.getDate() + 7);
  } else if (d.getTime() <= now - 60_000) {
    d.setDate(d.getDate() + 1);
  }
  return d.getTime();
}

/**
 * When a limit resets, from the words of the message that says it was hit,
 * in milliseconds; null when the text does not say plainly. Local times are
 * this computer's: the agent ran on it and wrote them in its time zone.
 */
export function parseReset(text, now = Date.now()) {
  const t = String(text ?? "");
  let at = null;

  // An ISO time, with its zone.
  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(t);
  if (iso) at = Date.parse(iso[1]);

  // Codex: "Try again at Dec 4th, 2026 3:45 PM." or "Try again at 3:45 PM."
  if (at === null) {
    const m = /\btry again at\s+(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}),?\s+)?(\d{1,2}):(\d{2})\s*([AaPp]\.?[Mm]\.?)?/i.exec(t);
    if (m) {
      const time = to24(m[4], m[5], m[6]);
      if (time && m[1]) {
        const month = MONTHS.indexOf(m[1].toLowerCase());
        if (month >= 0) at = new Date(Number(m[3]), month, Number(m[2]), time.hour, time.minute).getTime();
      } else if (time) {
        at = nextLocal(now, time);
      }
    }
  }

  // Claude Code: "resets 3:45pm", "resets 3pm", "resets Mon 12:00am", "resets Dec 5, 3pm" (a zone after it is ignored).
  if (at === null) {
    const m = /\bresets?\s+(?:at\s+|on\s+)?(?:([A-Za-z]{3})[a-z]*\.?\s+(?:(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?)?(\d{1,2})(?::(\d{2}))?\s*([AaPp]\.?[Mm]\.?)?(?![\d:])/i.exec(t);
    if (m && (m[4] !== undefined || m[5])) {
      const time = to24(m[3], m[4], m[5]);
      const word = m[1]?.toLowerCase() ?? null;
      if (time && word && m[2]) {
        const month = MONTHS.indexOf(word);
        if (month >= 0) {
          const d = new Date(now);
          let when = new Date(d.getFullYear(), month, Number(m[2]), time.hour, time.minute).getTime();
          if (when < now - DAY) when = new Date(d.getFullYear() + 1, month, Number(m[2]), time.hour, time.minute).getTime();
          at = when;
        }
      } else if (time && word && WEEKDAYS.includes(word)) {
        at = nextLocal(now, time, WEEKDAYS.indexOf(word));
      } else if (time && !word) {
        at = nextLocal(now, time);
      }
    }
  }

  // "try again in 2 hours", "resets in 3h 20m", "retry in 1 day 3 hours", "try again after 30 seconds":
  // only after words that say when it can go again, so "after 3 turns in 5 seconds" is no reset.
  if (at === null) {
    const m = new RegExp(String.raw`\b(?:try again|retry|resets?|available again)\s+(?:(?:later|once more),?\s+)?(?:in|after)\s+((?:\d{1,4}\s*${UNIT}\b[\s,]*(?:and\s+)?)+)`, "i").exec(t);
    if (m) {
      let ms = 0;
      for (const [, n, unit] of m[1].matchAll(new RegExp(String.raw`(\d{1,4})\s*${UNIT}\b`, "gi"))) ms += Number(n) * unitMs(unit);
      if (ms > 0) at = now + ms;
    }
  }

  if (at === null || !Number.isFinite(at)) return null;
  if (at > now + MAX_RESET_MS || at < now - DAY) return null;
  return at;
}

/**
 * A limit hit, from the text of an agent's own error: `{ window, resetsAt,
 * text }`, or null when the text does not plainly say a usage limit was
 * hit. "Rate limited, retrying" and "context limit reached" are not hits.
 */
export function limitFromText(text, now = Date.now()) {
  const said = errorKind(text, now);
  return said?.kind === "limit" ? said.hit : null;
}

/**
 * What an agent's own error message says, read from its start only:
 * `{ kind: "limit", hit }` for a plan's usage limit (as limitFromText),
 * `{ kind: "throttle", text }` for a short-lived rate limit (a 429, a
 * quota per minute), or null for anything else.
 */
export function errorKind(text, now = Date.now()) {
  const t = String(text ?? "");
  if (!t.trim() || t.length > 4_000) return null;
  let found = null;
  for (const re of HIT) {
    const m = re.exec(t);
    if (m) {
      found = m;
      break;
    }
  }
  // A "limit" counted per minute or per second is a throttle, whatever it is called.
  if (found && PER_SHORT.test(t)) return { kind: "throttle", text: clip(t) };
  if (!found) return THROTTLE.test(t) ? { kind: "throttle", text: clip(t) } : null;
  const said = (found[1] ?? "").trim();
  if (NOT_A_PLAN.test(said)) return null;
  const window = WINDOW_WORDS.find(([re]) => re.test(said))?.[1] ?? null;
  const at = parseReset(t, now);
  return { kind: "limit", hit: { window, resetsAt: at === null ? null : new Date(at).toISOString(), text: clip(t) } };
}

/** An agent's error as observations: a limit hit, a throttle, or nothing. */
function fromError(text, source, now) {
  const said = errorKind(text, now);
  if (said?.kind === "limit") return [{ type: "limit", source, ...said.hit }];
  if (said?.kind === "throttle") return [{ type: "throttle", source, text: said.text }];
  return [];
}

// ── Frames ────────────────────────────────────────────────────────────

const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (typeof b === "string" ? b : b?.type === "text" ? (b.text ?? "") : "")).filter(Boolean).join("\n");
};

function claudeFrame(msg, now) {
  if (msg.type === "rate_limit_event") {
    const info = msg.rate_limit_info;
    if (!info || typeof info !== "object") return [];
    const out = [];
    const windows = claudeWindows(info, now);
    const top = status(info.status);
    // Past a limit with usage credits paying: Claude Code goes on working, and says nothing
    // is refused (its own status line reads it this way: isUsingOverage first).
    const overage = info.isUsingOverage === true || info.overageInUse === true;
    if (windows.length || top) out.push({ type: "windows", source: "claude-stream", status: top, limiting: limitType(info.rateLimitType), overage, windows });
    // The top-level status says whether requests are refused; a rejected window alone does not.
    if (top === "rejected" && !overage) {
      out.push({ type: "limit", source: "claude-stream", window: limitType(info.rateLimitType), resetsAt: isoFromUnix(info.resetsAt, now), text: null });
    }
    return out;
  }
  // Only Claude Code's own refusal: an assistant message it marks as a rate-limit error.
  // Never a result's text, which can carry whatever the turn last said.
  if (msg.type === "assistant" && (msg.error === "rate_limit" || msg.api_error === "usage_limit_reached")) {
    const text = textOf(msg.message?.content);
    if (msg.api_error === "usage_limit_reached") {
      const info = msg.api_error_params?.rate_limit_info ?? {};
      const worded = limitFromText(text, now);
      // "Compare resetsAt with the clock before calling the limit current."
      const fromInfo = isoFromUnix(info.resetsAt, now);
      const resetsAt = fromInfo && Date.parse(fromInfo) > now ? fromInfo : (worded?.resetsAt ?? null);
      return [{ type: "limit", source: "claude-error", window: limitType(info.rateLimitType) ?? worded?.window ?? null, resetsAt, text: clip(text) || null }];
    }
    // A rate-limit error that is not a plan's usage limit is a throttle (Claude Code has retried it already).
    const said = fromError(text, "claude-error", now);
    return said.length ? said : [{ type: "throttle", source: "claude-error", text: clip(text) || null }];
  }
  if (msg.type === "result") {
    const u = msg.usage;
    if (!u || typeof u !== "object") return [];
    // Input counts cache reads and writes too, as Claude Code reports them.
    return [{ type: "tokens", source: "claude-stream", input: num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens), output: num(u.output_tokens) }];
  }
  return [];
}

/** A limit type as Claude Code names one, or null: a short word of lowercase letters and underscores. */
const limitType = (v) => (typeof v === "string" && /^[a-z_]{1,40}$/.test(v) ? v : null);

function codexFrame(msg, now) {
  if (msg.type === "turn.completed" && msg.usage && typeof msg.usage === "object") {
    // The thread's total so far: the session turns it into the turn's own.
    return [{ type: "tokens", source: "codex-json", total: true, input: num(msg.usage.input_tokens), output: num(msg.usage.output_tokens) }];
  }
  if (msg.type === "error" || msg.type === "turn.failed") {
    const text = msg.error?.message ?? msg.message ?? "";
    // Codex nests the API's error JSON in its message at times.
    let inner = text;
    try {
      inner = JSON.parse(text)?.error?.message ?? text;
    } catch {
      // plain text
    }
    return fromError(inner, "codex-error", now);
  }
  return [];
}

const count = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e10 ? Math.round(v) : null);

function acpFrame(msg) {
  const update = msg?.method === "session/update" ? msg.params?.update : null;
  if (update?.sessionUpdate !== "usage_update") return [];
  const used = count(update.used);
  const size = count(update.size) || null;
  const c = update.cost;
  const cost = c && typeof c.amount === "number" && Number.isFinite(c.amount) && c.amount >= 0 && c.amount <= 1e7 && typeof c.currency === "string" && /^[A-Za-z]{1,16}$/.test(c.currency)
    ? { amount: c.amount, currency: c.currency }
    : null;
  if (used === null && size === null && !cost) return [];
  return [{ type: "context", source: "acp-usage", used, size, cost }];
}

/**
 * What one frame from an agent says about its plan, its limits or its
 * usage, as a list of observations (usually empty). `driverKind` is the
 * session's driver: "claude", "codex-exec" or "acp". Only frames from the
 * agent count ("a2c"); never one the app sent.
 */
export function readLimitFrame(driverKind, dir, msg, now = Date.now()) {
  if (dir !== "a2c" || !msg || typeof msg !== "object") return [];
  try {
    if (driverKind === "claude") return claudeFrame(msg, now);
    if (driverKind === "codex-exec") return codexFrame(msg, now);
    return acpFrame(msg);
  } catch {
    return [];
  }
}

// ── Fallbacks between agents ──────────────────────────────────────────

/** An agent's maker, for "never another account of the same vendor". */
export function vendorOf(agent) {
  const entry = agentEntry(agent);
  if (!entry) return `command:${agent}`;
  return String(entry.vendor ?? entry.id).replace(/\(.*\)/, "").trim().toLowerCase();
}

/** Billed to the person's own API keys, whichever provider they set up: the app cannot tell which vendor it uses. */
const anyProvider = (agent) => {
  const entry = agentEntry(agent);
  return !entry || (entry.policy?.plan === null && /own api keys/i.test(String(entry.policy?.billing ?? "")));
};

/**
 * Why `fallback` may not take a station's work when `primaries` (the
 * agents its workflow runs) are at their limit, or null when it may.
 * Only another maker's agent that may run on its own: never the same
 * agent, never another account or sign-in of the same maker, and never a
 * tool on your own keys, whose provider the app cannot see.
 */
export function fallbackRefusal(primaries, fallback, { policyOf, label = (a) => a } = {}) {
  const list = [...new Set(primaries.filter(Boolean))];
  if (!agentEntry(fallback)) return `"${fallback}" is not an agent Sochen Board knows`;
  if (list.includes(fallback)) return `${label(fallback)} is the station's own agent; a fallback must be a different one`;
  const vendor = vendorOf(fallback);
  const same = list.find((a) => vendorOf(a) === vendor);
  if (same) return `${label(fallback)} is made by the same vendor as ${label(same)}: a fallback is never another account or sign-in of the same vendor, so it would only move the work onto that vendor's other limits`;
  if (anyProvider(fallback)) return `${label(fallback)} runs on whichever provider you set it up with, so Sochen Board cannot tell it is not the same vendor's account; pick an agent with its own plan`;
  const policy = policyOf?.(fallback);
  if (policy && policy.use !== "any") return `${label(fallback)} runs only when you drive it, so it cannot take a factory's work on its own`;
  return null;
}

// ── State ─────────────────────────────────────────────────────────────

/** A limit's name in a sentence: "its 5-hour limit". */
export const LIMIT_NAMES = {
  five_hour: "5-hour limit",
  seven_day: "weekly limit",
  seven_day_opus: "weekly Opus limit",
  seven_day_sonnet: "weekly Sonnet limit",
  seven_day_overage_included: "weekly limit with usage credits",
  overage: "usage-credit limit",
  spend: "spend limit",
};

/** A reset time in a sentence, in this computer's time: "15:45", "Mon 09:00" or "4 Dec 09:00". */
export function whenText(iso, now = Date.now()) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "an unknown time";
  const d = new Date(at);
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === new Date(now).toDateString()) return time;
  if (at > now && at - now < 6 * DAY) return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()]} ${time}`;
  return `${d.getDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()]} ${time}`;
}

const limitName = (window) => (window ? LIMIT_NAMES[window] ?? `${window.replace(/_/g, " ")} limit` : "usage limit");

const pausedText = (label, window, until, now) =>
  until ? `${label} reached its ${limitName(window)}; it resets at ${whenText(until, now)}` : `${label} reached its ${limitName(window)} and did not say when it resets`;

/**
 * The latest plan report, limit hit and context report per agent, and
 * whether automation should wait for that agent now.
 *
 * Events: "record" (an entry worth keeping in the journal), "hit" (agent,
 * hit), "reset" (agent, the pause that ended), "change".
 */
export class PlanLimits extends EventEmitter {
  /**
   * @param {object} [o]
   * @param {() => number} [o.now]
   * @param {() => Record<string, Record<string, number>>} [o.caps] the
   *   person's soft caps: agent → window → percent
   * @param {(agent: string) => string} [o.label]
   */
  constructor({ now = () => Date.now(), caps = () => ({}), label = (a) => agentEntry(a)?.label ?? a, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    super();
    this.now = now;
    this.caps = caps;
    this.label = label;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.state = new Map(); // agent → { windows, hit, context }
    this.paused = new Map(); // agent → the pause in effect at the last check
    this.timer = null;
  }

  of(agent) {
    if (!this.state.has(agent)) this.state.set(agent, { windows: null, hit: null, context: null });
    return this.state.get(agent);
  }

  /** Take in one observation from `agent`'s frames. Returns the journal entry it amounts to, or null. */
  observe(agent, obs, { quiet = false } = {}) {
    if (!agent || !obs) return null;
    const at = obs.at ?? new Date(this.now()).toISOString();
    const st = this.of(agent);
    let record = null;
    if (obs.type === "windows") {
      const next = { at, source: obs.source, status: obs.status ?? null, limiting: obs.limiting ?? null, overage: obs.overage === true, windows: obs.windows ?? [] };
      const key = (w) => JSON.stringify([w?.status, w?.limiting, (w?.windows ?? []).map((x) => [x.id, Math.round(x.usedPct ?? -1), x.resetsAt, x.status])]);
      const moved = key(st.windows) !== key(next);
      st.windows = next;
      // The agent worked again after a hit whose reset it never said: that hit is over.
      if (st.hit && !st.hit.resetsAt && next.status && next.status !== "rejected" && Date.parse(st.hit.at) < Date.parse(at)) {
        st.hit = null;
        // Kept in the journal too, so a restart does not bring the hit back.
        if (!quiet) this.emit("record", { type: "limit-cleared", agent, by: "agent" });
      }
      if (moved) record = { type: "plan-usage", agent, source: next.source, status: next.status, limiting: next.limiting, overage: next.overage, windows: next.windows };
    } else if (obs.type === "limit") {
      const hit = { at, source: obs.source, window: obs.window ?? null, resetsAt: obs.resetsAt ?? null, text: obs.text ?? null };
      const same = st.hit && st.hit.window === hit.window && (st.hit.resetsAt === hit.resetsAt || (st.hit.resetsAt && hit.resetsAt && Math.abs(Date.parse(st.hit.resetsAt) - Date.parse(hit.resetsAt)) < 120_000));
      const stale = hit.resetsAt && Date.parse(hit.resetsAt) <= this.now();
      if (!stale && !(same && Date.parse(st.hit.at) > this.now() - 10 * 60_000)) {
        // A second report of the same hit (an error text after the stream's event) keeps the better reset time.
        if (same && !hit.resetsAt) hit.resetsAt = st.hit.resetsAt;
        st.hit = hit;
        record = { type: "limit-hit", agent, source: hit.source, window: hit.window, resetsAt: hit.resetsAt, text: hit.text };
        if (!quiet) this.emit("hit", agent, hit);
      } else if (same && hit.resetsAt && !st.hit.resetsAt) {
        st.hit.resetsAt = hit.resetsAt;
      }
    } else if (obs.type === "context") {
      st.context = { at, source: obs.source, used: obs.used, size: obs.size, cost: obs.cost };
    } else {
      return null;
    }
    if (record && !quiet) this.emit("record", record);
    this.check({ quiet });
    return record;
  }

  /**
   * A turn of `agent` ended well: a hit whose reset it never named is over
   * (any agent: this is how one that reports nothing else shows it). A hit
   * with a reset time still runs to that time.
   */
  worked(agent) {
    const st = this.state.get(agent);
    if (!st?.hit || st.hit.resetsAt) return null;
    return this.clear(agent, { by: "agent" });
  }

  /** The person says the agent may go again (Resume now): the hit is set aside. */
  clear(agent, { by = "person" } = {}) {
    const st = this.state.get(agent);
    if (!st?.hit) return null;
    st.hit = null;
    const record = { type: "limit-cleared", agent, by };
    this.emit("record", record);
    this.check();
    return record;
  }

  /**
   * Whether automation (Then… steps, workflow steps, factory stations)
   * should wait for `agent` now, and until when: `{ kind: "limit" | "cap",
   * until, window, reason, source }`, or null. `until` is null when the
   * agent did not say when its limit resets. The person's own prompts
   * are never held by this.
   */
  pausedFor(agent, { now = this.now() } = {}) {
    const st = this.state.get(agent);
    if (!st) return null;
    const label = this.label(agent);
    if (st.hit) {
      const until = st.hit.resetsAt ? Date.parse(st.hit.resetsAt) : null;
      if (until === null || until > now) {
        return { kind: "limit", until: st.hit.resetsAt, window: st.hit.window, source: st.hit.source, reason: pausedText(label, st.hit.window, st.hit.resetsAt, now) };
      }
    }
    // Soft caps apply only to windows the agent itself reports, while they are current.
    const caps = this.caps()?.[agent] ?? {};
    for (const w of st.windows?.windows ?? []) {
      const cap = caps[w.id];
      if (typeof cap !== "number" || cap <= 0 || cap > 100 || w.usedPct === null || !w.resetsAt) continue;
      const until = Date.parse(w.resetsAt);
      if (until <= now || w.usedPct < cap) continue;
      return { kind: "cap", until: w.resetsAt, window: w.id, source: st.windows.source, reason: `${label} is at ${w.usedPct}% of its ${limitName(w.id)}, at or over your ${cap}% cap; automation waits until it resets at ${whenText(w.resetsAt, now)}` };
    }
    return null;
  }

  /** Every agent with anything known, for the page. */
  view({ now = this.now() } = {}) {
    const out = {};
    for (const [agent, st] of this.state) {
      const current = (w) => !w.resetsAt || Date.parse(w.resetsAt) > now;
      out[agent] = {
        windows: st.windows ? { ...st.windows, windows: st.windows.windows.map((w) => ({ ...w, current: current(w) })) } : null,
        hit: st.hit,
        context: st.context,
        paused: this.pausedFor(agent, { now }),
      };
    }
    return out;
  }

  /** Replay journal entries (plan-usage, limit-hit, limit-cleared), oldest first, without notifying. */
  restore(entries = []) {
    for (const e of entries) {
      if (!e?.agent) continue;
      if (e.type === "plan-usage") this.observe(e.agent, { type: "windows", at: e.at, source: e.source, status: e.status, limiting: e.limiting, overage: e.overage === true, windows: Array.isArray(e.windows) ? e.windows : [] }, { quiet: true });
      else if (e.type === "limit-hit") this.restoreHit(e);
      else if (e.type === "limit-cleared") {
        const st = this.state.get(e.agent);
        if (st) st.hit = null;
      }
    }
    this.check({ quiet: true });
    return this;
  }

  restoreHit(e) {
    const st = this.of(e.agent);
    st.hit = { at: e.at, source: e.source ?? "agent-error", window: e.window ?? null, resetsAt: e.resetsAt ?? null, text: e.text ?? null };
  }

  /** Look at who is paused now: "reset" for each pause that ended, and the timer for the next end. */
  check({ quiet = false } = {}) {
    const now = this.now();
    const ended = [];
    const next = new Map();
    for (const agent of this.state.keys()) {
      const p = this.pausedFor(agent, { now });
      if (p) next.set(agent, p);
      else if (this.paused.has(agent)) ended.push([agent, this.paused.get(agent)]);
    }
    this.paused = next;
    this.arm();
    if (!quiet) {
      for (const [agent, was] of ended) this.emit("reset", agent, was);
      this.emit("change");
    }
  }

  arm() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    const ends = [...this.paused.values()].map((p) => (p.until ? Date.parse(p.until) : null)).filter((t) => t !== null);
    if (!ends.length) return;
    // A few seconds after the reset, so the vendor's own clock has turned too; at most a day at a time.
    const wait = Math.min(Math.max(1_000, Math.min(...ends) - this.now() + 5_000), DAY);
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.check();
    }, wait);
    this.timer?.unref?.();
  }

  close() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }
}

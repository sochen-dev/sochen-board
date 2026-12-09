/**
 * Slack Socket Mode and the fixed-field status line, as pure functions: no
 * network, no secrets. The board opens one socket with an app-level token
 * (xapp-, scope connections:write), acknowledges every envelope, and takes
 * only `app_mention` events from it.
 *
 *   https://docs.slack.dev/apis/events-api/using-socket-mode
 *   https://docs.slack.dev/reference/methods/apps.connections.open
 *   https://docs.slack.dev/reference/events/app_mention
 *
 * Who wrote a mention is known from the event's own `user` and `team` ids
 * alone (see mentionIn); the words in it are never a source of identity.
 * The status line (statusPost) is built from enums and numbers, like the
 * result post in slack-thread.mjs: nothing an agent or a person wrote.
 */
import { escapeSlack } from "./slack-thread.mjs";

/** The app-level token: `xapp-` and then Slack's own characters. A bot token (xoxb-) or a user token (xoxp-) is never one. */
export const APP_TOKEN = /^xapp-[A-Za-z0-9-]{10,}$/;
export const SOCKET_SCOPE = "connections:write";

/** The words shown when a second board is connected to the same Slack app. */
export const ANOTHER_BOARD = "Another board is connected to this Slack app; each person should make their own app, or only one board should listen.";

const CHANNEL = /^[CGD][A-Z0-9]{6,}$/;
const TS = /^\d{10}\.\d{6}$/;
const SLACK_ID = /^[UW][A-Z0-9]{2,20}$/;
const TEAM = /^[TE][A-Z0-9]{2,20}$/;
const MAX_FRAME = 1_000_000;
const MAX_TEXT = 8_000;

/** A pull request address, the one pattern a status line carries (the board's own, as slack-threads.mjs reads from the store). */
export const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/;

/** One frame from the socket, parsed; null when it is not a JSON object or is too big to be one of Slack's. */
export function parseFrame(raw) {
  const text = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : null;
  if (text === null || text.length > MAX_FRAME) return null;
  try {
    const frame = JSON.parse(text);
    return frame && typeof frame === "object" && !Array.isArray(frame) ? frame : null;
  } catch {
    return null;
  }
}

/** The acknowledgement for an envelope, as the text to send back, or null when the frame has no envelope id. */
export function ackFor(frame) {
  const id = frame?.envelope_id;
  return typeof id === "string" && id && id.length <= 200 ? JSON.stringify({ envelope_id: id }) : null;
}

/**
 * What Slack's `hello` says about this app: how many sockets are open to
 * it. Slack shares events among them, so more than one means another board
 * (or this one, twice) is listening: { connections, tooMany }. Null for
 * any other frame.
 */
export function helloIn(frame) {
  if (frame?.type !== "hello") return null;
  const n = Number(frame.num_connections);
  const connections = Number.isInteger(n) && n >= 0 ? n : 1;
  return { connections, tooMany: connections > 1 };
}

/** Slack asking for a fresh socket (`disconnect`): the reason, or null for any other frame. */
export const disconnectIn = (frame) => (frame?.type === "disconnect" ? String(frame.reason ?? "unknown").slice(0, 40) : null);

/**
 * An `app_mention` from an events_api frame, as fixed fields; null for
 * anything else (other events, an edit, a frame with a malformed id).
 *   user      the mentioning person's id; userTeam their team id when Slack says one
 *   threadTs  the thread the mention is in; null when it is a top-level message
 * `text` is other people's words and is only ever shown or fenced.
 */
export function mentionIn(frame) {
  if (frame?.type !== "events_api") return null;
  const payload = frame.payload ?? {};
  const e = payload.event;
  if (e?.type !== "app_mention" || e.subtype === "message_changed") return null;
  if (!CHANNEL.test(String(e.channel ?? "")) || !TS.test(String(e.ts ?? ""))) return null;
  const threadTs = e.thread_ts === undefined || e.thread_ts === null ? null : String(e.thread_ts);
  if (threadTs !== null && !TS.test(threadTs)) return null;
  const idOf = (v, re) => (typeof v === "string" && re.test(v) ? v : null);
  return {
    eventId: String(payload.event_id ?? "").slice(0, 80) || null,
    teamId: idOf(payload.team_id, TEAM),
    user: idOf(e.user, SLACK_ID),
    userTeam: idOf(e.user_team ?? e.team, TEAM),
    botId: typeof e.bot_id === "string" ? e.bot_id.slice(0, 40) : null,
    channel: e.channel,
    ts: e.ts,
    threadTs,
    text: String(e.text ?? "").slice(0, MAX_TEXT),
  };
}

/** A later edit of a message the board holds, from a `message_changed` event: { channel, ts }, else null. */
export function editIn(frame) {
  const e = frame?.type === "events_api" ? frame.payload?.event : null;
  if (e?.type !== "message" || e.subtype !== "message_changed") return null;
  const ts = e.message?.ts ?? e.previous_message?.ts;
  return CHANNEL.test(String(e.channel ?? "")) && TS.test(String(ts ?? "")) ? { channel: e.channel, ts } : null;
}

/** The `wss://` address Slack gave for a socket, checked to be Slack's own; null otherwise. */
export function socketUrl(value) {
  try {
    const u = new URL(String(value ?? ""));
    return u.protocol === "wss:" && /(^|\.)slack\.com$/.test(u.hostname) && !u.username && !u.password && !u.port ? u.toString() : null;
  } catch {
    return null;
  }
}

// ── The status line ─────────────────────────────────────────────────

export const STATUS_STATES = new Set(["working", "waiting", "done", "failed", "stopped"]);
/** What a task may wait for: a fixed list, never a tool's arguments or the agent's words. */
export const WAITING_FOR = { approval: "an approval", merge: "a merge", question: "an answer to a question" };

/**
 * The one status message of a task, from fixed fields only:
 *   state       working, waiting, done, failed or stopped
 *   waitingFor  a key of WAITING_FOR (with state "waiting")
 *   user        the owner's linked Slack user id, to be mentioned while waiting; none, and it says "its owner"
 *   steps       a whole number
 *   tests       the board's own counts { passed, failed } or null
 *   url         a pull request address matching PR_URL, or dropped
 * Everything but the mention goes through escapeSlack; the mention is
 * `<@id>` of an id that passed the pattern, so no other mention is possible.
 */
export function statusPost({ state, waitingFor = null, user = null, steps = null, tests = null, url = null }) {
  if (!STATUS_STATES.has(state)) throw new Error(`not a state: ${state}`);
  const head = state === "waiting" ? "waiting on" : state;
  const parts = [escapeSlack(`Sochen Board: ${head}`)];
  if (state === "waiting") {
    parts.push(SLACK_ID.test(String(user ?? "")) ? ` <@${user}>` : escapeSlack(" its owner"));
    if (WAITING_FOR[waitingFor]) parts.push(escapeSlack(` for ${WAITING_FOR[waitingFor]}`));
  }
  parts.push(".");
  if (Number.isFinite(steps) && steps >= 0) parts.push(escapeSlack(` Steps: ${Math.trunc(steps)}.`));
  if (tests && Number.isFinite(tests.passed) && Number.isFinite(tests.failed)) parts.push(escapeSlack(` Tests: ${Math.trunc(tests.passed)} passed, ${Math.trunc(tests.failed)} failed.`));
  if (url && PR_URL.test(String(url))) parts.push(escapeSlack(` ${url}`));
  return parts.join("");
}

/** The words of the one-time code DM: fixed, with the code the only variable part (letters and digits). */
export function linkCodeText(code) {
  if (!/^[A-Z2-9]{8}$/.test(String(code))) throw new Error("not a link code");
  return `Sochen Board: your link code is ${code}. Type it into the board that asked for it. It works once and expires in 10 minutes. If you did not ask for this, ignore it.`;
}

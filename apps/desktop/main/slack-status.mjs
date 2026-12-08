/**
 * One status message per bound task, posted once in the task's Slack thread
 * and then edited in place (chat.update), so a thread never fills with
 * updates. Off by default: a per-task switch turns it on, and only for a
 * thread in a channel that was checked and is not shared with another
 * organisation (the same rule as the automatic result post, slack-threads.mjs).
 *
 * The text is statusPost's, from fixed fields only: a state word, the step
 * count, the board's own test counts, a pull request address the board made,
 * and, while it waits, what it waits for from a short list (an approval, a
 * merge, a question) and the owner's linked Slack user id. Never a tool's
 * arguments, a task's name or anything the agent wrote.
 *
 * Edits are held back to one per MIN_GAP_MS per task, the newest text
 * winning, and each goes through a key so one is never sent twice.
 */
import { PR_URL, escapeSlack, statusPost } from "@sochen/integrations";
import { statusOf, testsOf, workUrl } from "./slack-threads.mjs";

export const MIN_GAP_MS = 5_000;
const LIVE = new Set(["starting", "working", "checking"]);

/** A task's snapshot as the status line's fields, or null while it has nothing to say (not begun). */
export function fieldsOf(s, { user = null, url = () => null } = {}) {
  const p = s.pendingPermission;
  let state;
  let waitingFor = null;
  if (LIVE.has(s.status)) state = "working";
  else if (s.status === "blocked" && p) {
    state = "waiting";
    waitingFor = p.answer === "text" ? "question" : "approval";
  } else if (s.status === "blocked") state = "working";
  else if (["done", "exited", "error"].includes(s.status)) {
    const end = statusOf(s);
    if (end === "stopped" || end === "failed") state = end;
    else if (s.merged) state = "done";
    else if (s.worktree && s.verified?.verdict === "green") {
      state = "waiting";
      waitingFor = "merge";
    } else state = "done";
  } else return null;
  const over = !LIVE.has(s.status) && s.status !== "blocked";
  return { state, waitingFor, user: state === "waiting" ? user : null, steps: s.turns ?? 0, tests: testsOf(s), url: over ? url() : null };
}

/**
 * @param {object} o
 * @param {ReturnType<import("./slack-threads.mjs").createSlackThreads>} o.threads
 * @param {() => object} o.api  integrations.slackThreads(): post, update
 * @param {{ add(event: object): unknown }} o.journal
 * @param {{ events(q: { taskId: string }): { kind: string, payload: any }[] }} o.store
 * @param {() => { userId: string | null, teamId: string | null } | null} o.link  the owner's linked Slack user id
 */
export function createSlackStatus({ threads, api, journal, store, link = () => null, now = Date.now, timers = { set: setTimeout, clear: clearTimeout }, log = () => {} }) {
  const epoch = now(); // keys of edits start afresh with each run of the board
  const tasks = new Map(); // task id → { on, ts, text, sentAt, seq, want, timer }
  let last = [];

  const stateOf = (id) => {
    if (tasks.has(id)) return tasks.get(id);
    const t = { on: false, ts: null, text: null, sentAt: 0, seq: 0, want: null, timer: null };
    try {
      for (const e of store.events({ taskId: id })) {
        if (e.kind === "slack-status-switch") t.on = Boolean(e.payload?.on);
        else if (e.kind === "slack-status-posted" && /^\d{10}\.\d{6}$/.test(String(e.payload?.ts ?? ""))) t.ts = e.payload.ts;
      }
    } catch (err) {
      log(`slack status: ${err.message}`);
    }
    tasks.set(id, t);
    return t;
  };
  const allowed = (id) => threads.recordFor(id)?.shared === false;

  async function flush(id) {
    const t = stateOf(id);
    t.timer = null;
    const text = t.want;
    const record = threads.recordFor(id);
    if (!t.on || !text || text === t.text || record?.shared !== false) return;
    t.sentAt = now();
    t.seq += 1;
    const target = { channel: record.channel, teamId: record.teamId };
    try {
      if (!t.ts) {
        const out = await api().post({ ...target, thread: record.threadTs, text, key: `slack:status-post:${id}` });
        if (out?.id) {
          t.ts = out.id;
          journal.add({ type: "slack-status-posted", id, ts: out.id });
        } else if (out?.uncertain) return log("slack status: the first post may not have gone out; not repeated");
      } else {
        await api().update({ ...target, ts: t.ts, text, key: `slack:status:${id}:${epoch}:${t.seq}` });
      }
      t.text = text;
    } catch (err) {
      // The next change tries again; nothing is repeated on a timer.
      log(`slack status: ${escapeSlack(err.message)}`);
    }
  }

  function want(id, text) {
    const t = stateOf(id);
    // Back to what the thread already says: nothing is left to send.
    t.want = text === t.text ? null : text;
    if (!t.want) return;
    if (t.timer) return;
    t.timer = timers.set(() => flush(id), Math.max(0, t.sentAt + MIN_GAP_MS - now()));
  }

  function textOf(s) {
    const l = link();
    const record = threads.recordFor(s.id);
    const user = l?.userId && l.teamId && l.teamId === record?.teamId ? l.userId : null;
    const fields = fieldsOf(s, { user, url: () => { const u = workUrl(safeEvents(s.id)); return u && PR_URL.test(u) ? u : null; } });
    return fields ? statusPost(fields) : null;
  }
  const safeEvents = (id) => {
    try {
      return store.events({ taskId: id });
    } catch {
      return [];
    }
  };

  return {
    /** What a task's page shows: whether a thread is bound, whether a status may be kept there, and whether it is on. */
    view(id) {
      const record = threads.recordFor(id);
      if (!record) return { attached: false };
      return { attached: true, allowed: record.shared === false, on: stateOf(id).on, posted: Boolean(stateOf(id).ts) };
    },

    /** The per-task switch. Off by default; refused for a channel shared with another organisation or never checked. */
    setOn(id, on) {
      if (!threads.recordFor(id)) throw new Error("no Slack thread is attached to this task");
      if (on && !allowed(id)) throw new Error("this channel is shared with another organisation, or could not be checked: no status message here");
      const t = stateOf(id);
      t.on = Boolean(on);
      journal.add({ type: "slack-status-switch", id, on: t.on });
      if (t.on) this.watch(last);
      else if (t.timer) {
        timers.clear(t.timer);
        t.timer = null;
      }
    },

    /** Called as the work changes (effects.mjs): a task with the switch on gets its line posted or edited, throttled. */
    watch(sessions = []) {
      last = sessions;
      for (const s of sessions) {
        const t = tasks.has(s.id) ? tasks.get(s.id) : threads.recordFor(s.id) ? stateOf(s.id) : null;
        if (!t?.on || !allowed(s.id)) continue;
        const text = textOf(s);
        if (text) want(s.id, text);
      }
    },
  };
}

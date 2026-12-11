/**
 * What happened, kept as an append-only log on this computer.
 *
 * Each entry is one event: a task started, a turn ended (with Sochen
 * Board's own test verdict and how long it took), a queued prompt went out
 * or was held, a task was merged, a permission was answered. The digest
 * and the "today" line are computed from it, so every number shown can be
 * traced back to rows in the log.
 *
 * The log lives in the local store (@sochen/store): each journal entry is
 * one row of its `events` table, which also feeds the store's task list,
 * its "needs you" list and its search. An entry is
 * `{ at, type, id?, ...fields }`; `id` is the task's id. A workflow
 * step's turn (a workflow run's, or a factory's) is a `step-turn` with
 * the run and step instead of a task id: it counts in today's agent time
 * and turns, but its run, not a task, is where it shows.
 */
import { readFile, rename } from "node:fs/promises";

const KEEP_DAYS = 30;

/** A turn of any agent session: a task's, or a workflow step's. */
const isTurn = (e) => e.type === "turn" || e.type === "step-turn";

/** A store event as a journal entry. */
const entryOf = (event) => ({
  at: event.ts,
  type: event.kind,
  ...event.payload,
  ...(event.taskId === null ? {} : { id: event.taskId }),
});

export class Journal {
  /** @param {import("@sochen/store").Store} store */
  constructor(store, { now = () => Date.now(), log = () => {} } = {}) {
    this.store = store;
    this.now = now;
    this.log = log;
    this.events = [];
  }

  /** Read the last 30 days back from the store. */
  async load() {
    const cutoff = new Date(this.now() - KEEP_DAYS * 86_400_000).toISOString();
    try {
      this.events = this.store.events({ since: cutoff }).map(entryOf);
    } catch (err) {
      this.log(`journal: could not read the store (${err.message})`);
      this.events = [];
    }
    return this;
  }

  add(event) {
    const entry = { at: new Date(this.now()).toISOString(), ...event };
    this.events.push(entry);
    const { at, type, id, ...payload } = entry;
    // One bad write must never stop the work it records.
    try {
      this.store.appendEvent({ ts: at, kind: String(type), taskId: id ?? null, payload });
    } catch (err) {
      this.log(`journal: could not write ${type} (${err.message})`);
    }
    return entry;
  }

  /**
   * The events of the local calendar day, and their digest. The log only
   * grows at its end, so the first event of the day is found once and the
   * digest is worked out again only when an event came in or the day
   * turned: every state the windows are sent asks for this.
   */
  today(now = this.now()) {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    const from = start.getTime();
    const c = this.todayCache;
    if (c && c.day === from && c.length === this.events.length && c.list === this.events) return c.value;
    // Everything before the first event of the day is older: that is where the scan stops.
    let first = c && c.list === this.events && c.day <= from ? c.first : 0;
    while (first < this.events.length && Date.parse(this.events[first].at) < from) first++;
    const events = this.events.slice(first).filter((e) => Date.parse(e.at) >= from);
    const value = { events, digest: digest(events), turns: events.filter(isTurn).length };
    this.todayCache = { day: from, first, length: this.events.length, list: this.events, value };
    return value;
  }

  since(iso) {
    const from = Date.parse(iso);
    return this.events.filter((e) => Date.parse(e.at) >= from);
  }

  /**
   * Bring in a journal kept as JSON lines (one entry per line), then set
   * the file aside as `<file>.imported` so it is read only once. Returns
   * how many entries came in; a missing file is 0.
   */
  async importJsonl(file) {
    let text;
    try {
      text = await readFile(file, "utf8");
    } catch {
      return 0;
    }
    let count = 0;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || typeof entry.type !== "string" || Number.isNaN(Date.parse(entry.at))) continue;
      const { at, type, id, ...payload } = entry;
      this.store.appendEvent({ ts: new Date(at).toISOString(), kind: type, taskId: id ?? null, payload });
      count++;
    }
    await rename(file, `${file}.imported`);
    await this.load();
    return count;
  }
}

/**
 * Summarise a stretch of events. Counts only what the log shows. Agent
 * time and green turns count workflow steps too; red turns, errors and
 * their names are tasks' (a step's failure is its run's to show).
 */
export function digest(events) {
  const all = events.filter(isTurn);
  const turns = events.filter((e) => e.type === "turn");
  const red = turns.filter((e) => e.verdict === "red");
  return {
    // A turn whose tests waited for the person's OK is journaled when it ends, and a "recheck" when they then pass.
    green: events.filter((e) => (isTurn(e) || e.type === "recheck") && e.verdict === "green").length,
    red: red.length,
    redNames: [...new Set(red.map((e) => e.name))].slice(0, 3),
    errors: turns.filter((e) => e.stopReason === "error").length,
    queueSent: events.filter((e) => e.type === "queue-sent").length,
    held: events.filter((e) => e.type === "held").length,
    // A merge is one commit: a task merged twice with the same commit counts once.
    // A helper's work merged into the task it helped (`into`) has not reached the person's branch: that task's own merge counts.
    merged: new Set(events.filter((e) => e.type === "merged" && !e.into).map((e, i) => (e.id && e.sha ? `${e.id}:${e.sha}` : i))).size,
    answeredFromNotifications: events.filter((e) => e.type === "answered" && e.from === "notification").length,
    agentMs: all.reduce((sum, e) => sum + (Number(e.ms) || 0), 0),
  };
}

/** The events of the local calendar day. */
export function today(events, now = Date.now()) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return events.filter((e) => Date.parse(e.at) >= start.getTime());
}

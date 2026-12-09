/**
 * Per-task UI state: where the person was in each task, kept in the
 * store so "Jump in" puts everything back, after a restart too.
 *
 *   tab        diff | terminal | preview | ci | browser
 *   scroll     the thread's scroll position, in pixels
 *   diffFile   the file the diff was at, and diffLine its line
 *   diffScroll the diff pane's scroll position
 *   drafts     unsent comments on the diff, by "path:line"
 *   composer   the unsent reply in the thread's box
 *
 * Writes are events ("ui"), so the log still explains every row; they are
 * coalesced per task and written after a short pause, and at once when
 * the person leaves the task, so typing a comment never floods the log.
 */

const TABS = new Set(["diff", "terminal", "preview", "ci", "browser"]);
const MAX_DRAFTS = 30;
const MAX_TEXT = 8_000;
const MAX_KEY = 600;

const num = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(Math.min(v, 10_000_000)) : undefined);
const text = (v, max = MAX_TEXT) => (typeof v === "string" ? v.slice(0, max) : undefined);

/** Keep only the known fields, in their known shapes and sizes. */
export function sanitizeUi(input) {
  const out = {};
  if (!input || typeof input !== "object") return out;
  if (TABS.has(input.tab)) out.tab = input.tab;
  for (const key of ["scroll", "diffScroll", "diffLine"]) {
    const n = num(input[key]);
    if (n !== undefined) out[key] = n;
  }
  const file = text(input.diffFile, MAX_KEY);
  if (file) out.diffFile = file;
  const composer = text(input.composer);
  if (composer) out.composer = composer;
  if (input.drafts && typeof input.drafts === "object" && !Array.isArray(input.drafts)) {
    const drafts = {};
    for (const [key, value] of Object.entries(input.drafts).slice(0, MAX_DRAFTS)) {
      const t = text(value);
      if (key.length <= MAX_KEY && t && t.trim()) drafts[key] = t;
    }
    if (Object.keys(drafts).length) out.drafts = drafts;
  }
  return out;
}

export class TaskUiState {
  /**
   * @param {object} o
   * @param {import("@sochen/store").Store} o.store
   * @param {number} [o.delayMs] how long a burst of changes is held before it is written
   */
  constructor({ store, delayMs = 1_500, setTimer = setTimeout, clearTimer = clearTimeout }) {
    this.store = store;
    this.delayMs = delayMs;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.pending = new Map(); // task id → state not yet written
    this.timers = new Map();
    this.current = null; // the task the person is in
  }

  /** The saved state, with anything not yet written on top. */
  get(taskId) {
    if (this.pending.has(taskId)) return { ...this.pending.get(taskId) };
    try {
      return this.store.taskUi(taskId)?.state ?? {};
    } catch {
      return {};
    }
  }

  /** Merge a patch into the task's state; written after a pause. A field set to null is removed. */
  set(taskId, patch) {
    if (!taskId) return {};
    const merged = { ...this.get(taskId) };
    for (const [key, value] of Object.entries(patch ?? {})) {
      if (value === null) delete merged[key];
      else merged[key] = value;
    }
    const state = sanitizeUi(merged);
    this.pending.set(taskId, state);
    this.clearTimer(this.timers.get(taskId));
    this.timers.set(taskId, this.setTimer(() => this.write(taskId), this.delayMs));
    return state;
  }

  write(taskId) {
    this.clearTimer(this.timers.get(taskId));
    this.timers.delete(taskId);
    const state = this.pending.get(taskId);
    if (!state) return;
    this.pending.delete(taskId);
    try {
      this.store.appendEvent({ kind: "ui", payload: { task: taskId, state } });
    } catch {
      // the store is not open: this run keeps it in memory only
      this.pending.set(taskId, state);
    }
  }

  /** The person moved into `taskId`: the task they leave is written now. Returns its state. */
  enter(taskId) {
    const left = this.current;
    if (left && left !== taskId) this.visit(left);
    this.current = taskId;
    this.visit(taskId);
    return this.get(taskId);
  }

  /** Record a visit (it moves the task up "You were just in"). */
  visit(taskId) {
    if (!this.pending.has(taskId)) this.pending.set(taskId, this.get(taskId));
    this.write(taskId);
  }

  /** The task the person was in before `currentId`, for Ctrl+Tab. */
  lastTask(currentId = this.current, isLive = () => true) {
    return this.recent(currentId).find((r) => isLive(r.taskId))?.taskId ?? null;
  }

  /** Tasks most recently visited, the current one left out. */
  recent(exceptId = null, limit = 12) {
    let rows = [];
    try {
      rows = this.store.recentTaskUi({ limit: limit + 1 });
    } catch {
      rows = [];
    }
    return rows.filter((r) => r.taskId !== exceptId).slice(0, limit);
  }

  flush() {
    for (const taskId of [...this.pending.keys()]) this.write(taskId);
  }
}

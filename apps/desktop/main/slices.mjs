/**
 * The state the windows are sent, in named slices with a version each.
 *
 * The main process works out the slices the windows on screen subscribed
 * to; a slice whose JSON did not change keeps its version. Each window is
 * sent only the slices it has not seen at their current version, merged
 * into one message, so a stream of agent output sends the sessions slice
 * and nothing else, and the pill never hears about settings pages it does
 * not draw. A window that (re)subscribes is sent all of its slices again.
 */

/** Slice name → the fields of the app state it carries. */
export const SLICES = {
  sessions: ["sessions"],
  needs: ["needs", "counts", "digest"],
  today: ["today", "usage", "away", "sinceLeft"],
  settings: ["settings", "hooks", "context", "updates", "me", "passkeys", "platform", "appVersion", "loginItem", "git", "agents", "editors"],
  runs: ["runs", "factories"],
  history: ["history", "repos"],
  team: ["team", "conflicts", "teamShare"],
  inbox: ["inbox"],
  ci: ["ci"],
  window: ["window"],
  // Plans and limits (plan-limits.mjs): the page's rows and the sidebar's meter.
  limits: ["limits"],
};

/** What each kind of window draws from. */
export const VIEWS = {
  full: Object.keys(SLICES),
  panel: ["sessions", "needs", "settings"],
  pill: ["sessions", "needs", "runs", "settings"],
};

export const viewSlices = (view) => VIEWS[view] ?? VIEWS.full;

export class SliceHub {
  constructor() {
    this.versions = new Map(); // slice → version
    this.json = new Map(); // slice → its JSON at that version
    this.values = new Map(); // slice → { field: value }
    this.windows = new Map(); // window key → { names, sent: Map(slice → version) }
  }

  /** Fold in fresh values (slice → { field: value }); unchanged slices keep their version. */
  update(values) {
    for (const [name, value] of Object.entries(values)) {
      const json = JSON.stringify(value);
      if (json === this.json.get(name)) continue;
      this.json.set(name, json);
      this.values.set(name, value);
      this.versions.set(name, (this.versions.get(name) ?? 0) + 1);
    }
  }

  /** A window draws from `names`; it is sent all of them next. */
  subscribe(key, names) {
    this.windows.set(key, { names: [...names], sent: new Map() });
  }

  forget(key) {
    this.windows.delete(key);
  }

  subscribed(key) {
    return this.windows.get(key)?.names ?? null;
  }

  /** The slices any of these windows draws from. */
  wanted(keys) {
    return [...new Set(keys.flatMap((k) => this.windows.get(k)?.names ?? []))];
  }

  /**
   * What `key` has not been sent yet, as one object of fields, marked as
   * sent; null when it is up to date or not subscribed.
   */
  take(key) {
    const w = this.windows.get(key);
    if (!w) return null;
    let out = null;
    for (const name of w.names) {
      const v = this.versions.get(name);
      if (v === undefined || w.sent.get(name) === v) continue;
      out = Object.assign(out ?? {}, this.values.get(name));
      w.sent.set(name, v);
    }
    return out;
  }

  /** The size of the JSON last seen for each slice, for the benchmarks and the log. */
  sizes() {
    return Object.fromEntries([...this.json].map(([k, v]) => [k, v.length]));
  }
}

/** Split a whole state object into slices. */
export function splitState(state, names = Object.keys(SLICES)) {
  return Object.fromEntries(names.map((n) => [n, Object.fromEntries(SLICES[n].map((f) => [f, state[f]]))]));
}

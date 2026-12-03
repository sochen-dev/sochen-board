/**
 * Watches the CI of pushed commits until it has finished and settled.
 *
 * Each target is one commit in one repo, under a key the caller chooses
 * (a task's push). It is read at once, then again on the schedule
 * `nextPollMs` gives: fast while jobs run, slower while nothing changes,
 * every 20 s once everything finished until it has settled (no change for
 * a minute, and a read at least 30 s after the push, since runs register
 * late), then never again, unless `keep(view)` says to go on looking
 * slowly (the CI gate is on for its repo). While `idle()` says nobody is
 * looking and no agent works, it reads at most every three minutes, so a
 * red or green still notifies; `wake()` reads them now. A run's jobs are
 * read again only while it runs or when it changed, and a workflow file
 * once per commit.
 *
 * A read that fails leaves the last runs on view but marks it (`error`,
 * not green): nothing that was not just read is believed (gateVerdict).
 *
 * Events:
 *   change(key, view)               the view of a target changed
 *   transition(key, view, before)   it went red, or settled green
 */
import { EventEmitter } from "node:events";
import { attemptsOf, workflowJobs } from "./pipeline.mjs";
import { POLL, nextPollMs, settledNow, stateOf, summarize } from "./status.mjs";

const systemClock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) };

/** Wait after a failed read: longer each time, at most five minutes. */
const errorWait = (failures) => Math.min(5 * 60_000, 15_000 * 2 ** Math.max(0, failures - 1));

/** What can change a commit's CI: its runs, their attempts and states, and the checks. */
const shapeOf = (summary, runs, checks) =>
  JSON.stringify([summary.state, runs.map((r) => [r.id, r.attempt, r.status, r.conclusion]), checks.map((c) => [c.id, c.status, c.conclusion])]);

export class CiWatcher extends EventEmitter {
  /**
   * @param {object} o
   * @param {() => any} o.client the provider's client (github-actions.mjs), or null when not connected
   * @param {{ now(): number, setTimeout(fn: () => void, ms: number): any, clearTimeout(t: any): void }} [o.clock]
   * @param {() => boolean} [o.idle] true: no window is looking and no agent is working, so read only now and then
   * @param {(view: object) => boolean} [o.keep] true: keep looking after it settled (the CI gate is on)
   * @param {(line: string) => void} [o.log]
   * @param {typeof POLL} [o.poll]
   * @param {number} [o.maxTargets] the oldest finished targets are forgotten past this
   */
  constructor({ client, clock = systemClock, idle = () => false, keep = () => false, log = () => {}, poll = POLL, maxTargets = 200 }) {
    super();
    this.client = client;
    this.clock = clock;
    this.idle = idle;
    this.keep = keep;
    this.log = log;
    this.pollConfig = { ...POLL, ...poll };
    this.maxTargets = maxTargets;
    this.targets = new Map();
    this.files = new Map(); // "<repo>@<sha>:<path>" → the workflow's jobs, or null
    this.stopped = false;
  }

  /** Start watching `sha` in `repo` under `key`; a key already watched for the same commit is left as it is. */
  watch(key, { repo, sha, pushedAt = this.clock.now(), meta = {} }) {
    const had = this.targets.get(key);
    if (had && had.sha === sha && had.repo === repo) return had.view;
    if (had) this.forget(key);
    const t = { key, repo, sha, pushedAt, meta, runs: new Map(), unchanged: 0, failures: 0, timer: null, polling: false, readAt: null, shape: null, lastChangeAt: pushedAt, view: null };
    t.view = this.viewOf(t, { state: "none", complete: false, green: false, failing: [] }, [], [], false);
    this.targets.set(key, t);
    this.trim();
    this.schedule(t, 0);
    return t.view;
  }

  forget(key) {
    const t = this.targets.get(key);
    if (!t) return;
    if (t.timer) this.clock.clearTimeout(t.timer);
    this.targets.delete(key);
  }

  get(key) {
    return this.targets.get(key)?.view ?? null;
  }

  keys() {
    return [...this.targets.keys()];
  }

  /** Someone is looking again (the window showed, an agent started): targets read slowly are read now. */
  wake() {
    for (const t of this.targets.values()) {
      if (t.view.paused && t.timer) this.schedule(t, 0);
    }
  }

  /** Read one target now (the CI tab's Check now, the gate). */
  refresh(key) {
    const t = this.targets.get(key);
    if (!t) return Promise.resolve(null);
    t.unchanged = 0;
    return this.poll(t, { forced: true });
  }

  /**
   * Something may start new runs on this commit (a pull request was just
   * opened): it is not settled until a minute after now, and is read now.
   */
  reopen(key) {
    const t = this.targets.get(key);
    if (!t) return Promise.resolve(null);
    t.lastChangeAt = this.clock.now();
    t.unchanged = 0;
    return this.poll(t, { forced: true });
  }

  stop() {
    this.stopped = true;
    for (const t of this.targets.values()) if (t.timer) this.clock.clearTimeout(t.timer);
  }

  // ── inside ──

  trim() {
    if (this.targets.size <= this.maxTargets) return;
    const done = [...this.targets.values()].filter((t) => t.view.settled).sort((a, b) => a.pushedAt - b.pushedAt);
    for (const t of done.slice(0, this.targets.size - this.maxTargets)) this.forget(t.key);
  }

  schedule(t, ms) {
    if (this.stopped) return;
    if (t.timer) this.clock.clearTimeout(t.timer);
    t.timer = null;
    if (ms === null) return;
    t.view = { ...t.view, nextAt: this.clock.now() + ms };
    // The read's promise is returned for a test's clock to wait on; a real timer ignores it.
    t.timer = this.clock.setTimeout(() => {
      t.timer = null;
      return this.poll(t).catch((err) => this.log(`ci: ${err.message}`));
    }, ms);
  }

  async workflowOf(c, repo, sha, path) {
    if (!path) return null;
    const key = `${repo}@${sha}:${path}`;
    if (this.files.has(key)) return this.files.get(key);
    let jobs = null;
    try {
      jobs = workflowJobs(await c.workflowFile(repo, path, sha));
    } catch (err) {
      // Without Contents read the file cannot be read: the jobs show, without their needs.
      this.log(`ci: the workflow file ${path} could not be read (${err.message})`);
    }
    this.files.set(key, jobs);
    if (this.files.size > 200) this.files.delete(this.files.keys().next().value);
    return jobs;
  }

  async poll(t, { forced = false } = {}) {
    if (this.stopped || !this.targets.has(t.key) || t.polling) return t.view;
    const now = this.clock.now();
    const idle = !forced && this.idle();
    // Nobody looking and no agent working: at most every few minutes, so a red or green still notifies.
    if (idle && t.readAt !== null && now - t.readAt < this.pollConfig.idleMs) {
      t.view = { ...t.view, paused: true };
      this.schedule(t, this.pollConfig.idleMs - (now - t.readAt));
      return t.view;
    }
    const c = this.client();
    if (!c) {
      this.update(t, { ...t.view, green: false, error: "Connect GitHub in Integrations to see CI here.", errorPermanent: true, paused: false, nextAt: null });
      return t.view;
    }
    t.polling = true;
    try {
      const { runs, checks } = await c.commit(t.repo, t.sha);
      const full = [];
      for (const r of runs) {
        const had = t.runs.get(r.id);
        const changed = !had || had.run.updatedAt !== r.updatedAt || had.run.status !== r.status || had.run.attempt !== r.attempt;
        const jobs = changed || r.status !== "completed" ? await c.jobs(t.repo, r.id) : had.jobs;
        const workflow = await this.workflowOf(c, t.repo, t.sha, r.path);
        t.runs.set(r.id, { run: r, jobs });
        full.push({ ...r, jobs, workflow });
      }
      const summary = summarize({ runs: full, checks });
      const readAt = this.clock.now();
      const shape = shapeOf(summary, full, checks);
      if (shape !== t.shape) {
        t.shape = shape;
        t.lastChangeAt = readAt;
      }
      t.readAt = readAt;
      t.failures = 0;
      const settled = settledNow({ complete: summary.complete, lastChangeAt: t.lastChangeAt, pushedAt: t.pushedAt, readAt }, this.pollConfig);
      const before = t.view;
      const view = { ...this.viewOf(t, summary, full, checks, settled), paused: idle };
      const plain = (v) => JSON.stringify({ ...v, checkedAt: null, nextAt: null });
      t.unchanged = plain(view) === plain(before) ? t.unchanged + 1 : 0;
      this.update(t, view, before);
      const ms = nextPollMs({
        state: summary.state,
        complete: summary.complete,
        settled,
        keep: Boolean(this.keep(view)),
        idle,
        unchanged: t.unchanged,
        sincePushMs: readAt - t.pushedAt,
        rate: c.rate ?? null,
        now: readAt,
      }, this.pollConfig);
      this.schedule(t, ms);
      if (ms === null && !summary.complete) this.update(t, { ...t.view, note: "No CI run started for this commit.", nextAt: null });
    } catch (err) {
      t.failures++;
      const permanent = err?.permanent === true && err?.code !== "rate_limited";
      const wait = err?.retryAfterMs ?? errorWait(t.failures);
      // The last runs stay on view, but nothing unread is believed: not green until a read succeeds.
      this.update(t, { ...t.view, green: false, error: String(err?.message ?? err), errorPermanent: permanent, checkedAt: new Date(this.clock.now()).toISOString() });
      // A refusal (a token without Actions read, a repo it cannot see) waits for the person; anything else, a while.
      this.schedule(t, permanent ? null : wait);
    } finally {
      t.polling = false;
    }
    return t.view;
  }

  update(t, view, before = t.view) {
    t.view = view;
    const plain = (v) => JSON.stringify({ ...v, checkedAt: null, nextAt: null });
    if (plain(view) !== plain(before)) this.emit("change", t.key, view);
    const red = (v) => v?.state === "failure" && !v.error;
    if ((red(view) && !red(before)) || (view.green && !before?.green)) this.emit("transition", t.key, view, before?.state ?? null);
  }

  viewOf(t, summary, runs, checks, settled) {
    return {
      key: t.key,
      repo: t.repo,
      sha: t.sha,
      pushedAt: new Date(t.pushedAt).toISOString(),
      meta: t.meta,
      state: summary.state,
      complete: summary.complete,
      settled,
      // Green only once nothing late can still turn up.
      green: summary.green && settled,
      failing: summary.failing,
      runs: runs.map((r) => ({
        id: r.id,
        name: r.name,
        title: r.title,
        event: r.event,
        url: r.url,
        attempt: r.attempt,
        state: stateOf(r.status, r.conclusion),
        startedAt: r.startedAt,
        updatedAt: r.updatedAt,
        edgesKnown: Boolean(r.workflow),
        attempts: attemptsOf(r, r.jobs ?? [], r.workflow ?? null),
      })),
      checks: checks.map((c) => ({ id: c.id, name: c.name, app: c.app, url: c.url, state: stateOf(c.status, c.conclusion), startedAt: c.startedAt, completedAt: c.completedAt })),
      checkedAt: new Date(this.clock.now()).toISOString(),
      error: null,
      errorPermanent: false,
      note: null,
      paused: false,
      nextAt: null,
    };
  }
}

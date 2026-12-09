/**
 * The orchestrator: durable workflow runs on top of the local store.
 *
 * A run is a DAG of steps. Each try at a step is an attempt, and every
 * attempt carries its step's generation, so a worker from a superseded
 * attempt can never settle the step (it is "fenced").
 *
 * The rule everything follows: a state change, the side effects it
 * implies and the event that records it are written in ONE transaction.
 * Side effects go to the `outbox`; a worker claims due rows under a lease,
 * performs them, and in one more transaction marks them done, writes a
 * receipt and applies the result. A failure is retried with exponential
 * back-off (capped at 30 s) up to 5 tries. Performing an effect twice
 * must be harmless, and each one checks the state it acts on first.
 *
 * Honesty about what is not known:
 *   - On boot every attempt that was running becomes "unknown". It is
 *     never assumed dead or done. Each run's lost attempts are claimed for
 *     resumption in a single transaction, exactly once, a few runs at a
 *     time, and the agent is told to check what is already done before it
 *     repeats anything.
 *   - A silent agent is nudged, then retried from its last checkpoint; it
 *     is never declared finished.
 *   - Three failed or lost attempts stop a step for good (a circuit
 *     breaker); the count lives in the database, so a restart never
 *     resets it.
 *
 * Time comes from an injectable clock, so all of it is testable quickly.
 */
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { agentFamily } from "@sochen/engine/fleet.mjs";
import { validationKey } from "@sochen/engine/outcome.mjs";
import { testCommandFor, verifyRepo } from "@sochen/engine/verify.mjs";
import { createWorktree, git, linkDependencies, mergeWorktree, onWorktrees, removeWorktree, repoRoot, worktreeChanges, worktreeRoot } from "@sochen/engine/worktree.mjs";
import { iso, systemClock } from "./clock.mjs";
import { alreadyMerged, checkpointRef, commitWork, restoreCheckpoint, saveCheckpoint, treeOf } from "./git.mjs";
import { policyFor } from "@sochen/engine/agent-policy.mjs";
import { whenText } from "@sochen/engine/plan-limits.mjs";
import { DAYS, automationRefusal, digestOf, knownAgents, loadWorkflows } from "./schema.mjs";

/** What an agent is told when its step continues after a restart. */
export const RESUME_PROMPT =
  "Sochen Board stopped while you were working on this, so your last turn was cut short. " +
  "Before repeating anything, check what is already done in this worktree: look at git status and git diff, " +
  "read the files you were changing, and run the tests again if you had run them. Do not repeat a command " +
  "that changes things until you have checked whether it already happened. Then carry on with the task.";

/** What an agent that has gone quiet is told. `{minutes}` is filled in. */
export const NUDGE_PROMPT =
  "Sochen Board has heard nothing from you for {minutes} minutes. If something is in your way, say what it is. " +
  "Otherwise, carry on with the task and finish this turn.";

/** What an agent is told when its step goes on after a usage limit has reset. */
export const LIMIT_PROMPT =
  "Your last turn stopped because a usage limit was reached, and the limit has reset now. " +
  "Check what is already done in this worktree (git status, git diff, the files you were changing) " +
  "before repeating anything, then carry on with the task.";

/** What an agent is told when its step goes on after a short-lived rate limit. */
export const THROTTLE_PROMPT =
  "Your last turn stopped because requests were being rate limited for a moment. " +
  "Check what is already done in this worktree (git status, git diff, the files you were changing) " +
  "before repeating anything, then carry on with the task.";

/** A limit whose reset is unknown or past is tried again after this, doubling, up to the cap. */
const LIMIT_BACKOFF_MS = 15 * 60_000;
const LIMIT_BACKOFF_CAP_MS = 6 * 3_600_000;
/** How often a step waiting for an agent's limit looks again when no reset time is known. */
const LIMIT_RECHECK_MS = 15 * 60_000;
/** A wait for a limit with no reset time from the agent ends with the person after this long. */
const LIMIT_GIVE_UP_MS = 24 * 3_600_000;
/** A short throttle is retried after a minute, doubling, this many times in a row before it counts as a failure. */
const THROTTLE_BACKOFF_MS = 60_000;
const THROTTLE_TRIES = 5;

const TERMINAL_STEP = new Set(["succeeded", "failed", "canceled"]);
const ACTIVE_STEP = new Set(["running", "waiting"]);
const fanoutNote = (note) => (note ? { note } : {});
const TERMINAL_RUN = new Set(["succeeded", "failed", "canceled"]);
/** Kinds whose attempts do work that can fail; losing one to a restart is a strike. */
const STRIKE_ON_LOSS = new Set(["agent", "gate", "join", "merge"]);
const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;

const json = (text, fallback = null) => {
  if (text === null || text === undefined) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
};

const minutes = (ms) => Math.max(1, Math.round(ms / 60_000));
const span = (ms) => (ms >= 3_600_000 && ms % 3_600_000 === 0 ? `${ms / 3_600_000} h` : `${minutes(ms)} min`);
const firstLine = (text) => String(text ?? "").split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
const clip = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** An error no retry can fix: a merge conflict, a folder that is not a repo. */
export class PermanentError extends Error {
  constructor(message) {
    super(message);
    this.permanent = true;
  }
}

/** The run's own record of where it came from, kept beside its inputs. Not a valid input name. */
const SOURCE_KEY = "_source";
/** The name of the work a run does, when its starter gave one (a factory item's title). Not a valid input name either. */
const TITLE_KEY = "_title";
const OWN_KEYS = new Set([SOURCE_KEY, TITLE_KEY]);
/** A run's inputs as its workflow declares them, without the run's own keys. */
const declared = (inputs) => Object.entries(inputs ?? {}).filter(([k]) => !OWN_KEYS.has(k));

/**
 * What a run is working on, in the person's words: the title it was
 * started with, the issue or ticket it came from, or its first input
 * ("Show skeleton rows while prices load"). The workflow's own name is
 * only the last resort, so the board shows the work, not the plumbing.
 */
export function runTitle(inputs, workflowName = null) {
  const own = typeof inputs?.[TITLE_KEY] === "string" ? inputs[TITLE_KEY].trim() : "";
  if (own) return clip(own, 120);
  const source = json(inputs?.[SOURCE_KEY]);
  if (typeof source?.title === "string" && source.title.trim()) return clip(source.title.trim(), 120);
  const values = declared(inputs);
  const text = values.find(([k]) => k === "task")?.[1] ?? values.find(([, v]) => String(v ?? "").trim())?.[1] ?? "";
  const line = firstLine(text);
  return line ? clip(line, 120) : (workflowName ?? "workflow");
}

/** A source item, checked: { service, ref, url, title }, all short text. */
function sourceOf(source) {
  if (!source) return null;
  const text = (v, max) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
  const out = { service: text(source.service, 40), ref: text(source.ref, 200), url: text(source.url, 2_000), title: text(source.title, 300) };
  if (!out.service || !out.ref) throw new Error("a run's source needs a service and a ref");
  if (out.url && !/^https:\/\//.test(out.url)) out.url = null;
  return out;
}

const runOf = (r) =>
  r && {
    id: r.id,
    workflowId: r.workflow_id,
    repo: r.repo,
    inputs: json(r.inputs, {}),
    status: r.status,
    reason: r.reason,
    worktree: json(r.worktree),
    wallMs: r.wall_ms,
    deadlineAt: r.deadline_at,
    maxAttempts: r.max_attempts,
    attemptsUsed: r.attempts_used,
    createdAt: r.created_at,
    startedAt: r.started_at,
    updatedAt: r.updated_at,
    finishedAt: r.finished_at,
  };

const stepOf = (r) =>
  r && {
    id: r.id,
    runId: r.run_id,
    name: r.name,
    kind: r.kind,
    spec: json(r.spec, {}),
    needs: json(r.needs, []),
    parent: r.parent,
    ord: r.ord,
    status: r.status,
    reason: r.reason,
    generation: r.generation,
    strikes: r.strikes,
    output: json(r.output),
    worktree: json(r.worktree),
    wakeAt: r.wake_at,
  };

const attemptOf = (r) =>
  r && {
    id: r.id,
    stepId: r.step_id,
    runId: r.run_id,
    generation: r.generation,
    status: r.status,
    reason: r.reason,
    cause: r.cause,
    resumeOf: r.resume_of,
    resumeClaimedAt: r.resume_claimed_at,
    agent: r.agent,
    account: r.account,
    session: r.session,
    lastEventAt: r.last_event_at,
    nudgedAt: r.nudged_at,
    quitAt: r.quit_at,
    output: json(r.output),
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };

/** The next time of day `hh:mm` falls on one of `days`, after `from` (local time). */
export function nextTimeOfDay(from, until, days = DAYS) {
  const [h, m] = until.split(":").map(Number);
  const at = new Date(from);
  at.setHours(h, m, 0, 0);
  for (let i = 0; i < 8; i++) {
    if (at.getTime() > from && days.includes(DAYS[at.getDay()])) return at.getTime();
    at.setDate(at.getDate() + 1);
    at.setHours(h, m, 0, 0);
  }
  return at.getTime();
}

export class Orchestrator extends EventEmitter {
  /**
   * @param {object} options
   * @param {import("@sochen/store").Store} options.store
   * @param {{ start(spec: object, hooks: object): { nudge(text: string): void, stop(): void } }} [options.runner]
   *   how agent steps reach agents; FleetRunner in the app
   * @param {{ now(): number, setTimeout(fn: () => void, ms: number): unknown, clearTimeout(t: unknown): void }} [options.clock]
   * @param {(cwd: string, opts: object) => Promise<object|null>} [options.verify] the test gate's runner
   * @param {{ check(repo: string, command: object): "approved" | "declined" | "pending" }} [options.testTrust]
   *   which test command the person approved per repo; a gate runs no other (engine/test-trust.mjs)
   * @param {() => boolean} [options.canStart] false holds new and resumed runs (on battery, say)
   * @param {{ pausedFor(agent: string): null | { kind: string, until: string | null, reason: string } }} [options.planLimits]
   *   the agents' plan limits as they report them: an agent step whose agent is
   *   paused waits (no strike, no attempt spent) until it is not
   * @param {(request: object) => Promise<object>} [options.notifier] posts a finished run's
   *   notifications (the app's integrations); the orchestrator itself sends nothing
   * @param {(o: { run: object, step: object, worktree: object }) => Promise<{ state: "pass" } | { state: "wait", reason: string, retryMs?: number }
   *   | { state: "red", reason: string, failing?: object[], prompt?: string } | { state: "fail", reason: string }>} [options.ciGate]
   *   asked before a merge step merges (the app's CI gate): "wait" holds the merge, "red" stops it or, with the
   *   merge's `fix`, sends the failure back to that step; the orchestrator itself reads no CI
   * @param {{ afterPerform?: (row: object, result: object) => unknown }} [options.faults] for tests:
   *   awaited between performing an effect and recording it, to freeze a worker there
   */
  constructor({
    store,
    runner = null,
    clock = systemClock,
    verify = verifyRepo,
    testTrust = null,
    agents = knownAgents(),
    policyOf = policyFor,
    accountOf = agentFamily,
    limits = {},
    planLimits = null,
    silenceMs = 10 * 60_000,
    wake = {},
    backoff = {},
    leaseMs = 60_000,
    strikes = 3,
    tickMs = 1_000,
    worktrees = null,
    canStart = () => true,
    notifier = null,
    ciGate = null,
    faults = {},
    log = () => {},
  } = {}) {
    super();
    if (!store) throw new Error("the orchestrator needs the store");
    this.store = store;
    this.runner = runner;
    this.clock = clock;
    this.verify = verify;
    this.testTrust = testTrust;
    this.agents = agents;
    // Which agents may run with no one at the keyboard (agent-policy.mjs).
    this.policyOf = policyOf;
    this.accountOf = accountOf;
    this.limits = { agents: { default: 2, ...limits.agents }, accounts: { default: 3, ...limits.accounts } };
    // The agents' plan limits, as they report them (the engine's PlanLimits):
    // `pausedFor(agent)` → { kind, until, reason } while an agent's steps wait.
    this.planLimits = planLimits;
    this.silenceMs = silenceMs;
    this.wakeMax = wake.max ?? 2;
    this.wakeStaggerMs = wake.staggerMs ?? 5_000;
    this.backoff = { baseMs: 1_000, capMs: 30_000, tries: 5, ...backoff };
    this.leaseMs = leaseMs;
    this.maxStrikes = strikes;
    this.tickMs = tickMs;
    this.worktrees = worktrees;
    this.canStart = canStart;
    this.notifier = notifier;
    this.ciGate = ciGate;
    this.faults = faults;
    this.log = log;
    this.owner = `orchestrator-${randomBytes(6).toString("hex")}`;

    this.live = new Map(); // attempt id → { handle, generation, cwd, lastEvent, nudgedAt, written, turnEnded }
    this.inflight = new Map(); // outbox id → promise
    this.wakeQueue = []; // run ids with lost attempts, oldest first
    this.waking = new Map(); // run id → the attempt ids its wake-up created
    this.nextWakeAt = 0;
    this.version = 0; // bumped on every commit
    this.stopped = true;
    this.timer = null;
    this.kickScheduled = false;
    this.effects = EFFECTS;
  }

  // ── Plumbing ───────────────────────────────────────────────────────

  now() {
    return this.clock.now();
  }

  sql(text) {
    return this.store.sql(text);
  }

  /** One transaction; the caller's changes, effects and events commit together. */
  tx(fn) {
    const result = this.store.transaction(fn);
    this.version++;
    this.changedSoon();
    return result;
  }

  changedSoon() {
    if (this.changePending) return;
    this.changePending = true;
    queueMicrotask(() => {
      this.changePending = false;
      // Once stopped the store may be closing; nobody should come and look.
      if (!this.stopped) this.emit("change");
    });
  }

  /** Append an event to the store's log, in the transaction the caller is in. */
  event(kind, runId, payload = {}) {
    this.store.appendEvent({ kind, taskId: runId, payload, ts: iso(this.now()) });
  }

  /** Line up a side effect; a second one with the same key is the same effect. */
  enqueue(kind, payload, key, runId = null) {
    this.sql(
      `INSERT INTO outbox (run_id, kind, payload, idempotency_key, next_try_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING`,
    ).run(runId, kind, JSON.stringify(payload), key, iso(this.now()), iso(this.now()));
  }

  safely(what, fn) {
    try {
      return fn();
    } catch (err) {
      this.log(`orchestrator: ${what}: ${err.message}`);
      return undefined;
    }
  }

  run(id) {
    return runOf(this.sql("SELECT * FROM runs WHERE id = ?").get(id));
  }

  step(id) {
    return stepOf(this.sql("SELECT * FROM steps WHERE id = ?").get(id));
  }

  stepNamed(runId, name) {
    return stepOf(this.sql("SELECT * FROM steps WHERE run_id = ? AND name = ?").get(runId, name));
  }

  steps(runId) {
    return this.sql("SELECT * FROM steps WHERE run_id = ? ORDER BY ord").all(runId).map(stepOf);
  }

  attempt(id) {
    return attemptOf(this.sql("SELECT * FROM attempts WHERE id = ?").get(id));
  }

  currentAttempt(step) {
    return attemptOf(this.sql("SELECT * FROM attempts WHERE step_id = ? AND generation = ?").get(step.id, step.generation));
  }

  receipt(requestId) {
    const row = this.sql("SELECT * FROM receipts WHERE request_id = ?").get(requestId);
    return row ? { scope: row.scope, result: json(row.result, {}) } : null;
  }

  // ── Workflows ──────────────────────────────────────────────────────

  /** Store a definition; the same one again is the same version. */
  register(workflow, { source = null } = {}) {
    const digest = digestOf(workflow);
    return this.tx(() => {
      const found = this.sql("SELECT id, version FROM workflows WHERE name = ? AND digest = ?").get(workflow.name, digest);
      if (found) return { id: found.id, name: workflow.name, version: found.version, added: false };
      const version = this.sql("SELECT coalesce(max(version), 0) + 1 AS v FROM workflows WHERE name = ?").get(workflow.name).v;
      const { id } = this.sql(
        "INSERT INTO workflows (name, version, digest, source, definition, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
      ).get(workflow.name, version, digest, source, JSON.stringify(workflow), iso(this.now()));
      this.event("workflow.registered", null, { workflow: workflow.name, version, source });
      return { id, name: workflow.name, version, added: true };
    });
  }

  /** Read a repo's `.sochen/workflows/*.yaml` and register each good one. */
  async loadRepo(repo) {
    const { workflows, errors } = await loadWorkflows(repo, { agents: this.agents, policyOf: this.policyOf });
    const loaded = workflows.map(({ file, workflow }) => ({
      ...this.register(workflow, { source: file }),
      description: workflow.description,
      inputs: workflow.inputs,
      file,
    }));
    return { workflows: loaded, errors };
  }

  workflow(nameOrId) {
    const row = typeof nameOrId === "number"
      ? this.sql("SELECT * FROM workflows WHERE id = ?").get(nameOrId)
      : this.sql("SELECT * FROM workflows WHERE name = ? ORDER BY version DESC LIMIT 1").get(nameOrId);
    return row ? { id: row.id, name: row.name, version: row.version, source: row.source, definition: json(row.definition) } : null;
  }

  // ── Requests from the person (each carries an optional request id) ──

  /** Queue a run of a workflow's latest version. Returns its id. */
  startRun({ workflow, repo, inputs = {}, source = null, title = null, requestId = null }) {
    if (!repo || !existsSync(repo)) throw new Error("pick a folder that exists");
    const from = sourceOf(source);
    const id = this.tx(() => {
      if (requestId) {
        const done = this.receipt(requestId);
        if (done) return done.result.runId;
      }
      const wf = this.workflow(workflow);
      if (!wf) throw new Error(`there is no workflow "${workflow}"; is it in .sochen/workflows?`);
      const def = wf.definition;
      // Checked again here, not only where the file is read: a definition
      // stored before a policy changed must not start an agent it forbids.
      for (const step of def.steps) {
        const refusal = step.agent ? automationRefusal(step.agent, `step "${step.id}"`, this.policyOf) : null;
        if (refusal) throw new Error(`workflow "${def.name}" cannot run: ${refusal}`);
      }
      const values = {};
      for (const key of Object.keys(inputs)) {
        if (!Object.hasOwn(def.inputs, key)) throw new Error(`workflow "${def.name}" takes no input "${key}"`);
      }
      for (const [key, input] of Object.entries(def.inputs)) {
        const value = inputs[key] ?? input.default ?? "";
        if (input.required && !String(value).trim()) throw new Error(`workflow "${def.name}" needs its "${key}" input`);
        values[key] = String(value);
      }
      // Where the run came from (an issue, an error, a ticket), for "notify: to: source".
      if (from) values[SOURCE_KEY] = JSON.stringify(from);
      if (typeof title === "string" && title.trim()) values[TITLE_KEY] = title.trim().slice(0, 300);
      const runId = `run-${randomBytes(6).toString("hex")}`;
      const at = iso(this.now());
      this.sql(
        `INSERT INTO runs (id, workflow_id, repo, inputs, wall_ms, max_attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(runId, wf.id, repo, JSON.stringify(values), def.budget.timeMs, def.budget.attempts, at, at);
      def.steps.forEach((step, i) => {
        const { id: name, kind, needs, ...spec } = step;
        this.sql("INSERT INTO steps (run_id, name, kind, spec, needs, ord, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
          runId, name, kind, JSON.stringify(spec), JSON.stringify(needs), i * 100, at,
        );
      });
      // The run is a task on the board: its title, its repo, and later what it needs from you.
      this.event("started", runId, { title: runTitle(values, def.name), project: repo, agent: "workflow", workflow: def.name, version: wf.version, ...(from ? { source: from } : {}) });
      if (requestId) this.sql("INSERT INTO receipts (request_id, scope, result, created_at) VALUES (?, 'run.start', ?, ?)").run(requestId, JSON.stringify({ runId }), at);
      return runId;
    });
    this.kick();
    return id;
  }

  /** Answer a person step: `approve: true|false`, or `text` for a question. */
  answer({ runId, step, approve = true, text = null, requestId = null }) {
    const type = approve === false ? "reject" : text !== null && text !== undefined ? "answer" : "approve";
    return this.mail(runId, `step:${runId}/${step}`, type, { step, text }, requestId);
  }

  cancel(runId, { requestId = null } = {}) {
    return this.mail(runId, `run:${runId}`, "cancel", {}, requestId);
  }

  /** Start a failed or canceled run again from where it stopped, with fresh strikes and budget. */
  retry(runId, { requestId = null } = {}) {
    return this.mail(runId, `run:${runId}`, "retry", {}, requestId);
  }

  /** Nudge the agent working on a step now, rather than waiting for the watchdog. */
  nudge(runId, step, { requestId = null } = {}) {
    return this.mail(runId, `step:${runId}/${step}`, "nudge", { step }, requestId);
  }

  mail(runId, to, type, body, requestId) {
    if (!this.run(runId)) throw new Error("there is no such run");
    const result = this.tx(() => {
      if (requestId) {
        const done = this.receipt(requestId);
        if (done) return { duplicate: true, ...done.result };
      }
      const { id } = this.sql(
        "INSERT INTO mailbox (run_id, to_address, type, body, request_id, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
      ).get(runId, to, type, JSON.stringify(body), requestId, iso(this.now()));
      if (requestId) this.sql("INSERT INTO receipts (request_id, scope, result, created_at) VALUES (?, 'mail', ?, ?)").run(requestId, JSON.stringify({ message: id }), iso(this.now()));
      return { message: id };
    });
    this.kick();
    return result;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────

  /** Recover from the last session, then run. */
  start() {
    this.stopped = false;
    this.recover();
    this.arm();
    this.kick();
    return this;
  }

  /**
   * Stop ticking. Agents still running stay "running" in the store: next
   * boot finds them. With `quitting` (the person quit the app), they are
   * marked as stopped on purpose, so losing them is not held against
   * their steps the way a crash is.
   */
  stop({ quitting = false } = {}) {
    if (quitting && !this.stopped) {
      this.safely("quit", () => this.tx(() => {
        this.sql("UPDATE attempts SET quit_at = ? WHERE status IN ('running', 'waiting_person')").run(iso(this.now()));
      }));
    }
    this.stopped = true;
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  arm() {
    if (this.stopped) return;
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.tick();
      this.arm();
    }, this.tickMs);
  }

  /** Something changed: look again soon, not on the next timer. */
  kick() {
    if (this.kickScheduled || this.stopped) return;
    this.kickScheduled = true;
    setImmediate(() => {
      this.kickScheduled = false;
      this.tick();
    });
  }

  /** One pass over everything there is to do. */
  tick() {
    if (this.stopped) return;
    this.safely("mail", () => this.readMail());
    this.safely("queued runs", () => this.startQueued());
    this.safely("wake", () => this.wake());
    this.safely("advance", () => this.advance());
    this.safely("watchdog", () => this.watch());
    this.safely("leases", () => this.renewLeases());
    this.safely("effects", () => this.claimEffects());
  }

  /** Resolves once nothing is in flight and a pass changes nothing. For tests and shutdown. */
  async idle({ timeoutMs = 30_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const before = this.version;
      this.tick();
      if (this.inflight.size) await Promise.allSettled([...this.inflight.values()]);
      await new Promise((resolve) => setImmediate(resolve));
      if (before === this.version && !this.inflight.size) return;
      if (Date.now() > deadline) throw new Error("the orchestrator did not settle");
    }
  }

  // ── Recovery ───────────────────────────────────────────────────────

  /**
   * Whatever was running when the last session ended is unknown now: its
   * process is gone, and whether it finished cannot be told from here.
   * That covers agents waiting on a permission too; a person step waiting
   * on its answer lost nothing and stays as it is.
   */
  recover() {
    const lost = this.tx(() => {
      const rows = this.sql(
        `SELECT a.id, a.run_id, a.quit_at, s.name, s.kind FROM attempts a JOIN steps s ON s.id = a.step_id
         WHERE a.status = 'running' OR (a.status = 'waiting_person' AND s.kind = 'agent')`,
      ).all();
      for (const row of rows) {
        this.sql("UPDATE attempts SET status = 'unknown', reason = ? WHERE id = ?").run(
          row.quit_at
            ? "Sochen Board was quit while this was running; whether it finished is not known"
            : "Sochen Board stopped while this was running; whether it finished is not known",
          row.id,
        );
        this.event("attempt.unknown", row.run_id, { step: row.name, attempt: row.id });
      }
      return rows;
    });
    if (lost.length) this.log(`orchestrator: ${lost.length} attempt(s) were cut short; their runs will resume a few at a time`);
    this.queueWakes();
    return lost.length;
  }

  /** Runs with lost attempts nobody has claimed yet, oldest first. */
  queueWakes() {
    const rows = this.sql(
      `SELECT DISTINCT r.id FROM runs r JOIN attempts a ON a.run_id = r.id
       WHERE r.status = 'running' AND a.status = 'unknown' AND a.resume_claimed_at IS NULL
       ORDER BY r.created_at, r.id`,
    ).all();
    for (const { id } of rows) if (!this.wakeQueue.includes(id) && !this.waking.has(id)) this.wakeQueue.push(id);
  }

  /** Wake queued runs: at most `wake.max` at once, `wake.staggerMs` apart. */
  wake() {
    for (const [runId, ids] of this.waking) {
      const settled = ids.every((id) => !["pending", "running"].includes(this.attempt(id)?.status));
      if (settled) this.waking.delete(runId);
    }
    while (this.wakeQueue.length && this.waking.size < this.wakeMax && this.now() >= this.nextWakeAt && this.canStart()) {
      const runId = this.wakeQueue.shift();
      const ids = this.claimResume(runId);
      if (ids === null) continue; // another orchestrator claimed it first
      this.waking.set(runId, ids);
      this.nextWakeAt = this.now() + this.wakeStaggerMs;
      this.log(`orchestrator: resuming run ${runId}`);
    }
  }

  /**
   * Claim the right to resume a run's lost attempts, in one transaction,
   * once: each lost attempt is marked claimed as its resume is created, so
   * a second claimer (or a later boot) finds nothing to do. Returns the new
   * attempts' ids, or null when there was nothing left to claim.
   */
  claimResume(runId) {
    return this.tx(() => {
      const lost = this.sql(
        `SELECT a.* FROM attempts a JOIN runs r ON r.id = a.run_id
         WHERE a.run_id = ? AND r.status = 'running' AND a.status = 'unknown' AND a.resume_claimed_at IS NULL
         ORDER BY a.id`,
      ).all(runId).map(attemptOf);
      if (!lost.length) return null;
      const created = [];
      for (const a of lost) {
        const claimed = this.sql("UPDATE attempts SET resume_claimed_at = ? WHERE id = ? AND resume_claimed_at IS NULL").run(iso(this.now()), a.id);
        if (!claimed.changes) continue;
        const step = this.step(a.stepId);
        if (step.generation !== a.generation || TERMINAL_STEP.has(step.status)) continue;
        if (this.run(runId).status !== "running") break;
        // A crash that keeps recurring must stop; the person quitting the app is not that.
        if (STRIKE_ON_LOSS.has(step.kind) && !a.quitAt && this.strike(step, "the attempt was cut short by a restart")) continue;
        const next = this.newAttempt(step, "resume", { resumeOf: a.id });
        if (next) created.push(next);
      }
      this.event("run.resumed", runId, { attempts: created });
      return created;
    });
  }

  // ── The graph ──────────────────────────────────────────────────────

  startQueued() {
    if (!this.canStart()) return;
    const queued = this.sql("SELECT id FROM runs WHERE status = 'queued' ORDER BY created_at, id").all();
    for (const { id } of queued) {
      this.tx(() => {
        const run = this.run(id);
        if (run.status !== "queued") return;
        const at = this.now();
        this.sql("UPDATE runs SET status = 'running', started_at = ?, deadline_at = ?, updated_at = ? WHERE id = ?").run(
          iso(at), iso(at + run.wallMs), iso(at), id,
        );
        this.event("run.running", id, {});
        this.enqueue("worktree.create", { runId: id }, `worktree.create:${id}`, id);
      });
    }
  }

  advance() {
    const runs = this.sql("SELECT id FROM runs WHERE status = 'running' AND worktree IS NOT NULL ORDER BY created_at").all();
    for (const { id } of runs) this.safely(`run ${id}`, () => this.advanceRun(id));
  }

  advanceRun(runId) {
    const steps = this.steps(runId);
    const byName = new Map(steps.map((s) => [s.name, s]));
    // Children of each fan-out under way, counting the ones started below.
    const busy = new Map();
    for (const s of steps) if (s.parent && ACTIVE_STEP.has(s.status)) busy.set(s.parent, (busy.get(s.parent) ?? 0) + 1);
    for (const step of steps) {
      if (this.run(runId).status !== "running") return;
      // A fan-out's children wait for their fan-out to be under way.
      if (step.parent && byName.get(step.parent)?.status !== "running") continue;
      if (step.status === "pending") {
        const needs = step.needs.map((n) => byName.get(n));
        if (needs.some((n) => !n || n.status === "failed" || n.status === "canceled")) {
          this.tx(() => this.setStep(step, "canceled", "a step it needs did not succeed"));
        } else if (needs.every((n) => n.status === "succeeded")) {
          if (step.parent) {
            const { parallel } = this.fanoutParallel(byName.get(step.parent));
            if ((busy.get(step.parent) ?? 0) >= parallel) continue;
            busy.set(step.parent, (busy.get(step.parent) ?? 0) + 1);
          }
          this.tx(() => this.newAttempt(step, "start"));
        }
      } else if (step.kind === "fanout" && step.status === "running") {
        this.settleFanout(step);
      } else if (step.kind === "wait" && step.status === "waiting" && step.wakeAt && step.wakeAt <= iso(this.now())) {
        this.tx(() => {
          const a = this.currentAttempt(step);
          if (a?.status === "running") this.succeed(a, { wokeAt: iso(this.now()) });
        });
      }
    }
    const after = this.steps(runId);
    if (this.run(runId).status === "running" && after.every((s) => TERMINAL_STEP.has(s.status))) {
      // A child that failed under a fan-out that succeeded anyway (require: any) is not the run's failure.
      const settled = new Map(after.map((s) => [s.name, s.status]));
      const failed = after.find((s) => s.status !== "succeeded" && !(s.parent && settled.get(s.parent) === "succeeded"));
      this.tx(() => this.finishRun(runId, failed ? "failed" : "succeeded", failed ? `${failed.name}: ${failed.reason ?? failed.status}` : null));
    }
  }

  /**
   * How many of a fan-out's children run at once: its own `parallel`, or,
   * unset, one at a time when its agent is on a personal plan (with a
   * note saying an API key allows more), and all of them otherwise.
   */
  fanoutParallel(fanout) {
    const spec = fanout?.spec ?? {};
    if (Number.isInteger(spec.parallel)) return { parallel: spec.parallel, note: null };
    if (spec.agent && this.policyOf(spec.agent)?.onPlan) {
      return { parallel: 1, note: `one child at a time: ${spec.agent} runs on your personal plan. Sign it in with an API key, or set parallel, to run more at once.` };
    }
    return { parallel: Infinity, note: null };
  }

  setStep(step, status, reason = null, output = undefined) {
    this.sql(
      `UPDATE steps SET status = ?, reason = ?, output = coalesce(?, output), updated_at = ? WHERE id = ?`,
    ).run(status, reason, output === undefined ? null : JSON.stringify(output), iso(this.now()), step.id);
    this.event(`step.${status}`, step.runId, { step: step.name, ...(reason ? { reason } : {}) });
  }

  /**
   * Create the next attempt at a step, with the effects that carry it out.
   * Called inside a transaction. Returns the attempt id, or null when the
   * run's attempt budget is spent (the run then fails).
   */
  newAttempt(step, cause, { resumeOf = null, output = null, budget = true } = {}) {
    const run = this.run(step.runId);
    if (run.status !== "running") return null;
    if (budget && run.attemptsUsed >= run.maxAttempts) {
      this.finishRun(run.id, "failed", `used its whole budget of ${run.maxAttempts} attempts`);
      return null;
    }
    const at = iso(this.now());
    const generation = step.generation + 1;
    const agent = step.kind === "agent" ? step.spec.agent : null;
    const { id } = this.sql(
      `INSERT INTO attempts (step_id, run_id, generation, cause, resume_of, agent, account, output, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    ).get(step.id, run.id, generation, cause, resumeOf, agent, agent ? this.accountOf(agent) : null, output ? JSON.stringify(output) : null, at);
    const waits = step.kind === "person" || step.kind === "wait";
    this.sql("UPDATE steps SET generation = ?, status = ?, reason = NULL, updated_at = ? WHERE id = ?").run(generation, waits ? "waiting" : "running", at, step.id);
    // An attempt that carries on after an agent's usage limit is not a new try: it spends none of the budget.
    if (budget) this.sql("UPDATE runs SET attempts_used = attempts_used + 1, updated_at = ? WHERE id = ?").run(at, run.id);
    this.event("attempt.created", run.id, { step: step.name, attempt: id, generation, cause });

    const key = (kind) => `${kind}:${id}`;
    switch (step.kind) {
      case "agent":
        this.enqueue("agent.start", { attemptId: id }, key("agent.start"), run.id);
        break;
      case "gate":
        this.enqueue("gate.run", { attemptId: id }, key("gate.run"), run.id);
        break;
      case "fanout":
        this.enqueue("fanout.prepare", { attemptId: id }, key("fanout.prepare"), run.id);
        break;
      case "join":
        this.enqueue("join.merge", { attemptId: id }, key("join.merge"), run.id);
        break;
      case "merge":
        this.enqueue("merge.run", { attemptId: id }, key("merge.run"), run.id);
        break;
      case "person": {
        const ask = this.render(run, step.spec.ask);
        this.sql("UPDATE attempts SET status = 'waiting_person', started_at = ?, output = ? WHERE id = ?").run(at, JSON.stringify({ ask }), id);
        // It shows in the store's "needs you" list until it is answered.
        this.event("attention", run.id, { step: step.name, reason: clip(`${step.name}: ${firstLine(ask)}`, 200) });
        break;
      }
      case "wait": {
        const wakeAt = cause === "resume" && step.wakeAt
          ? step.wakeAt
          : iso(step.spec.forMs ? this.now() + step.spec.forMs : nextTimeOfDay(this.now(), step.spec.until, step.spec.days));
        this.sql("UPDATE attempts SET status = 'running', started_at = ? WHERE id = ?").run(at, id);
        this.sql("UPDATE steps SET wake_at = ? WHERE id = ?").run(wakeAt, step.id);
        break;
      }
      default:
        throw new Error(`unknown step kind ${step.kind}`);
    }
    return id;
  }

  /** Settle an attempt as done, and its step with it. Inside a transaction. */
  succeed(a, output) {
    const at = iso(this.now());
    this.sql("UPDATE attempts SET status = 'succeeded', output = ?, finished_at = ? WHERE id = ?").run(JSON.stringify(output), at, a.id);
    this.event("attempt.succeeded", a.runId, { attempt: a.id });
    this.setStep(this.step(a.stepId), "succeeded", null, output);
  }

  /**
   * Count one strike against a step. At the limit the breaker opens: the
   * step fails for good, and true comes back. Inside a transaction.
   */
  strike(step, reason) {
    const strikes = step.strikes + 1;
    this.sql("UPDATE steps SET strikes = ? WHERE id = ?").run(strikes, step.id);
    if (strikes < this.maxStrikes) return false;
    this.stepFailed({ ...step, strikes }, `stopped after ${strikes} failed attempts (circuit breaker): ${reason}`);
    return true;
  }

  /**
   * An attempt failed. It counts a strike; with `retry`, the step gets a
   * fresh attempt unless that opened the breaker. Inside a transaction.
   */
  failAttempt(a, reason, { retry = true } = {}) {
    this.sql("UPDATE attempts SET status = 'failed', reason = ?, finished_at = ? WHERE id = ?").run(reason, iso(this.now()), a.id);
    this.event("attempt.failed", a.runId, { attempt: a.id, reason });
    if (this.live.has(a.id)) this.enqueue("agent.stop", { attemptId: a.id }, `agent.stop:${a.id}`, a.runId);
    const step = this.step(a.stepId);
    if (this.strike(step, reason)) return;
    if (!retry) return this.stepFailed(step, reason);
    this.newAttempt(this.step(a.stepId), "retry");
  }

  stepFailed(step, reason) {
    this.setStep(step, "failed", reason);
    // A fan-out child's failure is its fan-out's to judge.
    if (!step.parent) this.finishRun(step.runId, "failed", `${step.name}: ${reason}`);
  }

  /** End a run, cancelling whatever is still under way in it. Inside a transaction. */
  finishRun(runId, status, reason = null) {
    const run = this.run(runId);
    if (!run || TERMINAL_RUN.has(run.status)) return;
    const at = iso(this.now());
    this.sql("UPDATE runs SET status = ?, reason = ?, finished_at = ?, updated_at = ? WHERE id = ?").run(status, reason, at, at, runId);
    const open = this.sql("SELECT * FROM attempts WHERE run_id = ? AND status IN ('pending', 'running', 'waiting_person', 'unknown')").all(runId).map(attemptOf);
    for (const a of open) {
      this.sql("UPDATE attempts SET status = 'canceled', reason = 'the run ended', finished_at = ? WHERE id = ?").run(at, a.id);
      if (this.live.has(a.id)) this.enqueue("agent.stop", { attemptId: a.id }, `agent.stop:${a.id}`, runId);
    }
    this.sql("UPDATE steps SET status = 'canceled', reason = 'the run ended', updated_at = ? WHERE run_id = ? AND status IN ('pending', 'running', 'waiting')").run(at, runId);
    this.event(`run.${status}`, runId, reason ? { reason } : {});
    this.queueNotifications(runId, status);
    if (status === "failed") this.event("attention", runId, { reason: clip(`workflow stopped: ${reason}`, 300) });
    if (status === "canceled") this.event("closed", runId, { reason: reason ?? "canceled" });
    if (status === "succeeded") {
      const merged = this.steps(runId).some((s) => s.kind === "merge");
      if (merged) this.enqueue("worktree.remove", { runId }, `worktree.remove:${runId}`, runId);
      else {
        const gate = this.steps(runId).filter((s) => s.kind === "gate").at(-1);
        this.event("turn", runId, { verdict: gate?.output?.verdict ?? null, reply: "The workflow finished; its work is in its worktree." });
      }
    }
  }

  /**
   * The workflow's `notify` entries for the way this run ended, as effects
   * in the same transaction. Each finish of the run is its own round, so a
   * retried run that finishes again says so again, but one finish is never
   * posted twice. Inside a transaction.
   */
  queueNotifications(runId, status) {
    const run = this.run(runId);
    const notify = this.workflow(run.workflowId)?.definition?.notify ?? [];
    if (!notify.length) return;
    const round = this.sql(
      "SELECT count(*) AS n FROM events WHERE task_id = ? AND kind IN ('run.succeeded', 'run.failed', 'run.canceled')",
    ).get(runId).n;
    notify.forEach((n, index) => {
      if (!n.on.includes(status)) return;
      this.enqueue("notify.send", { runId, index, status, round }, `notify.send:${runId}:${index}:${round}`, runId);
    });
  }

  /** A fan-out is done when its children are: all of them, or any one with `require: any`. */
  settleFanout(step) {
    const children = this.steps(step.runId).filter((s) => s.parent === step.name);
    if (!children.length) return;
    const a = this.currentAttempt(step);
    if (a?.status !== "running") return;
    const failed = children.filter((c) => c.status === "failed" || c.status === "canceled");
    const done = children.filter((c) => c.status === "succeeded");
    const open = children.length - failed.length - done.length;
    if (step.spec.require !== "any" && failed.length) {
      this.tx(() => this.failAttempt(a, `${failed.length} of ${children.length} children did not succeed (${failed[0].name}: ${failed[0].reason})`, { retry: false }));
    } else if (!open) {
      if (done.length) this.tx(() => this.succeed(a, { replies: done.map((c) => c.output?.reply ?? ""), children: done.map((c) => c.name) }));
      else this.tx(() => this.failAttempt(a, "no child succeeded", { retry: false }));
    }
  }

  // ── Mail ───────────────────────────────────────────────────────────

  readMail() {
    const unread = this.sql("SELECT * FROM mailbox WHERE read_at IS NULL ORDER BY id").all();
    for (const msg of unread) {
      this.safely(`message ${msg.id}`, () => this.tx(() => {
        this.sql("UPDATE mailbox SET read_at = ? WHERE id = ?").run(iso(this.now()), msg.id);
        this.deliver({ ...msg, body: json(msg.body, {}) });
      }));
    }
  }

  deliver(msg) {
    const run = this.run(msg.run_id);
    if (!run) return;
    const ignored = (why) => this.event("mail.ignored", run.id, { type: msg.type, why });
    if (msg.type === "cancel") {
      if (TERMINAL_RUN.has(run.status)) return ignored(`the run already ${run.status}`);
      return this.finishRun(run.id, "canceled", "canceled by you");
    }
    if (msg.type === "retry") return this.retryRun(run, ignored);
    const step = this.stepNamed(run.id, msg.body.step);
    const a = step && this.currentAttempt(step);
    if (msg.type === "nudge") {
      if (!a || !this.live.has(a.id)) return ignored("no agent is working on that step");
      return this.enqueue("agent.nudge", { attemptId: a.id, generation: a.generation }, `agent.nudge:${a.id}:${msg.id}`, run.id);
    }
    if (!step || step.kind !== "person" || a?.status !== "waiting_person") return ignored("that step is not waiting for an answer");
    if (msg.type === "reject") {
      this.event("answered", run.id, { step: step.name, approved: false });
      return this.failAttempt(a, msg.body.text ? `rejected: ${msg.body.text}` : "rejected by you", { retry: false });
    }
    if (step.spec.answer === "text" && !String(msg.body.text ?? "").trim()) return ignored("this step asks for a written answer");
    this.event("answered", run.id, { step: step.name, approved: true });
    this.succeed(a, { answer: msg.body.text ?? "approved", approved: true });
  }

  /** The person's retry: the steps that stopped start again, with fresh strikes and budget. */
  retryRun(run, ignored) {
    if (run.status !== "failed" && run.status !== "canceled") return ignored(`the run is ${run.status}`);
    const at = this.now();
    this.sql(
      `UPDATE runs SET status = 'running', reason = NULL, finished_at = NULL, attempts_used = 0,
       started_at = coalesce(started_at, ?), deadline_at = ?, updated_at = ? WHERE id = ?`,
    ).run(iso(at), iso(at + run.wallMs), iso(at), run.id);
    // A fan-out's children are its own to restart, when it runs again.
    this.sql(
      "UPDATE steps SET status = 'pending', reason = NULL, strikes = 0, updated_at = ? WHERE run_id = ? AND parent IS NULL AND status IN ('failed', 'canceled')",
    ).run(iso(at), run.id);
    this.event("started", run.id, { retried: true });
    if (!run.worktree) this.enqueue("worktree.create", { runId: run.id }, `worktree.create:${run.id}:${at}`, run.id);
  }

  // ── Liveness ───────────────────────────────────────────────────────

  /** The watchdog, wall-time budgets and wait timers. */
  watch() {
    const now = this.now();
    for (const [attemptId, live] of this.live) {
      const a = this.attempt(attemptId);
      if (!a || a.generation !== live.generation || a.status !== "running" || live.turnEnded) continue;
      const step = this.step(a.stepId);
      const limit = step.spec.silenceMs ?? this.silenceMs;
      const quietSince = Math.max(live.lastEvent, live.nudgedAt ?? 0);
      if (now - quietSince < limit) continue;
      if (live.nudgedAt === null || live.nudgedAt < live.lastEvent) {
        live.nudgedAt = now;
        this.tx(() => {
          this.sql("UPDATE attempts SET nudged_at = ? WHERE id = ?").run(iso(now), a.id);
          this.event("attempt.nudged", a.runId, { step: step.name, attempt: a.id, silentMs: now - live.lastEvent });
          this.enqueue("agent.nudge", { attemptId: a.id, generation: a.generation }, `agent.nudge:${a.id}:${now}`, a.runId);
        });
      } else {
        this.tx(() => this.failAttempt(a, `no word from the agent for ${span(now - live.lastEvent)}, even after a nudge`, { retry: true }));
      }
    }
    // A run waiting for an agent's usage limit is not running out of time: its deadline moves when the wait ends.
    const late = this.sql(
      `SELECT id, wall_ms FROM runs WHERE status = 'running' AND deadline_at <= ? AND NOT EXISTS
       (SELECT 1 FROM attempts a WHERE a.run_id = runs.id AND a.status = 'pending' AND json_extract(a.output, '$.waitSince') IS NOT NULL)`,
    ).all(iso(now));
    for (const run of late) this.tx(() => this.finishRun(run.id, "failed", `ran out of time: its budget is ${span(run.wall_ms)}`));
  }

  /** Any frame from the agent: it is alive. The store hears about it at most every few seconds. */
  touch(attemptId) {
    const live = this.live.get(attemptId);
    if (!live) return;
    live.lastEvent = this.now();
    if (live.lastEvent - live.written < 5_000) return;
    live.written = live.lastEvent;
    this.safely("touch", () => this.sql("UPDATE attempts SET last_event_at = ? WHERE id = ?").run(iso(live.lastEvent), attemptId));
  }

  /** Whether this agent attempt may start now, under the per-agent and per-account limits. */
  withinLimits(a) {
    const count = (column, value) =>
      this.sql(`SELECT count(*) AS n FROM attempts WHERE ${column} = ? AND status IN ('running', 'waiting_person') AND id != ?`).get(value, a.id).n;
    const agentLimit = this.limits.agents[a.agent] ?? this.limits.agents.default;
    const accountLimit = this.limits.accounts[a.account] ?? this.limits.accounts.default;
    return count("agent", a.agent) < agentLimit && count("account", a.account) < accountLimit;
  }

  /**
   * Run `fn` in a transaction only if `attemptId` is still its step's
   * current attempt, at `generation`, in one of `statuses`. Anything else
   * is a stale worker reporting: it is refused, and the refusal recorded.
   */
  fenced(attemptId, generation, statuses, fn) {
    return this.tx(() => {
      const row = this.sql(
        "SELECT a.*, s.generation AS current, s.name AS step_name FROM attempts a JOIN steps s ON s.id = a.step_id WHERE a.id = ?",
      ).get(attemptId);
      if (!row) return false;
      if (row.generation !== generation || row.current !== generation || !statuses.includes(row.status)) {
        this.event("attempt.fenced", row.run_id, { step: row.step_name, attempt: attemptId, generation, current: row.current, status: row.status });
        return false;
      }
      fn(attemptOf(row));
      return true;
    });
  }

  // ── Agents ─────────────────────────────────────────────────────────

  /** Start the agent for an attempt already marked running. */
  launch(a, step, run, cwd, prompt, resume) {
    const generation = a.generation;
    const live = { handle: null, generation, cwd, lastEvent: this.now(), nudgedAt: null, written: this.now(), turnEnded: false };
    this.live.set(a.id, live);
    // A report can arrive any time, from a worker long superseded; it is
    // fenced, and never throws back into the agent's session. Once stopped
    // (the app is quitting and closing its sessions), reports are not
    // listened to: the next boot finds the attempt and calls it unknown.
    const guard = (fn) => (...args) => {
      if (!this.stopped) this.safely(`attempt ${a.id}`, () => fn(...args));
    };
    const hooks = {
      event: guard(() => this.touch(a.id)),
      session: guard((id) => this.fenced(a.id, generation, ["running", "waiting_person"], () => {
        this.sql("UPDATE attempts SET session = ? WHERE id = ?").run(id, a.id);
      })),
      blocked: guard((on, detail) => this.fenced(a.id, generation, [on ? "running" : "waiting_person"], () => {
        this.sql("UPDATE attempts SET status = ? WHERE id = ?").run(on ? "waiting_person" : "running", a.id);
        if (on) this.event("attention", run.id, { step: step.name, reason: clip(`${step.name}: the agent asks to ${detail?.title ?? "go ahead"}`, 200) });
        else this.event("answered", run.id, { step: step.name });
        live.lastEvent = this.now(); // waiting on a person is not silence
      })),
      turn: guard((result) => this.turnEnded(a.id, generation, result)),
      exit: guard((message) => {
        this.fenced(a.id, generation, ["running", "waiting_person"], (current) => {
          this.failAttempt(current, `the agent stopped: ${message}`, { retry: true });
        });
        this.kick();
      }),
    };
    const workflow = this.workflow(run.workflowId)?.name ?? "workflow";
    // The agent's task is named for the work; where it sits in the workflow travels beside it.
    const top = this.steps(run.id).filter((s) => !s.parent);
    const at = top.findIndex((s) => s.id === (step.parent ? this.stepNamed(run.id, step.parent)?.id : step.id));
    // Every launch, first or a retry, restart or resume, is automation.
    const refusal = automationRefusal(step.spec.agent, `step "${step.name}"`, this.policyOf);
    if (refusal) {
      this.live.delete(a.id);
      this.fenced(a.id, generation, ["running"], (current) => this.failAttempt(current, refusal, { retry: false }));
      return;
    }
    try {
      live.handle = this.runner.start({
        key: `${run.id}-a${a.id}`,
        name: runTitle(run.inputs, workflow),
        step: { runId: run.id, workflow, step: step.name, index: at + 1, total: top.length, repo: run.repo },
        agent: step.spec.agent,
        cwd,
        prompt,
        permission: step.spec.permission ?? "ask",
        resume,
        by: "workflow",
        // Every attempt at a step is the same task: a fresh agent on a retry
        // or a resume picks up what context help kept from the one before.
        handoff: `run-${run.id}-step-${step.id}`,
      }, hooks);
    } catch (err) {
      this.live.delete(a.id);
      this.fenced(a.id, generation, ["running"], (current) => this.failAttempt(current, `the agent could not start: ${err.message}`, { retry: false }));
    }
  }

  /** A turn ended. Done turns are checkpointed before the step counts as done. */
  turnEnded(attemptId, generation, { stopReason, reply = null, error = null, limit = null, throttled = false }) {
    const live = this.live.get(attemptId);
    this.fenced(attemptId, generation, ["running", "waiting_person"], (a) => {
      if (limit && stopReason !== "end_turn" && stopReason !== "cancelled") {
        this.limitReached(a, limit);
      } else if (throttled && stopReason !== "end_turn" && stopReason !== "cancelled") {
        this.throttled(a, error);
      } else if (stopReason === "end_turn") {
        if (live) live.turnEnded = true;
        this.sql("UPDATE attempts SET status = 'running', output = ? WHERE id = ?").run(JSON.stringify({ reply }), a.id);
        this.event("attempt.turn", a.runId, { step: this.step(a.stepId).name, attempt: a.id, ...(reply ? { reply: clip(reply, 4_000) } : {}) });
        this.enqueue("checkpoint.save", { attemptId: a.id, generation }, `checkpoint.save:${a.id}`, a.runId);
      } else if (stopReason === "cancelled") {
        this.failAttempt(a, "the turn was stopped", { retry: false });
      } else {
        this.failAttempt(a, `the turn ended with ${error ? `an error: ${error}` : stopReason ?? "an error"}`, { retry: true });
      }
    });
    this.kick();
  }

  /**
   * The agent said its usage limit was reached. That is not the step's
   * failure: no strike, no attempt from the budget. The step carries on in
   * the same conversation once the limit resets (agent.start waits while
   * the agent is paused). A reset the agent did not name, or one that is
   * already past, is waited on with a growing gap (15 minutes, doubling,
   * at most 6 hours), so a limit never turns into a quick loop of launches.
   * Inside a transaction.
   */
  limitReached(a, limit) {
    const now = this.now();
    const reset = limit.resetsAt ? Date.parse(limit.resetsAt) : null;
    const reason = `the agent reached a usage limit${reset ? `; it resets at ${whenText(iso(reset), now)}` : ", and did not say when it resets"}`;
    this.sql("UPDATE attempts SET status = 'failed', reason = ?, finished_at = ? WHERE id = ?").run(reason, iso(now), a.id);
    this.event("attempt.limited", a.runId, { attempt: a.id, window: limit.window ?? null, resetsAt: limit.resetsAt ?? null, source: limit.source ?? null });
    if (this.live.has(a.id)) this.enqueue("agent.stop", { attemptId: a.id }, `agent.stop:${a.id}`, a.runId);
    const tries = a.output?.limit ? (a.output.limitTries ?? 1) : 0;
    const since = a.output?.limit ? (a.output.limitSince ?? iso(now)) : iso(now);
    const trusted = reset && reset > now + 60_000 && tries === 0;
    // Without a reset it named, the step does not wait on forever: past a day, the person decides.
    if (!trusted && now - Date.parse(since) >= LIMIT_GIVE_UP_MS) {
      return this.stepFailed(this.step(a.stepId), `the agent kept reaching a usage limit for ${span(now - Date.parse(since))} without naming a time it resets; retry the run once it has`);
    }
    const notBefore = trusted ? reset : Math.max(reset ?? 0, now + Math.min(LIMIT_BACKOFF_MS * 2 ** tries, LIMIT_BACKOFF_CAP_MS));
    this.newAttempt(this.step(a.stepId), "resume", { output: { limit: { window: limit.window ?? null, resetsAt: limit.resetsAt ?? null }, limitTries: tries + 1, limitSince: since, notBefore: iso(notBefore), ...(trusted ? {} : { retry: true }) }, budget: false });
  }

  /**
   * A short-lived throttle (a 429, a quota per minute), not the plan's
   * limit: the step goes on in the same conversation after a minute,
   * doubling, with no strike; after THROTTLE_TRIES in a row it counts as
   * a failed attempt like any other. Inside a transaction.
   */
  throttled(a, error) {
    const tries = a.output?.throttle ? (a.output.throttleTries ?? 1) : 0;
    if (tries >= THROTTLE_TRIES) return this.failAttempt(a, `rate limited ${tries + 1} times in a row: ${error ?? "a throttle"}`, { retry: true });
    const now = this.now();
    this.sql("UPDATE attempts SET status = 'failed', reason = ?, finished_at = ? WHERE id = ?").run(`rate limited for a moment (not the plan's limit)${error ? `: ${clip(String(error), 200)}` : ""}`, iso(now), a.id);
    this.event("attempt.throttled", a.runId, { attempt: a.id, tries: tries + 1 });
    if (this.live.has(a.id)) this.enqueue("agent.stop", { attemptId: a.id }, `agent.stop:${a.id}`, a.runId);
    const notBefore = now + Math.min(THROTTLE_BACKOFF_MS * 2 ** tries, 30 * 60_000);
    this.newAttempt(this.step(a.stepId), "resume", { output: { throttle: true, throttleTries: tries + 1, notBefore: iso(notBefore), retry: true }, budget: false });
  }

  /**
   * An agent step waits while its agent is paused (a limit it reported, or
   * the person's cap), or until its own `notBefore`. The step says why.
   * The run's time budget does not run while it waits: the first look
   * notes when the wait began and how much time the run had left, and
   * when the step starts the run's deadline is set to at least that much
   * from then. So a wait counts once, however often the step looks again,
   * and fan-out children waiting side by side do not add up. A wait for
   * a limit with no reset time ends with the person after a day.
   */
  waitForAgent({ a, step, run }, pause) {
    const now = this.now();
    const until = pause.until ? Date.parse(pause.until) : null;
    const since = a.output?.waitSince ? Date.parse(a.output.waitSince) : now;
    if (!until && now - since >= LIMIT_GIVE_UP_MS) {
      this.tx(() => {
        this.sql("UPDATE attempts SET status = 'failed', reason = ?, finished_at = ? WHERE id = ?").run(`paused: ${pause.reason}`, iso(now), a.id);
        this.stepFailed(this.step(step.id), `waited ${span(now - since)} for the agent's usage limit, which did not say when it resets; retry the run once it has`);
      });
      return { skipped: true };
    }
    // Until the reset (and a few seconds, so the vendor's clock has turned too); a day at most at a time.
    // Unknown: a look every quarter of an hour at what is known here, which asks the agent nothing.
    const wait = until ? Math.min(Math.max(until - now + 5_000, 1_000), 86_400_000) : LIMIT_RECHECK_MS;
    const reason = `paused: ${pause.reason}`;
    this.tx(() => {
      if (step.reason !== reason) {
        this.sql("UPDATE steps SET reason = ?, updated_at = ? WHERE id = ?").run(reason, iso(now), step.id);
        this.event("step.paused", run.id, { step: step.name, agent: a.agent, kind: pause.kind, until: pause.until ?? null, retry: Boolean(a.output?.retry), reason: pause.reason });
      }
      if (!a.output?.waitSince) {
        const left = run.deadlineAt ? Math.max(0, Date.parse(run.deadlineAt) - now) : null;
        this.sql("UPDATE attempts SET output = ? WHERE id = ?").run(JSON.stringify({ ...(a.output ?? {}), waitSince: iso(now), ...(left === null ? {} : { timeLeftMs: left }) }), a.id);
      }
    });
    return { defer: wait };
  }

  /** The wait is over: the run gets back the time it had left when the wait began. Inside a transaction. */
  endWait(a, run) {
    if (!a.output?.waitSince) return;
    const { waitSince, timeLeftMs, ...rest } = a.output;
    if (typeof timeLeftMs === "number" && run.deadlineAt) {
      const back = this.now() + timeLeftMs;
      if (back > Date.parse(run.deadlineAt)) this.sql("UPDATE runs SET deadline_at = ? WHERE id = ?").run(iso(back), run.id);
    }
    this.sql("UPDATE attempts SET output = ? WHERE id = ?").run(JSON.stringify(rest), a.id);
    a.output = rest;
  }

  /**
   * The agents' limits changed (a reset, the person's Resume now, a new
   * cap): steps waiting for one look again now rather than at their next
   * planned look. A step whose own `notBefore` is still ahead waits on.
   * Looking again moves no deadline.
   */
  limitsChanged() {
    if (this.stopped) return;
    this.safely("limits changed", () => this.tx(() => {
      this.sql("UPDATE outbox SET next_try_at = ? WHERE status = 'pending' AND kind = 'agent.start' AND next_try_at > ?").run(iso(this.now()), iso(this.now()));
    }));
    this.kick();
  }

  /** Why an agent step may not start now for its agent's limits, or null. */
  agentPause(a) {
    if (a.output?.notBefore && Date.parse(a.output.notBefore) > this.now()) {
      const at = whenText(a.output.notBefore, this.now());
      if (a.output.throttle) return { kind: "throttle", until: a.output.notBefore, reason: `the agent was rate limited for a moment; retrying at ${at}` };
      const limit = a.output.limit ?? {};
      return { kind: "limit", until: a.output.notBefore, reason: a.output.retry ? `the agent reached a usage limit; retrying at ${at}${limit.resetsAt ? " (it hit the limit again after its reset)" : " (no reset time from the agent)"}` : `the agent reached a usage limit; it resets at ${at}` };
    }
    return this.planLimits?.pausedFor?.(a.agent) ?? null;
  }

  stopLive(attemptId) {
    const live = this.live.get(attemptId);
    if (!live) return;
    this.live.delete(attemptId);
    try {
      live.handle?.stop();
    } catch (err) {
      this.log(`orchestrator: stopping attempt ${attemptId}: ${err.message}`);
    }
  }

  /** The prompt an attempt sends: the step's, with what it needs to know about why it is running. */
  promptFor(run, step, a) {
    const task = this.render(run, step.spec.prompt, { item: step.spec.item });
    if (a.cause === "resume" && a.output?.limit) return `${LIMIT_PROMPT}\n\nThe task:\n${task}`;
    if (a.cause === "resume" && a.output?.throttle) return `${THROTTLE_PROMPT}\n\nThe task:\n${task}`;
    if (a.cause === "resume") return `${RESUME_PROMPT}\n\nThe task:\n${task}`;
    if (a.cause === "retry") {
      const before = attemptOf(this.sql("SELECT * FROM attempts WHERE step_id = ? AND generation = ?").get(step.id, a.generation - 1));
      return `${task}\n\n(An earlier attempt at this did not finish: ${before?.reason ?? "it stopped"}. The worktree has been put back to the last checkpoint.)`;
    }
    if (a.cause === "fix") {
      const failure = a.output?.failure ?? {};
      // CI's failure comes already fenced: its log is someone else's text.
      if (failure.source === "ci" && failure.prompt) return `${failure.prompt}\n\nThe task was:\n${task}`;
      return [
        `The repo's own tests are failing after your change (${failure.reason ?? "red"}). Fix the code so they pass; do not change or skip the tests to make them pass.`,
        failure.tail ? `The end of the test output:\n\`\`\`\n${failure.tail}\n\`\`\`` : null,
        `The task was:\n${task}`,
      ].filter(Boolean).join("\n\n");
    }
    return task;
  }

  /** Fill in `{{inputs.x}}`, `{{steps.id.field}}` and `{{item}}`. */
  render(run, text, extra = {}) {
    return String(text ?? "").replace(PLACEHOLDER, (whole, expr) => {
      const [head, name, field] = expr.split(".");
      if (head === "inputs") return run.inputs[name] ?? "";
      if (head === "item") return extra.item ?? "";
      if (head === "steps") {
        const value = this.stepNamed(run.id, name)?.output?.[field];
        if (Array.isArray(value)) return value.join("\n\n---\n\n");
        return value === undefined || value === null ? "" : String(value);
      }
      return whole;
    });
  }

  /** The folder a step works in: its own worktree (a fan-out child), else the run's. */
  cwdOf(run, step) {
    return (step.worktree ?? run.worktree).path;
  }

  /**
   * Make a worktree, or finish the one an interrupted call started: the
   * folder may already be there, or only its branch.
   */
  async ensureWorktree({ cwd, id }) {
    const root = this.worktrees ?? worktreeRoot();
    const path = join(root, id);
    const branch = `sochen/${id}`;
    const repo = await repoRoot(cwd);
    if (!repo) throw new PermanentError(`${cwd} is not a git repo, so a run cannot have a worktree there`);
    const made = async () => ({ repo, path, branch, base: await git(repo, ["merge-base", "HEAD", branch]) });
    if (existsSync(path) && (await git(path, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => null)) === branch) return made();
    const branchExists = await git(repo, ["rev-parse", "-q", "--verify", `refs/heads/${branch}`]).then(() => true, () => false);
    if (!branchExists) return createWorktree({ cwd, id, root });
    await mkdir(root, { recursive: true });
    await onWorktrees(repo, async () => {
      await git(repo, ["worktree", "prune"]).catch(() => {});
      await git(repo, ["worktree", "add", path, branch]);
    });
    await linkDependencies(repo, path);
    return made();
  }

  /** Save a checkpoint of a step's folder, numbered after its last one. */
  async capture(run, step, a, cwd, label) {
    const seq = this.sql("SELECT coalesce(max(seq) + 1, 0) AS n FROM checkpoints WHERE run_id = ? AND step = ?").get(run.id, step.name).n;
    const saved = await saveCheckpoint(cwd, checkpointRef(run.id, step.name, seq), { message: `${step.name}: ${label}` });
    this.tx(() => this.recordCheckpoint(run, step, a, seq, label, saved));
    return { seq, ...saved };
  }

  recordCheckpoint(run, step, a, seq, label, saved) {
    this.sql(
      `INSERT INTO checkpoints (run_id, step, attempt_id, seq, label, ref, commit_sha, tree_sha, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (run_id, step, seq) DO UPDATE SET commit_sha = excluded.commit_sha, tree_sha = excluded.tree_sha`,
    ).run(run.id, step.name, a?.id ?? null, seq, label, saved.ref, saved.commit, saved.tree, iso(this.now()));
    this.event("checkpoint", run.id, { step: step.name, seq, ref: saved.ref, tree: saved.tree });
  }

  checkpoints(runId, step = null) {
    return this.sql(`SELECT * FROM checkpoints WHERE run_id = ? ${step ? "AND step = ?" : ""} ORDER BY step, seq`)
      .all(...(step ? [runId, step] : [runId]))
      .map((r) => ({ step: r.step, seq: r.seq, label: r.label, ref: r.ref, commit: r.commit_sha, tree: r.tree_sha, createdAt: r.created_at }));
  }

  /**
   * Put a step's folder back to one of its checkpoints (the latest when
   * `seq` is not given). The state it replaces is saved as a checkpoint
   * first, so a rollback can itself be undone. Refused while an agent is
   * working there, and on anything but a run's own worktree.
   */
  async rollback(runId, stepName, { seq = null } = {}) {
    const run = this.run(runId);
    const step = run && this.stepNamed(runId, stepName);
    if (!step) throw new Error("there is no such step");
    const cwd = run.worktree && this.cwdOf(run, step);
    if (!cwd || !existsSync(cwd)) throw new Error("the run's worktree is gone");
    if (cwd === run.repo) throw new Error("refusing to restore files in your own checkout");
    const busy = this.sql(
      "SELECT count(*) AS n FROM attempts a JOIN steps s ON s.id = a.step_id WHERE a.run_id = ? AND a.status IN ('running', 'waiting_person') AND s.kind IN ('agent', 'gate', 'join', 'merge')",
    ).get(runId).n;
    if (busy) throw new Error("wait until nothing is working in this run's worktree");
    const target = this.checkpoints(runId, stepName).filter((c) => seq === null || c.seq === seq).at(-1);
    if (!target) throw new Error(`step "${stepName}" has no checkpoint${seq === null ? "" : ` ${seq}`}`);
    const saved = await this.capture(run, step, null, cwd, `before rolling back to ${target.seq}`);
    await restoreCheckpoint(cwd, target.commit);
    this.tx(() => this.event("step.rolled-back", runId, { step: stepName, to: target.seq, saved: saved.seq }));
    return { restored: target, saved };
  }

  // ── Effects ────────────────────────────────────────────────────────

  claimEffects() {
    const now = iso(this.now());
    const due = this.sql(
      `SELECT id FROM outbox WHERE (status = 'pending' AND next_try_at <= ?) OR (status = 'leased' AND lease_until <= ?)
       ORDER BY id LIMIT 50`,
    ).all(now, now);
    for (const { id } of due) {
      if (this.inflight.has(id)) continue;
      const row = this.tx(() =>
        this.sql(
          `UPDATE outbox SET status = 'leased', lease_owner = ?, lease_until = ?, tries = tries + 1
           WHERE id = ? AND ((status = 'pending' AND next_try_at <= ?) OR (status = 'leased' AND lease_until <= ?))
           RETURNING *`,
        ).get(this.owner, iso(this.now() + this.leaseMs), id, now, now),
      );
      if (!row) continue;
      const done = this.perform(row).finally(() => {
        this.inflight.delete(id);
        this.kick();
      });
      this.inflight.set(id, done);
    }
  }

  /** Keep the leases of effects still being performed here. */
  renewLeases() {
    if (!this.inflight.size) return;
    this.sql(
      `UPDATE outbox SET lease_until = ? WHERE status = 'leased' AND lease_owner = ? AND id IN (SELECT value FROM json_each(?))`,
    ).run(iso(this.now() + this.leaseMs), this.owner, JSON.stringify([...this.inflight.keys()]));
  }

  backoffMs(tries) {
    return Math.min(this.backoff.capMs, this.backoff.baseMs * 2 ** (tries - 1));
  }

  async perform(row) {
    const handler = this.effects[row.kind];
    const payload = json(row.payload, {});
    let result;
    try {
      if (!handler) throw new PermanentError(`unknown effect ${row.kind}`);
      // Done before, and cut short before it could be marked so.
      result = this.receipt(row.idempotency_key) ? { already: true } : ((await handler.perform.call(this, payload, row)) ?? {});
      await this.faults.afterPerform?.(row, result);
    } catch (err) {
      if (!this.stopped) this.safely(`effect ${row.kind} failed`, () => this.effectFailed(row, payload, err));
      return;
    }
    // A stopped orchestrator settles nothing; the lease runs out and the
    // next one performs it again.
    if (this.stopped) return;
    if (result.defer) {
      this.tx(() => this.sql(
        `UPDATE outbox SET status = 'pending', tries = tries - 1, lease_owner = NULL, lease_until = NULL, next_try_at = ?
         WHERE id = ? AND lease_owner = ?`,
      ).run(iso(this.now() + result.defer), row.id, this.owner));
      return;
    }
    this.safely(`effect ${row.kind}`, () => this.tx(() => {
      const done = this.sql(
        `UPDATE outbox SET status = 'done', done_at = ?, lease_owner = NULL, lease_until = NULL, last_error = NULL
         WHERE id = ? AND lease_owner = ? AND status = 'leased'`,
      ).run(iso(this.now()), row.id, this.owner);
      if (!done.changes) return; // the lease was lost; whoever holds it now settles it
      this.sql("INSERT OR IGNORE INTO receipts (request_id, scope, result, created_at) VALUES (?, ?, ?, ?)").run(
        row.idempotency_key, `effect:${row.kind}`, JSON.stringify(result.receipt ?? {}), iso(this.now()),
      );
      if (!result.already && !result.skipped) handler.apply?.call(this, payload, result, row);
    }));
    this.safely(`after ${row.kind}`, () => result.after?.());
  }

  effectFailed(row, payload, err) {
    const final = Boolean(err?.permanent) || row.tries >= this.backoff.tries;
    const message = String(err?.message ?? err);
    this.tx(() => {
      if (final) {
        const changed = this.sql(
          "UPDATE outbox SET status = 'failed', last_error = ?, lease_owner = NULL, lease_until = NULL WHERE id = ? AND lease_owner = ?",
        ).run(message, row.id, this.owner);
        if (!changed.changes) return;
        this.event("effect.failed", row.run_id, { effect: row.kind, tries: row.tries, error: message });
        this.effects[row.kind]?.fail?.call(this, payload, err, row);
      } else {
        this.sql(
          `UPDATE outbox SET status = 'pending', last_error = ?, lease_owner = NULL, lease_until = NULL, next_try_at = ?
           WHERE id = ? AND lease_owner = ?`,
        ).run(message, iso(this.now() + this.backoffMs(row.tries)), row.id, this.owner);
      }
    });
  }

  /** An effect for an attempt gave up: the attempt fails, and is retried unless nothing would change. */
  effectGaveUp({ attemptId }, err) {
    const a = this.attempt(attemptId);
    if (!a || !["pending", "running"].includes(a.status)) return;
    const step = this.step(a.stepId);
    if (step.generation !== a.generation) return;
    this.failAttempt(a, String(err?.message ?? err), { retry: !err?.permanent });
  }

  /** Load an attempt for its effect: null unless it is current and in one of `statuses`. */
  current(attemptId, statuses = ["pending"]) {
    const a = this.attempt(attemptId);
    if (!a || !statuses.includes(a.status)) return null;
    const step = this.step(a.stepId);
    if (step.generation !== a.generation) return null;
    const run = this.run(a.runId);
    if (run.status !== "running") return null;
    return { a, step, run };
  }

  /**
   * Load an attempt for an effect that marks it running itself, then does
   * work that can fail and be retried: on a retry the attempt is already
   * running, and it carries on. Null when the attempt is not current.
   */
  started(attemptId) {
    const found = this.current(attemptId, ["pending", "running"]);
    if (!found) return null;
    if (found.a.status === "pending" && !this.begin(found.a)) return null;
    return found;
  }

  /**
   * Mark an attempt running; false when it was no longer pending, or (with
   * `limited`) when its agent or account has no free slot. The check and
   * the claim are one transaction, so two starts cannot both take the last
   * slot.
   */
  begin(a, { limited = false } = {}) {
    let full = false;
    const started = this.fenced(a.id, a.generation, ["pending"], () => {
      if (limited && !this.withinLimits(a)) {
        full = true;
        return;
      }
      this.sql("UPDATE attempts SET status = 'running', started_at = ?, last_event_at = ? WHERE id = ?").run(iso(this.now()), iso(this.now()), a.id);
      this.event("attempt.running", a.runId, { attempt: a.id });
    });
    return started && !full;
  }

  /** The squash commit's message: the workflow and its task, and the last check. */
  mergeMessage(run, step) {
    if (step.spec.message) return this.render(run, step.spec.message);
    const wf = this.workflow(run.workflowId);
    const task = firstLine(declared(run.inputs)[0]?.[1] ?? "") || run.id;
    const gate = this.steps(run.id).filter((s) => s.kind === "gate" && s.output).at(-1);
    const subject = clip(`${wf?.name ?? "workflow"}: ${task}`, 72);
    const body = gate ? `\n\nChecked by Sochen Board: ${gate.output.command ?? "tests"} ${gate.output.verdict}, ${gate.output.reason}.` : "";
    return subject + body;
  }

  /**
   * CI is red on the work a merge step would merge: nothing is merged. With
   * the merge's `fix`, and an agent there that may run on its own, the
   * failure (its log fenced, by the app) goes back to that step, counted
   * against the merge step's strikes; otherwise the run stops for the
   * person. Inside a transaction.
   */
  ciRed({ a, step, run }, ci) {
    const why = clip(`CI red: ${ci.reason}`, 500);
    const output = { ci: { verdict: "red", reason: ci.reason, failing: ci.failing } };
    this.sql("UPDATE attempts SET output = ? WHERE id = ?").run(JSON.stringify(output), a.id);
    this.sql("UPDATE steps SET output = ?, reason = NULL WHERE id = ?").run(JSON.stringify(output), step.id);
    this.event("ci", run.id, { step: step.name, verdict: "red", reason: ci.reason });
    const fix = step.spec.fix ? this.stepNamed(run.id, step.spec.fix) : null;
    const refused = fix?.spec.agent ? automationRefusal(fix.spec.agent, `step "${fix.name}"`, this.policyOf) : null;
    if (!fix || refused || !ci.prompt) return this.failAttempt(a, why, { retry: false });
    this.sql("UPDATE attempts SET status = 'failed', reason = ?, finished_at = ? WHERE id = ?").run(why, iso(this.now()), a.id);
    this.event("attempt.failed", run.id, { attempt: a.id, reason: why });
    if (this.strike(step, why)) return;
    this.reopenForFix(run, step, { verdict: "red", reason: ci.reason, source: "ci", prompt: ci.prompt });
  }

  /**
   * The gate went red and names a step to fix it: that step works again
   * (continuing its conversation), and every step between it and the gate
   * waits to run again after it. Inside a transaction.
   */
  reopenForFix(run, gate, failure) {
    const steps = this.steps(run.id);
    const byName = new Map(steps.map((s) => [s.name, s]));
    const dependsOn = (name, target, seen = new Set()) => {
      if (seen.has(name)) return false;
      seen.add(name);
      return byName.get(name).needs.some((n) => n === target || dependsOn(n, target, seen));
    };
    const fix = byName.get(gate.spec.fix);
    for (const s of steps) {
      if (s.name === gate.name || (dependsOn(s.name, fix.name) && dependsOn(gate.name, s.name))) {
        this.sql("UPDATE steps SET status = 'pending', reason = ?, updated_at = ? WHERE id = ?").run(`waiting for ${fix.name} to fix ${failure.source === "ci" ? "CI" : "the tests"}`, iso(this.now()), s.id);
      }
    }
    this.event("step.fix", run.id, { step: fix.name, gate: gate.name, verdict: failure.verdict, ...(failure.source ? { source: failure.source } : {}) });
    this.newAttempt(this.step(fix.id), "fix", { output: { failure } });
  }

  // ── What the app shows ─────────────────────────────────────────────

  /** Recent runs, newest first, each with its steps and what it waits on. */
  list({ limit = 30 } = {}) {
    const rows = this.sql("SELECT * FROM runs ORDER BY created_at DESC, id DESC LIMIT ?").all(limit).map(runOf);
    return rows.map((run) => this.describe(run));
  }

  get(runId) {
    const run = this.run(runId);
    return run ? this.describe(run) : null;
  }

  describe(run) {
    const wf = this.workflow(run.workflowId);
    const steps = this.steps(run.id).map((s) => {
      const a = s.generation ? this.currentAttempt(s) : null;
      return {
        name: s.name,
        kind: s.kind,
        parent: s.parent,
        needs: s.needs,
        attempts: this.sql("SELECT count(*) AS n FROM attempts WHERE step_id = ?").get(s.id).n,
        status: s.status,
        reason: s.reason,
        strikes: s.strikes,
        attempt: a && { id: a.id, generation: a.generation, status: a.status, cause: a.cause, reason: a.reason },
        ...(s.kind === "person" && a?.status === "waiting_person" ? { ask: a.output?.ask ?? s.spec.ask, answer: s.spec.answer } : {}),
        ...(s.kind === "wait" && s.status === "waiting" ? { wakeAt: s.wakeAt } : {}),
        ...(s.kind === "fanout" ? fanoutNote(this.fanoutParallel(s).note) : {}),
        output: s.output,
      };
    });
    return {
      id: run.id,
      title: runTitle(run.inputs, wf?.name ?? null),
      workflow: wf?.name ?? null,
      version: wf?.version ?? null,
      repo: run.repo,
      inputs: Object.fromEntries(declared(run.inputs)),
      source: json(run.inputs[SOURCE_KEY]),
      notifications: this.notifications(run),
      status: run.status,
      reason: run.reason,
      worktree: run.worktree?.path ?? null,
      branch: run.worktree?.branch ?? null,
      attemptsUsed: run.attemptsUsed,
      maxAttempts: run.maxAttempts,
      deadlineAt: run.deadlineAt,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      steps,
      waiting: steps.filter((s) => s.ask !== undefined).map((s) => ({ step: s.name, ask: s.ask, answer: s.answer })),
    };
  }

  /** What became of a run's notifications: where to, and sent, waiting, or why not. */
  notifications(run) {
    const notify = this.workflow(run.workflowId)?.definition?.notify ?? [];
    if (!notify.length) return [];
    return this.sql("SELECT * FROM outbox WHERE run_id = ? AND kind = 'notify.send' ORDER BY id").all(run.id).map((row) => {
      const payload = json(row.payload, {});
      const receipt = row.status === "done" ? this.receipt(row.idempotency_key)?.result ?? {} : {};
      return {
        to: notify[payload.index]?.to ?? null,
        on: payload.status,
        status: row.status === "done" ? (receipt.uncertain ? "uncertain" : "sent") : row.status === "failed" ? "failed" : "pending",
        url: receipt.url ?? null,
        error: row.last_error ?? null,
      };
    });
  }

  /** Runs with work under way (an agent, a test run, a merge), the ones worth keeping the machine awake for. */
  busyRuns() {
    return this.sql(
      `SELECT count(DISTINCT a.run_id) AS n FROM attempts a JOIN steps s ON s.id = a.step_id JOIN runs r ON r.id = a.run_id
       WHERE r.status = 'running' AND a.status IN ('pending', 'running') AND s.kind NOT IN ('wait', 'person', 'fanout')`,
    ).get().n + this.sql("SELECT count(*) AS n FROM runs WHERE status = 'running' AND worktree IS NULL").get().n;
  }
}

// ── Effect handlers ───────────────────────────────────────────────────
// Each is { perform(payload, row) → result, apply(payload, result, row), fail(payload, err, row) }.
// perform does the outside work and must be safe to repeat; apply and fail
// run inside the transaction that settles the outbox row. `this` is the
// orchestrator.

const EFFECTS = {
  "notify.send": {
    async perform({ runId, index, status, round }, row) {
      if (!this.notifier) throw new PermanentError("no integrations are set up to send this notification");
      const run = this.get(runId);
      const target = this.workflow(this.run(runId)?.workflowId)?.definition?.notify?.[index];
      if (!run || !target) return { skipped: true };
      // One key per notification per finish: the same post on every try.
      const result = (await this.notifier({ key: `${runId}/notify/${index}/${round}`, target, status, run, retry: row.tries > 1 })) ?? {};
      return { result, receipt: { url: result.url ?? null, already: Boolean(result.already), uncertain: Boolean(result.uncertain) } };
    },
    apply({ runId, index }, { result }) {
      const target = this.workflow(this.run(runId)?.workflowId)?.definition?.notify?.[index];
      this.event("run.notified", runId, { to: target?.to ?? null, url: result.url ?? null, ...(result.already ? { already: true } : {}), ...(result.uncertain ? { uncertain: true } : {}) });
    },
    fail({ runId, index }, err) {
      const target = this.workflow(this.run(runId)?.workflowId)?.definition?.notify?.[index];
      this.event("run.notify-failed", runId, { to: target?.to ?? null, error: String(err?.message ?? err).slice(0, 500) });
    },
  },

  "worktree.create": {
    async perform({ runId }) {
      const run = this.run(runId);
      if (!run || run.status !== "running" || run.worktree) return { skipped: true };
      return { wt: await this.ensureWorktree({ cwd: run.repo, id: runId }) };
    },
    apply({ runId }, { wt }) {
      const run = this.run(runId);
      if (!run || run.status !== "running" || run.worktree) return;
      this.sql("UPDATE runs SET worktree = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(wt), iso(this.now()), runId);
      this.event("run.worktree", runId, { path: wt.path, branch: wt.branch });
    },
    fail({ runId }, err) {
      this.finishRun(runId, "failed", `its worktree could not be made: ${err.message}`);
    },
  },

  "worktree.remove": {
    async perform({ runId }) {
      const run = this.run(runId);
      if (run?.worktree && existsSync(run.worktree.path)) await removeWorktree(run.worktree);
      return {};
    },
  },

  "agent.start": {
    async perform({ attemptId }) {
      const found = this.current(attemptId);
      if (!found) return { skipped: true };
      const { a, step, run } = found;
      if (!this.runner) throw new PermanentError("no agent runner is set up");
      // Its agent is at a usage limit (or the person's cap): it waits, and says why.
      const pause = this.agentPause(a);
      if (pause) return this.waitForAgent(found, pause);
      if (!this.withinLimits(a)) return { defer: 2_000 };
      // A fan-out child works in a worktree of its own, branched from the run's.
      if (step.parent && !step.worktree) {
        const wt = await this.ensureWorktree({ cwd: run.worktree.path, id: `${run.id}-${step.name.replace(/\./g, "-")}` });
        this.tx(() => this.sql("UPDATE steps SET worktree = ? WHERE id = ?").run(JSON.stringify(wt), step.id));
        step.worktree = wt;
      }
      const cwd = this.cwdOf(run, step);
      // Somewhere to come back to: the folder as the step found it.
      if (!this.checkpoints(run.id, step.name).length) await this.capture(run, step, a, cwd, "before the first turn");
      if (a.cause === "retry") {
        const last = this.checkpoints(run.id, step.name).at(-1);
        await restoreCheckpoint(cwd, last.commit);
        this.tx(() => this.event("step.restored", run.id, { step: step.name, to: last.seq }));
      }
      // Another attempt at this step may still hold its session; it goes first.
      for (const [id] of this.live) if (this.attempt(id)?.stepId === step.id && id !== a.id) this.stopLive(id);
      const resumeFrom = a.cause === "resume" || a.cause === "fix"
        ? this.sql("SELECT session FROM attempts WHERE step_id = ? AND session IS NOT NULL AND id < ? ORDER BY id DESC LIMIT 1").get(step.id, a.id)?.session ?? null
        : null;
      const prompt = this.promptFor(run, step, a);
      // From here the attempt is running. A crash after this line leaves it
      // "unknown" on the next boot, never quietly started twice.
      if (!this.begin(a, { limited: true })) return this.current(attemptId) ? { defer: 2_000 } : { skipped: true };
      const paused = String(step.reason ?? "").startsWith("paused: ");
      if (paused || a.output?.waitSince) {
        this.tx(() => {
          this.endWait(a, this.run(run.id));
          if (!paused) return;
          this.sql("UPDATE steps SET reason = NULL, updated_at = ? WHERE id = ?").run(iso(this.now()), step.id);
          this.event("step.resumed", run.id, { step: step.name, agent: a.agent });
        });
      }
      this.launch(a, step, run, cwd, prompt, resumeFrom);
      return { receipt: { cwd } };
    },
    fail(payload, err) {
      this.effectGaveUp(payload, err);
    },
  },

  "agent.nudge": {
    async perform({ attemptId, generation }) {
      const live = this.live.get(attemptId);
      if (!live || live.generation !== generation) return { skipped: true };
      const limit = this.step(this.attempt(attemptId).stepId).spec.silenceMs ?? this.silenceMs;
      live.handle?.nudge(NUDGE_PROMPT.replace("{minutes}", String(minutes(limit))));
      return {};
    },
  },

  "agent.stop": {
    async perform({ attemptId }) {
      this.stopLive(attemptId);
      return {};
    },
  },

  "checkpoint.save": {
    async perform({ attemptId, generation }) {
      const found = this.current(attemptId, ["running"]);
      if (!found || found.a.generation !== generation) return { skipped: true };
      const { a, step, run } = found;
      const cwd = this.live.get(a.id)?.cwd ?? this.cwdOf(run, step);
      const seq = this.sql("SELECT coalesce(max(seq) + 1, 0) AS n FROM checkpoints WHERE run_id = ? AND step = ?").get(run.id, step.name).n;
      const saved = await saveCheckpoint(cwd, checkpointRef(run.id, step.name, seq), { message: `${step.name}: after attempt ${a.id}` });
      return { seq, saved, receipt: { ref: saved.ref }, after: () => this.stopLive(a.id) };
    },
    apply({ attemptId, generation }, { seq, saved }) {
      const found = this.current(attemptId, ["running"]);
      if (!found || found.a.generation !== generation) return;
      const { a, step, run } = found;
      this.recordCheckpoint(run, step, a, seq, `after attempt ${a.id}`, saved);
      this.succeed(a, { reply: a.output?.reply ?? null, tree: saved.tree, checkpoint: saved.ref });
    },
    fail(payload, err) {
      this.effectGaveUp(payload, err);
    },
  },

  "gate.run": {
    async perform({ attemptId }) {
      const found = this.started(attemptId);
      if (!found) return { skipped: true };
      const { step, run } = found;
      const cwd = this.cwdOf(run, step);
      const tree = await treeOf(cwd);
      // The step's own command is the workflow file's (the repo's), the other the repo's files: both are
      // the agent's to edit in a worktree, so verify runs either only once the person approved it.
      const resolved = step.spec.command ? { line: step.spec.command, source: "workflow" } : await testCommandFor(cwd);
      const command = resolved?.line ?? null;
      if (!command) {
        return { tree, suite: null, cached: false, result: { verdict: "unknown", reason: 'no test command found; give the repo a .sochen.json with { "test": "…" }' } };
      }
      const suite = validationKey(command) ?? command.trim();
      // The same tree has been tested with this suite before: that answer stands.
      const cached = this.sql("SELECT * FROM gate_results WHERE tree_sha = ? AND suite = ? AND verdict IN ('green', 'red')").get(tree, suite);
      if (cached) {
        return { tree, suite, cached: true, result: { verdict: cached.verdict, reason: cached.reason, counts: json(cached.counts), outputTail: cached.output_tail, line: cached.command } };
      }
      const result = (await this.verify(cwd, { command, source: resolved.source, ...(resolved.script ? { script: resolved.script } : {}), repo: run.repo, trust: this.testTrust, ...(step.spec.timeoutMs ? { timeoutMs: step.spec.timeoutMs } : {}) }))
        ?? { verdict: "unknown", reason: "the test command could not be run" };
      return { tree, suite, cached: false, result: { ...result, line: result.line ?? command }, receipt: { tree, verdict: result.verdict } };
    },
    apply({ attemptId }, { tree, suite, cached, result }) {
      // A command that was not run says nothing about the tree: nothing to remember.
      if (suite && !cached && result.verdict !== "unapproved") {
        this.sql(
          `INSERT INTO gate_results (tree_sha, suite, verdict, reason, command, counts, output_tail, duration_ms, run_id, step, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (tree_sha, suite) DO UPDATE SET verdict = excluded.verdict, reason = excluded.reason,
             counts = excluded.counts, output_tail = excluded.output_tail, duration_ms = excluded.duration_ms, created_at = excluded.created_at`,
        ).run(tree, suite, result.verdict, result.reason ?? null, result.line ?? null, result.counts ? JSON.stringify(result.counts) : null,
          String(result.outputTail ?? "").slice(-4_000), result.durationMs ?? null, this.attempt(attemptId).runId, this.step(this.attempt(attemptId).stepId).name, iso(this.now()));
      }
      const found = this.current(attemptId, ["running"]);
      if (!found) return;
      const { a, step, run } = found;
      this.event("gate", run.id, { step: step.name, verdict: result.verdict, reason: result.reason, tree, cached });
      const output = { verdict: result.verdict, reason: result.reason ?? null, tree, cached, command: result.line ?? null };
      if (result.verdict === "green") return this.succeed(a, output);
      // Not run for want of the person's OK on the command: nothing to fix, and nothing a fix step could do about it.
      if (result.verdict === "unapproved") {
        this.sql("UPDATE attempts SET output = ? WHERE id = ?").run(JSON.stringify(output), a.id);
        this.sql("UPDATE steps SET output = ? WHERE id = ?").run(JSON.stringify(output), step.id);
        return this.failAttempt(a, result.reason, { retry: false });
      }
      // Red, or unclear (never green): the fix step tries again, or the run stops for you.
      const why = `tests ${result.verdict}: ${result.reason ?? "no reason given"}`;
      this.sql("UPDATE attempts SET output = ? WHERE id = ?").run(JSON.stringify(output), a.id);
      this.sql("UPDATE steps SET output = ? WHERE id = ?").run(JSON.stringify(output), step.id);
      if (!step.spec.fix) return this.failAttempt(a, why, { retry: false });
      this.sql("UPDATE attempts SET status = 'failed', reason = ?, finished_at = ? WHERE id = ?").run(why, iso(this.now()), a.id);
      this.event("attempt.failed", run.id, { attempt: a.id, reason: why });
      if (this.strike(step, why)) return;
      this.reopenForFix(run, step, { verdict: result.verdict, reason: result.reason ?? null, tail: String(result.outputTail ?? "").slice(-2_000) });
    },
    fail(payload, err) {
      this.effectGaveUp(payload, err);
    },
  },

  "fanout.prepare": {
    async perform({ attemptId }) {
      const found = this.current(attemptId);
      if (!found) return { skipped: true };
      const { a, run } = found;
      // The children branch from the run's worktree as it is now.
      await commitWork(run.worktree.path, `${found.step.name}: before the fan-out`);
      if (!this.begin(a)) return { skipped: true };
      return {};
    },
    apply({ attemptId }) {
      const found = this.current(attemptId, ["running"]);
      if (!found) return;
      const { step, run } = found;
      const existing = this.steps(run.id).filter((s) => s.parent === step.name);
      if (existing.length) {
        // Again after a retry or a restart: children that did not succeed start over.
        for (const child of existing) {
          if (child.status === "failed" || child.status === "canceled") {
            this.sql("UPDATE steps SET status = 'pending', reason = NULL, strikes = 0 WHERE id = ?").run(child.id);
          }
        }
        return;
      }
      const { each, require, ...spec } = step.spec;
      each.forEach((item, i) => {
        this.sql("INSERT INTO steps (run_id, name, kind, spec, needs, parent, ord, updated_at) VALUES (?, ?, 'agent', ?, '[]', ?, ?, ?)").run(
          run.id, `${step.name}.${i + 1}`, JSON.stringify({ ...spec, item }), step.name, step.ord + i + 1, iso(this.now()),
        );
      });
      const { parallel, note } = this.fanoutParallel(step);
      this.event("fanout", run.id, { step: step.name, children: each.length, ...(Number.isFinite(parallel) ? { parallel } : {}), ...(note ? { note } : {}) });
    },
    fail(payload, err) {
      this.effectGaveUp(payload, err);
    },
  },

  "join.merge": {
    async perform({ attemptId }) {
      const found = this.started(attemptId);
      if (!found) return { skipped: true };
      const { step, run } = found;
      const children = this.steps(run.id).filter((s) => s.parent === step.spec.from && s.status === "succeeded");
      const merged = [];
      for (const child of children) {
        const wt = child.worktree;
        if (!wt || !existsSync(wt.path)) continue; // merged and removed before a restart
        const changes = await worktreeChanges(wt);
        if (changes.files && !(await alreadyMerged(wt))) {
          try {
            await mergeWorktree(wt, { message: `${child.name}: ${clip(firstLine(child.spec.item), 60)}` });
          } catch (err) {
            throw new PermanentError(`${child.name} could not be joined: ${err.message}`);
          }
          merged.push(child.name);
        }
        await removeWorktree(wt);
      }
      return { merged, replies: children.map((c) => c.output?.reply ?? ""), receipt: { merged } };
    },
    apply({ attemptId }, { merged, replies }) {
      const found = this.current(attemptId, ["running"]);
      if (found) this.succeed(found.a, { merged, replies });
    },
    fail(payload, err) {
      this.effectGaveUp(payload, err);
    },
  },

  "merge.run": {
    async perform({ attemptId }) {
      const found = this.started(attemptId);
      if (!found) return { skipped: true };
      const { step, run } = found;
      const wt = run.worktree;
      // A merge cut short by a restart may have landed already.
      if (await alreadyMerged(wt)) return { commit: await git(wt.repo, ["rev-parse", "--short", "HEAD"]), receipt: { already: true } };
      if (this.ciGate) {
        // A failed read is tried again with the outbox's back-off; only an answer decides.
        const ci = await this.ciGate({ run, step, worktree: wt });
        if (ci?.state === "wait") {
          this.tx(() => this.sql("UPDATE steps SET reason = ?, updated_at = ? WHERE id = ?").run(clip(`waiting for CI: ${ci.reason}`, 300), iso(this.now()), step.id));
          return { defer: Math.max(1_000, ci.retryMs ?? 30_000) };
        }
        if (ci?.state === "red") return { ci: { reason: ci.reason, failing: ci.failing ?? [], prompt: ci.prompt ?? null } };
        if (ci?.state !== "pass") throw new PermanentError(ci?.reason ?? "the CI gate gave no answer");
        if (step.reason) this.tx(() => this.sql("UPDATE steps SET reason = NULL WHERE id = ?").run(step.id));
      }
      try {
        return { commit: await mergeWorktree(wt, { message: this.mergeMessage(run, step) }) };
      } catch (err) {
        throw new PermanentError(err.message);
      }
    },
    apply({ attemptId }, { commit, ci }) {
      const found = this.current(attemptId, ["running"]);
      if (!found) return;
      if (ci) return this.ciRed(found, ci);
      this.event("merged", found.run.id, { step: found.step.name, sha: commit });
      this.succeed(found.a, { commit });
    },
    fail(payload, err) {
      this.effectGaveUp(payload, err);
    },
  },
};

import type { EventEmitter } from "node:events";
import type { Store } from "@sochen/store";

export type Clock = {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
};

export declare const systemClock: Clock;

export declare class ManualClock implements Clock {
  constructor(start?: number);
  now(): number;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
  /** Move time forward, firing every timer that falls due, earliest first. */
  advance(ms: number): void;
}

// ── Definitions ────────────────────────────────────────────────────────

export type Permission = "read-only" | "ask" | "edits";

type StepBase = { id: string; needs: string[] };
type AgentFields = { agent: string; permission: Permission; silenceMs: number | null };

export type Step =
  | (StepBase & AgentFields & { kind: "agent"; prompt: string })
  | (StepBase & { kind: "gate"; command: string | null; timeoutMs: number | null; fix: string | null })
  | (StepBase & { kind: "person"; ask: string; answer: "approve" | "text" })
  | (StepBase & AgentFields & { kind: "fanout"; each: string[]; prompt: string; require: "all" | "any"; parallel?: number })
  | (StepBase & { kind: "join"; from: string })
  | (StepBase & { kind: "merge"; message: string | null; fix: string | null })
  | (StepBase & { kind: "wait"; forMs?: number; until?: string; days?: string[] });

export type SourceService = "github" | "linear" | "sentry" | "hubspot";
export type NotifyTarget = "slack" | "github" | "linear" | "hubspot" | "source";

/** A post when a run ends: where to, on which endings, and what it may say. */
export type Notify = {
  to: NotifyTarget;
  on: ("succeeded" | "failed" | "canceled")[];
  /** owner/repo#12, ENG-123 or ticket/123, for github, linear and hubspot. */
  issue?: string;
  /** A Linear status to move the issue to. */
  state?: string;
  fields?: string[];
  note?: string;
};

export type Workflow = {
  name: string;
  description: string | null;
  inputs: Record<string, { description: string | null; required: boolean; default: string | null; from?: SourceService[] }>;
  budget: { timeMs: number; attempts: number };
  steps: Step[];
  notify?: Notify[];
};

/** Where a run came from: an issue, an error, a ticket. */
export type RunSource = { service: string; ref: string; url: string | null; title: string | null };

/** One problem in a definition, at the line and column to fix. */
export type DefinitionError = { file: string | null; line: number; col: number; message: string };

export declare const WORKFLOW_DIR: string;
export declare const SOURCE_SERVICES: SourceService[];
export declare const NOTIFY_TARGETS: NotifyTarget[];
export declare const NOTIFY_FIELDS: string[];
export declare function readWorkflowFiles(repo: string): Promise<{ file: string; text: string }[]>;
export declare function parseWorkflow(source: string, options?: { file?: string | null; agents?: Record<string, string>; defaults?: { agent?: string | null; permission?: Permission | null } | null }): { workflow: Workflow | null; errors: DefinitionError[] };
export declare function loadWorkflows(repo: string, options?: { agents?: Record<string, string> }): Promise<{ workflows: { file: string; workflow: Workflow }[]; errors: DefinitionError[] }>;
export declare function formatError(error: DefinitionError): string;
export declare function parseDuration(text: string): number | null;
export declare function digestOf(workflow: Workflow): string;
export declare function knownAgents(): Record<string, string>;
export declare class WorkflowError extends Error {
  constructor(errors: DefinitionError[]);
  errors: DefinitionError[];
}

// ── Runs ───────────────────────────────────────────────────────────────

export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "canceled";
export type StepStatus = "pending" | "running" | "waiting" | "succeeded" | "failed" | "canceled";
export type AttemptStatus = "pending" | "running" | "unknown" | "waiting_person" | "succeeded" | "failed" | "canceled";

export type RunView = {
  id: string;
  workflow: string | null;
  version: number | null;
  repo: string;
  inputs: Record<string, string>;
  source: RunSource | null;
  /** The workflow's notifications for this run, once it has ended. */
  notifications: { to: NotifyTarget | null; on: string; status: "pending" | "sent" | "uncertain" | "failed"; url: string | null; error: string | null }[];
  status: RunStatus;
  reason: string | null;
  worktree: string | null;
  branch: string | null;
  attemptsUsed: number;
  maxAttempts: number;
  deadlineAt: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  steps: {
    name: string;
    kind: Step["kind"];
    parent: string | null;
    /** The steps this one waits on: the edges of the run's graph. */
    needs: string[];
    /** How many times the step has been tried, retries and resumes included. */
    attempts: number;
    status: StepStatus;
    reason: string | null;
    strikes: number;
    attempt: { id: number; generation: number; status: AttemptStatus; cause: "start" | "retry" | "resume" | "fix"; reason: string | null } | null;
    ask?: string;
    answer?: "approve" | "text";
    wakeAt?: string;
    output: Record<string, unknown> | null;
  }[];
  /** Person steps waiting on an answer. */
  waiting: { step: string; ask: string; answer: "approve" | "text" }[];
};

export type AgentHooks = {
  event(): void;
  session(id: string): void;
  blocked(on: boolean, detail: { title: string | null } | null): void;
  /** `limit`: a usage limit the agent reported in this turn; the step then waits for its reset, with no strike. */
  turn(result: { stopReason: string; reply: string | null; error: string | null; limit?: { window: string | null; resetsAt: string | null; source?: string } | null; throttled?: boolean }): void;
  exit(message: string): void;
};

export type Runner = {
  start(
    spec: { key: string; name: string; agent: string; cwd: string; prompt: string; permission: Permission; resume: string | null; handoff?: string | null },
    hooks: AgentHooks,
  ): { nudge(text: string): void; stop(): void };
};

export declare class FleetRunner implements Runner {
  constructor(fleet: unknown);
  /** Whether a fleet session is one this runner started for a workflow step. */
  owns(sessionId: string): boolean;
  start(spec: Parameters<Runner["start"]>[0], hooks: AgentHooks): ReturnType<Runner["start"]>;
}

export type OrchestratorOptions = {
  store: Store;
  runner?: Runner | null;
  clock?: Clock;
  /** The test gate's runner; the engine's verifyRepo by default. */
  verify?: (cwd: string, options: { command: string; timeoutMs?: number }) => Promise<Record<string, unknown> | null>;
  agents?: Record<string, string>;
  accountOf?: (agent: string) => string;
  limits?: { agents?: Record<string, number>; accounts?: Record<string, number> };
  /** The agents' plan limits as they report them (the engine's PlanLimits): a step whose agent is paused waits. */
  planLimits?: { pausedFor(agent: string): { kind: "limit" | "cap"; until: string | null; reason: string } | null } | null;
  /** Quiet this long, an agent is nudged; this long again, it is retried. Default 10 min. */
  silenceMs?: number;
  /** After a restart: at most `max` runs waking at once, `staggerMs` apart. Default 2 and 5 s. */
  wake?: { max?: number; staggerMs?: number };
  backoff?: { baseMs?: number; capMs?: number; tries?: number };
  leaseMs?: number;
  strikes?: number;
  tickMs?: number;
  /** Where run worktrees go; the engine's worktree root by default. */
  worktrees?: string | null;
  /** False holds new and resumed runs, such as while on battery. */
  canStart?: () => boolean;
  /** Posts a finished run's notifications (the app's integrations). Without one they fail, and the run keeps its result. */
  notifier?: ((request: { key: string; target: Notify; status: RunStatus; run: RunView; retry: boolean }) => Promise<{ url?: string | null; already?: boolean; uncertain?: boolean }>) | null;
  /** Asked before a merge step merges (the app's CI gate). */
  ciGate?: ((o: { run: object; step: object; worktree: { repo: string; path: string; branch: string } }) => Promise<
    | { state: "pass" }
    | { state: "wait"; reason: string; retryMs?: number }
    | { state: "red"; reason: string; failing?: object[]; prompt?: string | null }
    | { state: "fail"; reason: string }
  >) | null;
  faults?: { afterPerform?: (row: object, result: object) => unknown };
  log?: (line: string) => void;
};

export declare const RESUME_PROMPT: string;
export declare const NUDGE_PROMPT: string;
export declare function nextTimeOfDay(from: number, until: string, days?: string[]): number;
export declare class PermanentError extends Error {
  permanent: true;
}

export declare class Orchestrator extends EventEmitter {
  constructor(options: OrchestratorOptions);
  /** Recover what the last session left running, then start ticking. */
  start(): this;
  /** `quitting`: the person quit the app; what was running is not held against its steps. */
  stop(options?: { quitting?: boolean }): void;
  kick(): void;
  /** The agents' limits changed (a reset, Resume now, a new cap): steps waiting for one look again now. */
  limitsChanged(): void;
  tick(): void;
  idle(options?: { timeoutMs?: number }): Promise<void>;
  recover(): number;
  register(workflow: Workflow, options?: { source?: string | null }): { id: number; name: string; version: number; added: boolean };
  loadRepo(repo: string): Promise<{
    workflows: { id: number; name: string; version: number; added: boolean; description: string | null; inputs: Workflow["inputs"]; file: string }[];
    errors: DefinitionError[];
  }>;
  startRun(request: { workflow: string | number; repo: string; inputs?: Record<string, string>; source?: Partial<RunSource> | null; title?: string | null; requestId?: string | null }): string;
  answer(request: { runId: string; step: string; approve?: boolean; text?: string | null; requestId?: string | null }): { message: number; duplicate?: true };
  cancel(runId: string, options?: { requestId?: string | null }): { message: number; duplicate?: true };
  retry(runId: string, options?: { requestId?: string | null }): { message: number; duplicate?: true };
  nudge(runId: string, step: string, options?: { requestId?: string | null }): { message: number; duplicate?: true };
  rollback(runId: string, step: string, options?: { seq?: number | null }): Promise<{ restored: Checkpoint; saved: { seq: number; ref: string; commit: string; tree: string } }>;
  checkpoints(runId: string, step?: string | null): Checkpoint[];
  list(options?: { limit?: number }): RunView[];
  get(runId: string): RunView | null;
  /** Runs with work under way: worth keeping the machine awake for. */
  busyRuns(): number;
}

export type Checkpoint = { step: string; seq: number; label: string; ref: string; commit: string; tree: string; createdAt: string };

// ── Git ────────────────────────────────────────────────────────────────

export declare const CHECKPOINT_PREFIX: string;
export declare function checkpointRef(run: string, step: string, seq: number): string;
export declare function treeOf(cwd: string): Promise<string>;
export declare function saveCheckpoint(cwd: string, ref: string, options?: { message?: string }): Promise<{ ref: string; commit: string; tree: string }>;
export declare function restoreCheckpoint(cwd: string, commit: string): Promise<{ tree: string }>;

// ── Factories ──────────────────────────────────────────────────────────

export type IntakeKind = "github" | "linear" | "sentry" | "slack" | "schedule" | "manual";

export type Intake =
  | { kind: "github"; params: { repo: string; label: string }; everyMs: number }
  | { kind: "linear"; params: { team: string; label: string }; everyMs: number }
  | { kind: "sentry"; params: { project: string; release?: string }; everyMs: number }
  /** A channel's messages that start with `keyword`, from the people in `from` (Slack user ids) only. */
  | { kind: "slack"; params: { channel: string; keyword: string; from: string[] }; everyMs: number }
  | { kind: "schedule"; cron: string; task: string; title: string }
  | { kind: "manual" };

export type Station = {
  id: string;
  workflow: string;
  when: { labels: string[]; from: IntakeKind[]; title: string | null } | null;
  agent?: string;
  permission?: Permission;
  /** Another maker's agent for this station's new work while its own agents are at their usage limits. */
  fallback?: string;
};

export type Factory = {
  name: string;
  description: string | null;
  intake: Intake[];
  stations: Station[];
  limits: {
    /** Null when the file does not set it: then 1 on a personal plan, else 2. */
    concurrent: number | null;
    daily: { attempts: number; timeMs: number };
    quiet: string | null;
    retries: number;
    stop: { reverts: number | null; red: number | null; last: number } | null;
  };
  people: string[];
  measure: { followupMs: number; sentry: { project: string; release: string } | null; posthog: { insight: string; afterMs: number } | null };
};

export declare const FACTORY_FILE: string;
export declare function parseFactories(source: string, options?: { file?: string | null; agents?: Record<string, string>; workflows?: { file: string; text: string }[] }): {
  factories: { factory: Factory; workflows: Record<string, Workflow> }[];
  errors: DefinitionError[];
};
export declare function loadFactories(repo: string, options?: { agents?: Record<string, string> }): Promise<ReturnType<typeof parseFactories> & { file: string | null }>;
export declare function factoryDigest(factory: Factory): string;
export declare function route(stations: Station[], item: { source: string; labels?: string[]; title?: string }): Station | null;
export declare function writeFactory(repo: string, spec: object, options?: { agents?: Record<string, string> }): Promise<{ file: string; text: string }>;
export declare const EXAMPLE_WORKFLOW_NAME: string;
export declare const EXAMPLE_WORKFLOW_PATH: string;
export declare const EXAMPLE_WORKFLOW_TEXT: string;
export declare function exampleWorkflow(): { name: string; path: string; text: string };
export declare function writeExampleWorkflow(repo: string, options?: { agents?: Record<string, string> }): Promise<{ file: string; text: string }>;
export declare function untrustedNote(service: string): string;
export declare function untrustedAfter(service: string): string;
export declare function markUntrusted(text: string, source: string): string;

export type Measure = { value: number | null; n: number };

export declare class Factories extends EventEmitter {
  constructor(options: {
    orchestrator: Orchestrator;
    sources?: {
      connected?(service: string): boolean;
      /** Slack's list also gets `since` (a message ts) and may set `readTo` on the array: the newest message it read. */
      list(service: string, params: object): Promise<{ ref: string; title: string; url?: string | null; labels?: string[] }[] & { readTo?: string | null }>;
      get(service: string, ref: string): Promise<{ prompt: string; source?: object }>;
      /** A reply in the thread of the Slack message an item came from; null when the connection may not post. */
      reply?(service: string, ref: string, post: { key: string; text: string }): Promise<object | null>;
    } | null;
    signals?: { connected?(service: string): boolean; read(service: string, signal: string, params: object): Promise<{ value: unknown }> } | null;
    openTasks?: () => { service: string; ref: string }[];
    log?: (line: string) => void;
  });
  load(repo: string): Promise<{ factories: { id: number; name: string }[]; errors: DefinitionError[]; file: string | null }>;
  pass(options?: { force?: boolean }): Promise<void>;
  add(factoryId: number, work: { title?: string; task: string; requestId?: string | null }): { itemId: number };
  dismiss(itemId: number): void;
  requeue(itemId: number): void;
  pause(factoryId: number): void;
  resume(factoryId: number): void;
  list(): object[];
  get(factoryId: number): object | null;
}

/** A service error, already redacted: safe to show and to log. */
export declare class IntegrationError extends Error {
  service: string | null;
  status: number | null;
  code: string | null;
  /** Trying again later may work. */
  retryable: boolean;
  /** True when the request certainly did not take effect; false when a write may have happened. */
  notSent: boolean;
  /** A 4xx no retry fixes. */
  permanent: boolean;
  retryAfterMs: number | null;
}

export declare function redact(text: unknown, secrets?: string[]): string;
export declare function linkNext(header: string | null | undefined): string | null;
export declare function retryAfterMs(value: string | null | undefined, now?: number): number | null;
export declare function rateLimitWait(headers: Headers, now?: number): number | null;

type RequestOptions = { headers?: Record<string, string>; query?: Record<string, unknown> | null; json?: unknown; body?: string; ok?: number[]; tailBytes?: number };
type Response = { status: number; headers: Headers; data: any; text: string; url: string };

export type Http = {
  request(method: string, url: string | URL, options?: RequestOptions): Promise<Response>;
  get(url: string | URL, options?: RequestOptions): Promise<Response>;
  post(url: string | URL, options?: RequestOptions): Promise<Response>;
  patch(url: string | URL, options?: RequestOptions): Promise<Response>;
  redact(text: unknown): string;
  check(url: string): URL;
};

export declare function createHttp(options: {
  service: string;
  hosts: string[];
  secrets?: string[];
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  retries?: number;
  maxWaitMs?: number;
  backoffMs?: number;
  log?: (line: string) => void;
  env?: Record<string, string | undefined>;
  /** Hostnames matched whole, for download hosts a service names by pattern. */
  hostPatterns?: RegExp[];
}): Http;

/** Something that can become a task. */
export type SourceItem = { ref: string; title: string; url: string | null; meta: string[]; labels?: string[]; updatedAt?: string | null };

/** The whole of an item, for a task's first prompt. */
export type SourceDetail = {
  service: string;
  ref: string;
  title: string;
  url: string | null;
  links: string[];
  meta: string[];
  body: string;
  exception?: string | null;
  stack?: { function: string | null; file: string | null; line: number | null; inApp: boolean; code: string | null }[];
  notes?: string[];
  /** Only from people with a say in the repo or workspace (the connector filters). */
  comments?: { author: string; body: string }[];
};

export type Dedupe = "marker" | "id" | "metadata" | "natural" | "none";

export type Connector = {
  test(): Promise<{ account: string; scopes: string[] | null; detail: string | null }>;
  sources: Record<string, { label: string; params: string[]; list(params?: Record<string, unknown>): Promise<SourceItem[]>; get(ref: string): Promise<SourceDetail> }>;
  signals: Record<string, { label: string; params: string[]; read(params: Record<string, unknown>): Promise<{ value: unknown; unit?: string; capped?: boolean; detail?: unknown; url?: string }> }>;
  actions: Record<string, {
    label: string;
    dedupe: Dedupe;
    run(params: Record<string, unknown>, options: { key: string; check?: boolean; since?: string | null }): Promise<{ url?: string | null; id?: string | null; already?: boolean; uncertain?: boolean; state?: string }>;
  }>;
  /** Slack with a bot token only: read a pasted thread link for a preview, and answer in that thread. */
  thread?: SlackThreads | null;
};

export type ThreadKind = "member" | "guest" | "external" | "bot" | "unknown";
export type ThreadMessage = { ts: string; author: string | null; name: string; kind: ThreadKind; text: string; files: string[]; tick: boolean };
export type ThreadRead = {
  workspace: string | null;
  teamId: string | null;
  channel: { id: string; name: string | null; /** null: could not be checked */ shared: boolean | null };
  threadTs: string;
  linkedTs: string;
  permalink: string | null;
  messages: ThreadMessage[];
  truncated: boolean;
};
export type SlackThreads = {
  identity(): Promise<{ teamId: string | null; team: string | null; host: string | null; userId: string | null; scopes: string[] | null }>;
  read(link: string): Promise<ThreadRead>;
  post(to: { channel: string; thread: string; teamId: string; text: string }, options?: { key?: string; check?: boolean; since?: string | null }): Promise<{ id?: string | null; already?: boolean; uncertain?: boolean }>;
  readById(at: { channel: string; threadTs: string; teamId: string }): Promise<ThreadRead>;
  author(who: { user: string | null; userTeam?: string | null; botId?: string | null }): Promise<{ kind: ThreadKind; name: string; teamId: string | null }>;
  messageNow(at: { channel: string; ts: string }): Promise<{ text: string; edited: boolean } | null>;
  update(to: { channel: string; ts: string; teamId: string; text: string }): Promise<{ id: string }>;
  direct(to: { user: string; text: string }): Promise<void>;
  scopes: string[];
};
export declare const THREAD_SCOPES: string[];
export declare const KIND_LABEL: Record<ThreadKind, string>;
export declare function parseThreadLink(value: string): { workspace: string; channel: string; ts: string; threadTs: string } | null;
export declare function threadLinksIn(text: string, max?: number): { url: string; workspace: string; channel: string; ts: string; threadTs: string }[];
export declare function authorKind(message: object | null, user: object | null, teamId: string | null): ThreadKind;
export declare function tickedByDefault(kind: ThreadKind): boolean;
export declare function threadPrompt(thread: { permalink: string; channelName?: string | null; shared?: boolean | null; messages: { ts: string; name: string; kind: ThreadKind; text: string; files?: string[] }[]; mention?: boolean }): string;
export declare function escapeSlack(value: unknown): string;
export declare function resultPost(fields: { status: "passed" | "failed" | "stopped" | "finished"; tests?: { passed: number; failed: number } | null; url?: string | null }): string;
export declare function summaryPost(text: string): string;

export type MentionFrame = { eventId: string | null; teamId: string | null; user: string | null; userTeam: string | null; botId: string | null; channel: string; ts: string; threadTs: string | null; text: string };
export type StatusState = "working" | "waiting" | "done" | "failed" | "stopped";
export declare const APP_TOKEN: RegExp;
export declare const SOCKET_SCOPE: string;
export declare const ANOTHER_BOARD: string;
export declare const PR_URL: RegExp;
export declare const STATUS_STATES: Set<StatusState>;
export declare const WAITING_FOR: Record<"approval" | "merge" | "question", string>;
export declare function parseFrame(raw: string | Buffer): Record<string, any> | null;
export declare function ackFor(frame: object | null): string | null;
export declare function helloIn(frame: object | null): { connections: number; tooMany: boolean } | null;
export declare function disconnectIn(frame: object | null): string | null;
export declare function mentionIn(frame: object | null): MentionFrame | null;
export declare function editIn(frame: object | null): { channel: string; ts: string } | null;
export declare function socketUrl(value: unknown): string | null;
export declare function statusPost(fields: { state: StatusState; waitingFor?: keyof typeof WAITING_FOR | null; user?: string | null; steps?: number | null; tests?: { passed: number; failed: number } | null; url?: string | null }): string;
export declare function linkCodeText(code: string): string;

export type ConnectorSpec = {
  id: string;
  label: string;
  docs: string;
  secret: { label: string; hint: string };
  fields: { key: string; label: string; placeholder?: string; options?: [string, string][] }[];
  hosts(config?: Record<string, unknown>): string[];
  sends(config?: Record<string, unknown>): string[];
};

export declare const CONNECTORS: Record<"github" | "linear" | "sentry" | "posthog" | "hubspot" | "slack", ConnectorSpec>;

export declare function describe(id: string, config?: Record<string, unknown>): Omit<ConnectorSpec, "hosts" | "sends"> & {
  hosts: string[];
  sends: string[];
  sources: Record<string, { label: string; params: string[] }>;
  signals: Record<string, { label: string; params: string[] }>;
  actions: Record<string, { label: string; params: string[]; dedupe?: Dedupe }>;
};

export declare function connect(
  id: string,
  options: { config?: Record<string, unknown>; token: string; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; log?: (line: string) => void; base?: string | null; timeoutMs?: number; retries?: number; maxWaitMs?: number },
): Connector & { id: string; label: string; hosts: string[]; http: Http };

export declare class Deliveries {
  constructor(options: { store: { sql(text: string): any }; now?: () => number });
  status(key: string): "sent" | "uncertain" | null;
  deliver<T extends object>(request: { key: string; dedupe: Dedupe; send(o: { check: boolean; since: string }): Promise<T> }): Promise<T & { already?: boolean; uncertain?: boolean }>;
}

export type Field = { key: string; label: string; default: boolean; sensitive?: boolean };
export declare const RUN_FIELDS: Field[];
export declare const NEED_FIELDS: Field[];
export declare function defaultFields(list: Field[]): string[];
export declare function allowedFields(list: Field[], ticked: string[] | null | undefined): Set<string>;
export declare function runMessage(run: object, options?: { status?: string; fields?: string[] | null; note?: string | null }): string;
export declare function needMessage(need: object, options?: { fields?: string[] | null }): string;
export declare function promptFor(item: SourceDetail, options?: { max?: number }): string;
/** The sentences before and after a block of another service's text. */
export declare function untrustedNote(service: string): string;
export declare function untrustedAfter(service: string): string;
/** A backtick fence longer than any run of backticks or tildes in the text. */
export declare function fenceFor(text: string): string;
/** Text from another service in a block it cannot close, the instruction before and after. */
export declare function fenceUntrusted(service: string, text: string): string;
export declare function tagOf(key: string): string;
export declare function uuidOf(key: string): string;

/** The orchestrator's notifier: posts a finished run's `notify` entry once, with only the allowed fields. */
export declare function createRunNotifier(options: {
  deliveries: Deliveries;
  open(service: string): (Connector & { id: string }) | null;
  ticked(service: string): string[] | null;
}): (request: { key: string; target: { to: string; issue?: string; state?: string; fields?: string[]; note?: string }; status: string; run: object; retry?: boolean }) => Promise<object>;

// ── CI status (src/ci/) ──────────────────────────────────────────────

export type CiState = "none" | "queued" | "running" | "success" | "failure" | "cancelled" | "skipped";

export type CiPipelineNode = {
  id: string;
  label: string;
  state: CiState;
  matrix: boolean;
  jobs: { id: number; name: string; state: CiState; startedAt: string | null; completedAt: string | null; durationMs: number | null; url: string | null }[];
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  url: string | null;
  needs: string[];
  column: number;
};
export type CiPipeline = { nodes: CiPipelineNode[]; edges: { from: string; to: string }[]; columns: number; edgesKnown: boolean };

export type CiFailing = { run: string | null; runId: number | null; job: string | null; jobId: number | null; url: string | null; step: string | null; check?: boolean };

export type CiView = {
  key: string;
  repo: string;
  sha: string;
  pushedAt: string;
  meta: Record<string, unknown>;
  state: CiState;
  complete: boolean;
  /** Finished, and nothing changed for a minute after a read at least 30 s after the push. */
  settled: boolean;
  green: boolean;
  failing: CiFailing[];
  runs: {
    id: number;
    name: string;
    title: string | null;
    event: string | null;
    url: string | null;
    attempt: number;
    state: CiState;
    startedAt: string | null;
    updatedAt: string | null;
    edgesKnown: boolean;
    attempts: { attempt: number; latest: boolean; state: CiState; pipeline: CiPipeline }[];
  }[];
  checks: { id: number | string; name: string; app: string | null; url: string | null; state: CiState; startedAt: string | null; completedAt: string | null }[];
  checkedAt: string;
  error: string | null;
  /** The last read was refused (a token, a repo): it waits for the person. */
  errorPermanent: boolean;
  note: string | null;
  paused: boolean;
  nextAt: number | null;
};

export type CiClient = {
  id: string;
  label: string;
  rate: { remaining: number | null; resetAt: number | null };
  commit(repo: string, sha: string): Promise<{ runs: any[]; checks: any[] }>;
  jobs(repo: string, runId: number): Promise<any[]>;
  job(repo: string, jobId: number): Promise<any>;
  workflowFile(repo: string, path: string, sha: string): Promise<string | null>;
  jobLog(repo: string, jobId: number, options?: { tailBytes?: number }): Promise<string>;
  hasCi(repo: string): Promise<boolean>;
  defaultBranch(repo: string): Promise<string | null>;
  latest(repo: string, branch: string, options?: { limit?: number }): Promise<any[]>;
  pullRequestFor(repo: string, branch: string): Promise<{ number: number; url: string } | null>;
  openPullRequest(repo: string, pr: { head: string; base: string; title: string; body?: string }): Promise<{ number: number | null; url: string | null }>;
  redact(text: unknown): string;
};

export declare const CI_PROVIDERS: Record<string, { id: string; label: string; integration: string; hosts: string[]; docs: string; permissions: { name: string; access: string; why: string; optional?: boolean }[]; repoOf(remote: string): string | null }>;
export declare function ciRepoOf(remote: string): { provider: string; integration: string; label: string; repo: string } | null;
export declare function githubRepoOf(remote: string): string | null;
export declare function connectCi(id: string, options: { token: string; base?: string | null; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; log?: (line: string) => void; timeoutMs?: number; retries?: number }): CiClient;
export declare function stateOf(status: string | null, conclusion: string | null): CiState;
export declare function combine(states: CiState[]): CiState;
export declare function summarize(input: { runs?: any[]; checks?: any[] }): { state: CiState; complete: boolean; green: boolean; failing: CiFailing[] };
export declare function failedStep(job: { steps?: { name: string; conclusion: string | null }[] }): { name: string } | null;
export declare const POLL: Record<string, number>;
export declare function current<T extends { status: string | null; conclusion: string | null }>(runs: T[]): T[];
export declare function settledNow(input: { complete: boolean; lastChangeAt: number; pushedAt: number; readAt: number }, poll?: Record<string, number>): boolean;
export declare function nameMatches(label: string, name: string): boolean;
export declare function layers(nodes: { id: string; needs: string[] }[]): Map<string, number>;
export declare function nextPollMs(input: { state: CiState; complete: boolean; settled?: boolean; keep?: boolean; idle?: boolean; unchanged?: number; sincePushMs?: number; rate?: { remaining: number | null; resetAt: number | null } | null; now?: number }, poll?: Record<string, number>): number | null;
export declare function workflowJobs(text: string): Record<string, { name: string | null; needs: string[]; matrix: boolean }> | null;
export declare function baseName(name: string): string;
export declare function buildPipeline(jobs: any[], workflow?: Record<string, { name: string | null; needs: string[]; matrix: boolean }> | null, options?: { complete?: boolean }): CiPipeline;
export declare function attemptsOf(run: any, jobs: any[], workflow?: object | null): { attempt: number; latest: boolean; state: CiState; pipeline: CiPipeline }[];
export declare const LOG_LIMITS: { lines: number; chars: number };
export declare function scrubLog(text: string, redactWith?: (text: string) => string): string;
export declare function logTail(text: string, options?: { lines?: number; chars?: number }): { text: string; cut: boolean };
export declare function failurePrompt(input: { provider?: string; run?: string | null; job?: string | null; step?: string | null; url?: string | null; sha?: string | null; log?: string; cut?: boolean }): string;
export declare function gateVerdict(view: CiView | null, options?: { now?: number | null; maxAgeMs?: number | null }): { verdict: "green" | "red" | "pending" | "none" | "unknown"; reason: string; failing: CiFailing[]; permanent?: boolean };
export declare class CiWatcher {
  constructor(options: { client: () => CiClient | null; clock?: { now(): number; setTimeout(fn: () => void, ms: number): any; clearTimeout(t: any): void }; idle?: () => boolean; keep?: (view: CiView) => boolean; log?: (line: string) => void; poll?: Record<string, number>; maxTargets?: number });
  watch(key: string, target: { repo: string; sha: string; pushedAt?: number; meta?: Record<string, unknown> }): CiView;
  forget(key: string): void;
  get(key: string): CiView | null;
  keys(): string[];
  wake(): void;
  reopen(key: string): Promise<CiView | null>;
  refresh(key: string): Promise<CiView | null>;
  stop(): void;
  on(event: "change", fn: (key: string, view: CiView) => void): this;
  on(event: "transition", fn: (key: string, view: CiView, before: CiState | null) => void): this;
}

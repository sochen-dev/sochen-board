/** The shapes the main process sends, and the bridge preload.cjs exposes. */

export type Verdict = "green" | "red" | "unknown";
export type Permission = "read-only" | "ask" | "edits";

export interface TestRun {
  verdict: Verdict;
  reason: string;
  counts: { total: number; passed: number; failed: number } | null;
  line?: string;
  source?: string;
  outputTail?: string;
}

/** A task's dev server, started with Run. */
export interface RunState {
  status: "idle" | "starting" | "running" | "stopped" | "failed";
  line: string | null;
  url: string | null;
  port: number | null;
  exitCode: number | null;
  error: string | null;
  tail: string;
}

export interface PlanItem {
  content: string;
  status?: string;
}

export interface Session {
  id: string;
  name: string;
  agent: string;
  agentLabel: string;
  cwd: string;
  status: "starting" | "idle" | "working" | "blocked" | "checking" | "done" | "exited" | "error";
  stopReason: string | null;
  activity: { kind: string; text: string } | null;
  plan: PlanItem[] | null;
  pendingPermission: {
    requestId: string;
    toolCall?: { title?: string; kind?: string };
    options: { optionId: string; name: string; kind?: string }[];
    answer?: "text";
  } | null;
  evidence: { testsPassed: number; testsFailed: number; errors: number; edited: number };
  verified: TestRun | null;
  validations: { key: string; command: string; verdict: Verdict; reason: string }[];
  queue: string[];
  held: { reason: string } | null;
  assistant: boolean;
  worktree: { branch: string; repo: string } | null;
  ports: { base: number; last: number } | null;
  run: RunState | null;
  changes: { files: number; added: number; removed: number } | null;
  merged: string | null;
  model: string | null;
  permission?: Permission;
  costUsd?: number | null;
  lastPrompt: string | null;
  lastReply: string | null;
  turns: number;
  startedAt: string;
  turnStartedAt: string | null;
  doneAt: string | null;
  blockedSince: string | null;
  error: string | null;
  /** A Claude Code session the person started in their own terminal. */
  external?: boolean;
  attention: { tier: 0 | 1 | 2 | 3; reason: string; since: string | null };
}

export interface Agent {
  id: string;
  label: string;
  driver: string;
  assistant: boolean;
  available: boolean;
  status: "ready" | "unverified" | "setup";
  reason: string | null;
  permissions: { id: Permission; label: string; hint: string }[];
  permissionNote: string | null;
}

export interface AgentInfo extends Agent {
  path: string | null;
  version: string | null;
  signIn: { state: "signed-in" | "signed-out" | "unknown"; detail: string; source: string | null } | null;
  login: string | null;
}

export type StepKind = "agent" | "gate" | "person" | "fanout" | "join" | "merge" | "wait";
export type StepStatus = "pending" | "running" | "waiting" | "succeeded" | "failed" | "canceled";

/** One workflow run, as the orchestrator describes it. */
/** Where a task or run came from: an issue, an error, a ticket. */
export interface SourceRef {
  service: string;
  ref: string;
  url: string | null;
  title: string | null;
}

export interface Run {
  id: string;
  workflow: string | null;
  version: number | null;
  repo: string;
  inputs: Record<string, string>;
  source?: SourceRef | null;
  notifications?: { to: string | null; on: string; status: "pending" | "sent" | "uncertain" | "failed"; url: string | null; error: string | null }[];
  status: "queued" | "running" | "succeeded" | "failed" | "canceled";
  reason: string | null;
  worktree: string | null;
  branch: string | null;
  attemptsUsed: number;
  maxAttempts: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  steps: {
    name: string;
    kind: StepKind;
    parent: string | null;
    needs: string[];
    attempts: number;
    status: StepStatus;
    reason: string | null;
    strikes: number;
    attempt: { id: number; generation: number; status: string; cause: string; reason: string | null } | null;
    ask?: string;
    answer?: "approve" | "text";
    wakeAt?: string;
    output: Record<string, unknown> | null;
  }[];
  /** Person steps waiting on an answer. */
  waiting: { step: string; ask: string; answer: "approve" | "text" }[];
}

export interface Checkpoint {
  step: string;
  seq: number;
  label: string;
  commit: string;
  createdAt: string;
}

/** A workflow found in a repo's .sochen/workflows. */
export interface WorkflowInfo {
  id: number;
  name: string;
  version: number;
  description: string | null;
  inputs: Record<string, { description: string | null; required: boolean; default: string | null; from?: string[] }>;
}

/** A field a post may carry, and whether it is ticked unless the person says otherwise. */
export interface PostField {
  key: string;
  label: string;
  default: boolean;
  sensitive?: boolean;
}

/** One service, as the main process shows it: never its token. */
export interface Integration {
  id: "github" | "linear" | "sentry" | "posthog" | "hubspot" | "slack";
  label: string;
  docs: string;
  secret: { label: string; hint: string };
  fields: { key: string; label: string; placeholder?: string; options?: [string, string][] }[];
  hosts: string[];
  sends: string[];
  sources: Record<string, { label: string; params: string[] }>;
  signals: Record<string, { label: string; params: string[] }>;
  actions: Record<string, { label: string; params: string[]; dedupe?: string }>;
  connected: boolean;
  values: Record<string, string>;
  account: string | null;
  scopes: string[] | null;
  detail: string | null;
  checkedAt: string | null;
  error: string | null;
  /** The run fields ticked for posts to this service. */
  ticked: string[];
  needFields: string[];
  notifyNeeds: boolean;
  notifyRuns: boolean;
}

/** Something a connected service has that can become a task. */
export interface SourceItem {
  ref: string;
  title: string;
  url: string | null;
  meta: string[];
}

export interface Settings {
  repos: { path: string; name: string }[];
  defaultAgent: string;
  useMySettings: boolean;
  codexModel: string | null;
  openAtLogin: boolean;
  notify: boolean;
  theme: "system" | "dark" | "light";
  pill: boolean;
  shortcut: string;
  pauseRunsOnBattery: boolean;
  quietHours: { on: boolean; from: string; to: string };
  mutedProjects: string[];
  defaultPermission: Record<string, Permission>;
  zoom: "1h" | "today" | "since";
  collapsedAgents: string[];
  contextServerPath: string | null;
}

/** The local context server, as the main process sees it. */
export interface ContextStatus {
  state: "idle" | "missing" | "starting" | "running" | "restarting" | "failed" | "off";
  reason: string | null;
  command: string | null;
  via: "settings" | "path" | null;
  version: string | null;
  path: string | null;
}

export interface Digest {
  green: number;
  red: number;
  redNames: string[];
  errors: number;
  queueSent: number;
  held: number;
  merged: number;
  answeredFromNotifications: number;
  agentMs: number;
}

export interface Editor {
  id: string;
  label: string;
}

export type Tone = "pass" | "failed" | "plain" | "needs" | "working";

/** One thing waiting on the person, with what can be done about it. */
export interface NeedItem {
  key: string;
  source: "task" | "run" | "stored";
  id: string;
  name: string;
  step?: string;
  kind: "permission" | "question" | "held" | "red" | "stopped" | "ready" | "review" | "person" | "stored";
  tier: number;
  since: string | null;
  title: string;
  /** For a permission: the command or edit it asks about. */
  command?: string;
  meta: string;
  detail: string | null;
  state: string;
  agent?: string;
  project: string | null;
  chips: { text: string; tone: Tone }[];
  actions: { id: string; label: string; primary?: boolean; risky?: boolean; option?: string; needsText?: boolean }[];
  reply: boolean;
  note: string | null;
  failing: string[];
  queue: string[];
}

export interface DigestItem {
  key: string;
  kind: string;
  taskId: string | null;
  runId?: string;
  title: string;
  body: string;
  at: string;
}

export interface HistoryTask {
  id: string;
  title: string;
  agent: string | null;
  status: string;
  verdict: Verdict | null;
  project: string | null;
  updatedAt: string;
}

export interface RepoInfo {
  path: string;
  name: string;
  tasks: number;
  worktrees: number;
  needs: number;
}

export interface AppState {
  sessions: Session[];
  agents: Agent[];
  editors: Editor[];
  settings: Settings;
  hooks: { on: boolean; error: string | null };
  context: ContextStatus | null;
  today: Digest;
  usage: { agentMs: number; turns: number; green: number; merged: number; costUsd: number | null };
  runs: Run[];
  needs: NeedItem[];
  digest: DigestItem[];
  history: HistoryTask[];
  repos: RepoInfo[];
  away: (Digest & { minutes: number }) | null;
  sinceLeft: string | null;
  counts: { needs: number; working: number };
  user: string;
  passkeys: number;
  platform: string;
  window: { maximized: boolean };
}

export interface Clip {
  kind: "turn" | "wait" | "held";
  from: number;
  to: number | null;
  label: string | null;
  verdict?: string | null;
}

export interface TimelineRow {
  taskId: string;
  name: string;
  agent: string;
  agentLabel: string;
  owner: string;
  project: string;
  external: boolean;
  status: Session["status"];
  mark: "needs" | "working" | "failed" | "idle";
  reason: string;
  tier: number;
  queued: number;
  clips: Clip[];
}

export interface Timeline {
  start: number;
  end: number;
  now: number;
  ticks: number[];
  zoom: Settings["zoom"];
  sinceLeft: number | null;
  groups: { agent: string; label: string; rows: TimelineRow[]; working: number; needs: number }[];
  done: { taskId: string; name: string; at: number; verdict: Verdict | null }[];
}

export interface ThreadPart {
  kind: "text" | "thinking" | "tool";
  text?: string;
  at?: string;
  tool?: { id: string; name: string; input: Record<string, unknown>; result?: string; isError: boolean; status?: string };
}

export interface Thread {
  cells: { prompt: string; promptAt?: string; parts: ThreadPart[]; stopReason?: string }[];
  plan: PlanItem[] | null;
  model: string | null;
  total: number;
  external?: boolean;
  stored?: boolean;
}

export interface DiffLine {
  kind: "add" | "del" | "ctx";
  text: string;
  old: number | null;
  new: number | null;
}

export interface DiffFile {
  path: string;
  oldPath: string | null;
  status: "added" | "deleted" | "renamed" | "modified";
  binary: boolean;
  added: number;
  removed: number;
  hunks: { header: string; lines: DiffLine[] }[];
}

export interface TaskUi {
  tab?: "diff" | "terminal" | "preview";
  scroll?: number;
  diffFile?: string;
  diffLine?: number;
  diffScroll?: number;
  drafts?: Record<string, string>;
  composer?: string;
}

export interface SwitchItem {
  id: string;
  title: string;
  agent: string | null;
  project: string | null;
  state: string;
  tier: number;
  live: boolean;
  run?: boolean;
  visitedAt?: string;
  field?: string;
  snippet?: string;
}

export interface LeftOff {
  youSaid: { text: string; at: string } | null;
  since: { text: string; tone: Tone }[];
  more: number;
  now: { text: string; tone: Tone };
  visitedAt: string | null;
  restore: TaskUi;
  title: string;
}

export interface Challenge {
  challenge: string;
  rpId: string;
  user: string;
  userId: string;
  mode: "register" | "assert";
  credentials: string[];
  typedAllowed: boolean;
  expected: string;
  describe: string;
}

export type Proof =
  | { kind: "register"; challenge: string; clientDataJSON: string; attestationObject: string }
  | { kind: "assert"; challenge: string; credentialId: string; clientDataJSON: string; authenticatorData: string; signature: string }
  | { kind: "typed"; challenge: string; text: string };

export type Go = { route?: Route; taskId?: string; runId?: string };
export type Route = "timeline" | "needs" | "threads" | "task" | "workflows" | "repos" | "accounts" | "integrations" | "settings" | "new";

export type Result<T = object> = Promise<({ ok: true } & T) | { error: string }>;

export interface Bridge {
  state(): Promise<AppState>;
  start(spec: { agent: string; cwd: string; prompt: string; queue?: string[]; worktree?: boolean; branch?: string | null; model?: string | null; permission?: Permission; attachments?: string[]; source?: SourceRef | null }): Result<{ session: Session }>;
  answer(id: string, optionId: string, text?: string): Result;
  prompt(id: string, text: string): Result<{ sent?: boolean; queued?: boolean }>;
  comment(id: string, comment: { path: string; line: number | null; text: string; code?: string }): Result<{ sent?: boolean; queued?: boolean }>;
  enqueue(id: string, text: string): Result;
  dequeue(id: string, index: number): Result;
  editQueued(id: string, index: number, text: string): Result;
  moveQueued(id: string, from: number, to: number): Result;
  sendNext(id: string): Result;
  cancel(id: string): Result;
  close(id: string): Result;
  seen(id: string, turns: number): Result;
  openFolder(id: string): Result;
  openIn(id: string, editor: string): Result;
  run(id: string): Result;
  stopRun(id: string): Result;
  openPreview(id: string): Result;
  merge(id: string, proof: Proof): Result<{ sha: string }>;
  discard(id: string): Result;
  thread(id: string): Result<Thread>;
  diff(id: string): Result<{ base: string; files: DiffFile[]; truncated: boolean }>;
  confirmBegin(request: { action: "merge" | "runApprove"; id: string; step?: string }): Result<Challenge>;
  act(key: string, actionId: string, payload?: { text?: string; proof?: Proof; option?: string }): Result;
  timeline(zoom: Settings["zoom"]): Result<{ timeline: Timeline }>;
  switcher(request: { text?: string; current?: string | null }): Result<{ groups: { id: string; label: string; items: SwitchItem[] }[] }>;
  leftOff(id: string): Result<{ card: LeftOff }>;
  uiEnter(id: string): Result<{ state: TaskUi }>;
  uiSet(id: string, patch: Partial<Record<keyof TaskUi, unknown>>): Result<{ state: TaskUi }>;
  uiLast(current: string | null): Result<{ taskId: string | null }>;
  workflows(repo: string): Result<{ workflows: WorkflowInfo[]; errors: string[] }>;
  startRun(spec: { repo: string; workflow: number; inputs: Record<string, string>; source?: SourceRef | null }): Result<{ runId: string }>;
  answerRun(runId: string, step: string, approve: boolean, text?: string, proof?: Proof): Result;
  cancelRun(runId: string): Result;
  retryRun(runId: string): Result;
  checkpoints(runId: string): Result<{ checkpoints: Checkpoint[] }>;
  rollback(runId: string, step: string, seq?: number): Result<{ restored: Checkpoint }>;
  pickRepo(): Result<{ picked: string | null }>;
  inspectRepo(path: string): Result<{ repo: string | null; branch: string | null; test: { line: string; source: string } | null; workflows: WorkflowInfo[]; errors: string[] }>;
  pickFiles(): Result<{ files: string[] }>;
  setSettings(patch: Partial<Settings>): Result;
  refreshAgents(): Result;
  describeAgents(): Result<{ agents: AgentInfo[] }>;
  copy(text: string): Result;
  hooksPlan(): Result<{ plan: { file: string; adds: unknown } }>;
  hooksEnable(): Result;
  hooksDisable(): Result;
  integrations(): Result<{ integrations: Integration[]; keyring: { ok: boolean; reason: string | null }; fields: { run: PostField[]; need: PostField[] } }>;
  connectIntegration(id: string, input: { token: string; values: Record<string, string> }): Result<{ integration: Integration }>;
  testIntegration(id: string): Result<{ integration: Integration }>;
  disconnectIntegration(id: string): Result<{ integration: Integration }>;
  configureIntegration(id: string, patch: { values?: Record<string, string>; fields?: string[]; needFields?: string[]; notifyNeeds?: boolean; notifyRuns?: boolean }): Result<{ integration: Integration }>;
  sendTestPost(id: string): Result;
  browseSource(id: string, source: string, params?: Record<string, string>): Result<{ items: SourceItem[] }>;
  sourceItem(id: string, source: string, ref: string): Result<{ prompt: string; source: SourceRef; label: string }>;
  dismissDigest(): Result;
  clearDigest(): Result;
  panelHeight(height: number): void;
  openFull(go?: Go): void;
  openPanel(): void;
  pillExpand(open: boolean): void;
  hidePanel(): void;
  minimize(): void;
  maximize(): void;
  closeWindow(): void;
  quit(): void;
  onState(fn: (state: AppState) => void): () => void;
  onGo(fn: (go: Go) => void): () => void;
  onWindow(fn: (w: { maximized: boolean; focused: boolean }) => void): () => void;
}

declare global {
  interface Window {
    sochen: Bridge;
  }
}

export const api = (): Bridge => window.sochen;

/** "12s", "4m", "2h", "3d": how long ago, short. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}

/** "2h 14m", "45m", "under a minute". */
export function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** A clock time in the person's own locale: "10:42". */
export const clock = (ms: number | string) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** The folder's own name, for a row's meta line. */
export const folderName = (path: string | null | undefined) => String(path ?? "").split(/[\\/]/).findLast(Boolean) ?? String(path ?? "");

/** Two letters for an agent's neutral chip: "CC", "CX". */
export function monogram(label: string | null | undefined): string {
  const l = String(label ?? "").trim();
  if (/^claude/i.test(l)) return "CC";
  if (/^codex/i.test(l)) return "CX";
  if (/^workflow/i.test(l)) return "WF";
  const words = l.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return l.slice(0, 2).toUpperCase() || "AG";
}

export const isError = (r: unknown): r is { error: string } => Boolean(r && typeof r === "object" && "error" in r);

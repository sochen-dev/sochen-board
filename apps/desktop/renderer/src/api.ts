/** The shapes the main process sends, and the bridge preload.cjs exposes. */

export type Verdict = "green" | "red" | "unknown";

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

export interface Session {
  id: string;
  name: string;
  agent: string;
  agentLabel: string;
  cwd: string;
  status: "starting" | "idle" | "working" | "blocked" | "checking" | "done" | "exited" | "error";
  stopReason: string | null;
  activity: { kind: string; text: string } | null;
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
}

/** One workflow run, as the orchestrator describes it. */
export interface Run {
  id: string;
  workflow: string | null;
  version: number | null;
  repo: string;
  status: "queued" | "running" | "succeeded" | "failed" | "canceled";
  reason: string | null;
  worktree: string | null;
  createdAt: string;
  finishedAt: string | null;
  steps: {
    name: string;
    kind: "agent" | "gate" | "person" | "fanout" | "join" | "merge" | "wait";
    parent: string | null;
    status: "pending" | "running" | "waiting" | "succeeded" | "failed" | "canceled";
    reason: string | null;
    strikes: number;
  }[];
  /** Person steps waiting on an answer. */
  waiting: { step: string; ask: string; answer: "approve" | "text" }[];
}

/** A workflow found in a repo's .sochen/workflows. */
export interface WorkflowInfo {
  id: number;
  name: string;
  version: number;
  description: string | null;
  inputs: Record<string, { description: string | null; required: boolean; default: string | null }>;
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

export interface AppState {
  sessions: Session[];
  agents: Agent[];
  editors: Editor[];
  settings: Settings;
  hooks: { on: boolean; error: string | null };
  today: Digest;
  runs: Run[];
  away: (Digest & { minutes: number }) | null;
  counts: { needs: number; working: number };
  platform: string;
}

type Result<T = object> = Promise<({ ok: true } & T) | { error: string }>;

export interface Bridge {
  state(): Promise<AppState>;
  start(spec: { agent: string; cwd: string; prompt: string; queue?: string[]; worktree?: boolean }): Result<{ session: Session }>;
  answer(id: string, optionId: string, text?: string): Result;
  prompt(id: string, text: string): Result;
  enqueue(id: string, text: string): Result;
  dequeue(id: string, index: number): Result;
  sendNext(id: string): Result;
  cancel(id: string): Result;
  close(id: string): Result;
  seen(id: string, turns: number): Result;
  openFolder(id: string): Result;
  openIn(id: string, editor: string): Result;
  run(id: string): Result;
  stopRun(id: string): Result;
  openPreview(id: string): Result;
  merge(id: string): Result<{ sha: string }>;
  discard(id: string): Result;
  workflows(repo: string): Result<{ workflows: WorkflowInfo[]; errors: string[] }>;
  startRun(spec: { repo: string; workflow: number; inputs: Record<string, string> }): Result<{ runId: string }>;
  answerRun(runId: string, step: string, approve: boolean, text?: string): Result;
  cancelRun(runId: string): Result;
  retryRun(runId: string): Result;
  pickRepo(): Result<{ picked: string | null }>;
  setSettings(patch: Partial<Settings>): Result;
  refreshAgents(): Result;
  hooksPlan(): Result<{ plan: { file: string; adds: unknown } }>;
  hooksEnable(): Result;
  hooksDisable(): Result;
  dismissDigest(): Result;
  panelHeight(height: number): void;
  openFull(focusId?: string): void;
  openPanel(focusId?: string): void;
  pillExpand(open: boolean): void;
  hidePanel(): void;
  quit(): void;
  onState(fn: (state: AppState) => void): () => void;
  onFocus(fn: (id: string) => void): () => void;
}

declare global {
  interface Window {
    sochen: Bridge;
  }
}

export const api = (): Bridge => window.sochen;

/** "12s", "4m", "2h", "3d": how long ago, short. */
export function ago(iso: string | null, now = Date.now()): string {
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

/** The folder's own name, for a row's meta line. */
export const folderName = (path: string) => path.split(/[\\/]/).findLast(Boolean) ?? path;

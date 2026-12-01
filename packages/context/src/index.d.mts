/** What every call resolves to when the context server cannot help. */
export type NotAvailable = { available: false; reason: string };

/** A call either helped (`available: true` and its fields) or did not. */
export type Result<T> = ({ available: true } & T) | NotAvailable;

export type ToolEvent = {
  tool: string;
  args?: Record<string, unknown>;
  output?: string;
  isError?: boolean;
  thought?: string;
};

export type KeptStep = { step: number; tokens: number; action: string; why: string; text: string };

export type Compaction = {
  /** Markdown to put in place of the evicted history. */
  summary: string;
  kept: KeptStep[];
  keptTokens: number;
  evictedSteps: number;
  evictedTokens: number;
  /** Things still in memory but not restored; one `recall` away. */
  inMemory: string[];
};

export interface ContextClient {
  startSession(session: { repo: string; harness?: string; model?: string; root?: string }): Promise<Result<{ sessionId: string }>>;
  addEvents(sessionId: string, events: ToolEvent[]): Promise<Result<{ steps: number }>>;
  compact(sessionId: string, options?: { keepRecentTokens?: number; budgetTokens?: number }): Promise<Result<Compaction>>;
  recall(sessionId: string, query: string, options?: { k?: number }): Promise<Result<{ items: KeptStep[] }>>;
  check(sessionId: string, command: string): Promise<Result<{ warning: string | null }>>;
  endSession(sessionId: string, options?: { resolved?: boolean }): Promise<Result<{ learned: Record<string, number> | null }>>;
}

export interface Context extends ContextClient {
  /** False when the server never started, has exited or was closed. */
  readonly available: boolean;
  /** Why it is not available, or null. */
  readonly reason: string | null;
  /** `http://127.0.0.1:<port>`, or null when it never started. */
  readonly baseUrl: string | null;
  /** Stop the server. Safe to call more than once. */
  close(): Promise<void>;
}

export type SpawnLike = (
  command: string,
  args: string[],
  options: { env: Record<string, string>; stdio: unknown; windowsHide: boolean },
) => import("node:child_process").ChildProcess;

export interface StartOptions {
  /** A path from settings, `{ command, args }`, or null for the app's own copy, then PATH. */
  binary?: string | { command: string; args?: string[] } | null;
  /** The app's data folder; the database goes in `context/` inside it. */
  dataDir: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  spawn?: SpawnLike;
  fetch?: typeof globalThis.fetch;
  /** How long to wait for /healthz. Default 15000. */
  startTimeoutMs?: number;
  /** Per-call timeout. Default 5000; compaction gets at least 20000. */
  timeoutMs?: number;
  /** Starts to try when the server exits early (a lost race for its port). Default 3. */
  attempts?: number;
  /** Process the server watches; it stops once that process is gone. Default: this process. */
  parentPid?: number;
}

export declare const HOST: "127.0.0.1";
export declare const BINARY_NAMES: string[];

export declare function startContext(options: StartOptions): Promise<Context>;

export declare function createClient(options: {
  baseUrl: string;
  token: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  down?: () => string | null;
}): ContextClient;

export declare function notAvailable(reason: unknown): NotAvailable;

/** Where a binary was found: the settings path, the app's own copy, a cargo build from source, or PATH. */
export type BinaryVia = "settings" | "bundled" | "build" | "path";

export type BinaryCandidate = { path: string; via: "bundled" | "build" };

export declare const BUNDLED_NAME: "pagefault-server";

/** The app's own copy: `<resources>/pagefault/pagefault-server[.exe]`, then cargo's release and debug builds in this checkout. */
export declare function bundledCandidates(options?: {
  platform?: NodeJS.Platform;
  resourcesPath?: string | undefined;
  repoRoot?: string | null;
}): BinaryCandidate[];

export declare function findBinary(options?: {
  path?: string | null;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  bundled?: BinaryCandidate[];
}): { command: string; via: BinaryVia } | { command: null; reason: string };

export declare function databasePath(dataDir: string): string;

export declare function serverEnv(
  base: Record<string, string | undefined>,
  options: { port: number; token: string; db: string; parentPid?: number },
): Record<string, string>;

export declare function freePort(host?: string): Promise<number>;

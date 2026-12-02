export declare const hasSqlite: boolean;

/** One row of the append-only log. */
export type StoredEvent = {
  id: number;
  ts: string;
  taskId: string | null;
  kind: string;
  payload: Record<string, unknown>;
};

export type NewEvent = {
  kind: string;
  taskId?: string | null;
  payload?: Record<string, unknown>;
  /** ISO time; defaults to now. */
  ts?: string | null;
};

export type TaskStatus = "open" | "working" | "done" | "merged" | "discarded" | "closed";

export type Task = {
  id: string;
  title: string;
  agent: string | null;
  status: TaskStatus;
  verdict: "green" | "red" | "unknown" | null;
  project: string | null;
  lastPrompt: string | null;
  lastReply: string | null;
  createdAt: string;
  updatedAt: string;
};

export type NeedsYou = Task & { tier: 0 | 1; reason: string; since: string };

export type Project = { path: string; firstSeen: string; lastSeen: string };

export type SearchHit = { task: Task; field: "title" | "prompt" | "reply"; snippet: string };

export type TaskUi = { taskId: string; state: Record<string, unknown>; visitedAt: string };

/** A local WebAuthn credential: its public key only (SPKI DER, base64url). */
export type Passkey = {
  credentialId: string;
  publicKey: string;
  alg: number;
  signCount: number;
  user: string | null;
  createdAt: string;
  usedAt: string | null;
};

/** An inbox message as it was recorded, with where it is now. */
export type InboxRow = Record<string, unknown> & {
  id: string;
  thread: string;
  at: string;
  state: string;
  reason: string | null;
  read: boolean;
  updatedAt: string;
};

export type Migration ={ version: number; name: string; sql: string };

export declare function migrations(dir?: URL): Migration[];

export declare function ftsQuery(text: string): string;

export interface Store {
  readonly path: string;
  readonly version: number;
  /** Goes up with each event appended and each transaction committed in this process: keep a read until it moves. */
  readonly revision: number;
  /** The underlying connection (node:sqlite DatabaseSync). */
  readonly db: import("node:sqlite").DatabaseSync;
  /** A prepared statement, cached per store. */
  sql(text: string): import("node:sqlite").StatementSync;
  /**
   * Run `fn` as one write transaction; nested calls become savepoints.
   * `fn` must be synchronous.
   */
  transaction<T>(fn: () => T): T;
  appendEvent(event: NewEvent): StoredEvent;
  events(options?: { since?: string | null; taskId?: string | null; limit?: number }): StoredEvent[];
  listTasks(options?: { status?: TaskStatus | null; project?: string | null; limit?: number }): Task[];
  listProjects(): Project[];
  needsYou(): NeedsYou[];
  search(text: string, options?: { limit?: number; mark?: [string, string] }): SearchHit[];
  /** Where the person was in a task, from its latest "ui" event. */
  taskUi(taskId: string): TaskUi | null;
  recentTaskUi(options?: { limit?: number }): TaskUi[];
  passkeys(): Passkey[];
  /** The newest `limit` inbox messages, oldest first (migrations/0006_inbox.sql). */
  inbox(options?: { limit?: number }): InboxRow[];
  inboxMessage(id: string): InboxRow | null;
  /** Tasks that take messages from the person's own agents without asking first. */
  inboxAuto(): string[];
  wasNotified(key: string): boolean;
  close(): void;
}

export declare function openStore(path: string, options?: { now?: () => number }): Store;

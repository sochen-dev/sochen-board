/**
 * The local store: one SQLite file on this computer.
 *
 * An append-only `events` table is the record of what happened. Tasks,
 * projects, the "needs you" list and the search index are projections
 * that the schema's triggers derive from it as events are appended (see
 * migrations/0001_init.sql), so every row shown can be traced back to the
 * events behind it.
 *
 * The workflow tables (runs, steps, attempts, the outbox and the rest, in
 * migrations/0002_orchestrator.sql) belong to @sochen/orchestrator. It
 * changes them only inside `transaction()`, and appends an event in the
 * same transaction for every change, so the log still explains each row.
 *
 * Built on Node's own SQLite (`node:sqlite`, DatabaseSync): no native
 * module to compile, nothing to download. Nothing here opens a network
 * connection.
 *
 * Schema changes are plain-SQL files in migrations/, named
 * `NNNN_name.sql`, applied in order inside a transaction each and
 * recorded in `schema_version`.
 */
import { readdirSync, readFileSync } from "node:fs";

let sqlite = null;
try {
  // node:sqlite prints an ExperimentalWarning on import on some Node
  // versions; the boot banner is not the place for it.
  const emit = process.emitWarning;
  process.emitWarning = (w, ...rest) => {
    if (String(w).includes("SQLite")) return undefined;
    return emit.call(process, w, ...rest);
  };
  try {
    sqlite = await import("node:sqlite");
  } finally {
    process.emitWarning = emit;
  }
} catch {
  sqlite = null;
}

export const hasSqlite = sqlite !== null;

const MIGRATIONS = new URL("../migrations/", import.meta.url);
const MIGRATION_FILE = /^(\d+)_([\w-]+)\.sql$/;

/** The migrations shipped with this package, in order: `{ version, name, sql }`. */
export function migrations(dir = MIGRATIONS) {
  return readdirSync(dir)
    .map((file) => ({ file, m: MIGRATION_FILE.exec(file) }))
    .filter(({ m }) => m)
    .map(({ file, m }) => ({ version: Number(m[1]), name: m[2], sql: readFileSync(new URL(file, dir), "utf8") }))
    .sort((a, b) => a.version - b.version);
}

/** Apply every migration newer than the database. Returns the versions applied. */
function migrate(db, list, now) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  const current = db.prepare("SELECT coalesce(max(version), 0) AS v FROM schema_version").get().v;
  const record = db.prepare("INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)");
  const applied = [];
  for (const { version, name, sql } of list) {
    if (version <= current) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(sql);
      record.run(version, name, now());
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw new Error(`migration ${version}_${name} failed: ${err.message}`);
    }
    applied.push(version);
  }
  return applied;
}

const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
};

const eventRow = (r) => ({ id: r.id, ts: r.ts, taskId: r.task_id, kind: r.kind, payload: parse(r.payload) });

const taskRow = (r) => ({
  id: r.id,
  title: r.title,
  agent: r.agent,
  status: r.status,
  verdict: r.verdict,
  project: r.project ?? null,
  lastPrompt: r.last_prompt,
  lastReply: r.last_reply,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** Inbox states that still wait on someone: never left out of a read of the inbox. */
export const INBOX_PENDING = ["held", "queued", "asked", "sending"];
const inboxRow = (r) => ({ ...parse(r.message), state: r.state, reason: r.reason ?? null, read: r.read === 1, updatedAt: r.updated_at, approvedBy: r.approved_by ?? null });

const TASK_COLUMNS =`t.id, t.title, t.agent, t.status, t.verdict, t.last_prompt, t.last_reply,
  t.created_at, t.updated_at, p.path AS project`;

/**
 * Turn what a person typed into an FTS5 query that cannot be a syntax
 * error: every word is quoted and matched as a prefix, all must match.
 */
export function ftsQuery(text) {
  const words = String(text ?? "").match(/[\p{L}\p{N}_]+/gu) ?? [];
  return words.map((w) => `"${w}"*`).join(" ");
}

class Store {
  constructor(db, path, now) {
    this.db = db;
    this.path = path;
    this.now = now;
    this.statements = new Map();
    this.closed = false;
    this.depth = 0; // how deep in transaction() we are
    // Goes up with every event appended and every transaction committed in
    // this process, so a caller can keep a read until the store changes.
    this.revision = 0;
  }

  /** A prepared statement, made once per store. */
  sql(text) {
    let statement = this.statements.get(text);
    if (!statement) {
      statement = this.db.prepare(text);
      this.statements.set(text, statement);
    }
    return statement;
  }

  /**
   * Run `fn` as one write transaction: everything it writes commits
   * together, or none of it does. A call inside another joins it as a
   * savepoint, so an inner failure the caller catches undoes only its own
   * writes. `fn` must be synchronous: node:sqlite is, and an await inside
   * would let other writes in between.
   */
  transaction(fn) {
    const outer = this.depth === 0;
    const savepoint = `sp${this.depth}`;
    const undo = () => this.db.exec(outer ? "ROLLBACK" : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
    this.db.exec(outer ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
    this.depth++;
    try {
      const result = fn();
      if (result && typeof result.then === "function") throw new Error("a transaction must be synchronous");
      this.db.exec(outer ? "COMMIT" : `RELEASE ${savepoint}`);
      if (outer) this.revision++;
      return result;
    } catch (err) {
      try {
        undo();
      } catch {
        // a failed COMMIT has already ended the transaction
      }
      throw err;
    } finally {
      this.depth--;
    }
  }

  /** The schema version this database is at. */
  get version() {
    return this.sql("SELECT coalesce(max(version), 0) AS v FROM schema_version").get().v;
  }

  /**
   * Append one event. `payload` is any JSON object; see the migration for
   * the fields the projections read. Returns the stored event.
   */
  appendEvent({ kind, taskId = null, payload = {}, ts = null } = {}) {
    if (typeof kind !== "string" || !kind.trim()) throw new Error("an event needs a kind");
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("an event's payload must be an object");
    }
    const at = ts ?? new Date(this.now()).toISOString();
    const row = this.sql("INSERT INTO events (ts, task_id, kind, payload) VALUES (?, ?, ?, ?) RETURNING *").get(
      at,
      taskId === null || taskId === undefined ? null : String(taskId),
      kind,
      JSON.stringify(payload),
    );
    this.revision++;
    return eventRow(row);
  }

  /** Events in the order they were appended, optionally since a time or for one task. */
  events({ since = null, taskId = null, limit = -1 } = {}) {
    const where = [];
    const args = [];
    if (since) {
      where.push("ts >= ?");
      args.push(since);
    }
    if (taskId !== null && taskId !== undefined) {
      where.push("task_id = ?");
      args.push(String(taskId));
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    return this.sql(`SELECT * FROM events ${clause} ORDER BY id LIMIT ?`).all(...args, limit).map(eventRow);
  }

  /** Tasks, most recently active first. */
  listTasks({ status = null, project = null, limit = 200 } = {}) {
    const where = [];
    const args = [];
    if (status) {
      where.push("t.status = ?");
      args.push(status);
    }
    if (project) {
      where.push("p.path = ?");
      args.push(project);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    return this.sql(
      `SELECT ${TASK_COLUMNS} FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
       ${clause} ORDER BY t.updated_at DESC, t.rowid DESC LIMIT ?`,
    )
      .all(...args, limit)
      .map(taskRow);
  }

  /** Projects, most recently active first. */
  listProjects() {
    return this.sql("SELECT path, first_seen, last_seen FROM projects ORDER BY last_seen DESC")
      .all()
      .map((r) => ({ path: r.path, firstSeen: r.first_seen, lastSeen: r.last_seen }));
  }

  /** What waits on the person: blocked first, then the longest waiting. */
  needsYou() {
    return this.sql(
      `SELECT ${TASK_COLUMNS}, n.tier, n.reason, n.since
       FROM needs_you n JOIN tasks t ON t.id = n.id LEFT JOIN projects p ON p.id = t.project_id
       ORDER BY n.tier, n.since`,
    )
      .all()
      .map((r) => ({ ...taskRow(r), tier: r.tier, reason: r.reason, since: r.since }));
  }

  /**
   * Tasks whose title, prompts or replies match `text`, best match first.
   * Each hit carries the field that matched and a snippet with the match
   * between `mark[0]` and `mark[1]`.
   */
  search(text, { limit = 20, mark = ["[", "]"] } = {}) {
    const query = ftsQuery(text);
    if (!query) return [];
    const rows = this.sql(
      `SELECT task_id, field, snippet(search, 2, ?, ?, '…', 12) AS snippet
       FROM search WHERE search MATCH ? ORDER BY bm25(search) LIMIT ?`,
    ).all(mark[0], mark[1], query, limit * 5);
    const hits = [];
    const seen = new Set();
    for (const r of rows) {
      if (seen.has(r.task_id)) continue;
      seen.add(r.task_id);
      const task = this.sql(
        `SELECT ${TASK_COLUMNS} FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = ?`,
      ).get(r.task_id);
      if (task) hits.push({ task: taskRow(task), field: r.field, snippet: r.snippet });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  /** Where the person was in a task (see migrations/0003_desktop.sql), or null. */
  taskUi(taskId) {
    const row = this.sql("SELECT state, visited_at FROM task_ui WHERE task_id = ?").get(String(taskId));
    return row ? { taskId: String(taskId), state: parse(row.state), visitedAt: row.visited_at } : null;
  }

  /** The tasks the person was last in, most recent first. */
  recentTaskUi({ limit = 20 } = {}) {
    return this.sql("SELECT task_id, state, visited_at FROM task_ui ORDER BY visited_at DESC, rowid DESC LIMIT ?")
      .all(limit)
      .map((r) => ({ taskId: r.task_id, state: parse(r.state), visitedAt: r.visited_at }));
  }

  /** The local credentials registered for confirming risky actions. */
  passkeys() {
    return this.sql("SELECT * FROM passkeys ORDER BY created_at").all().map((r) => ({
      credentialId: r.credential_id,
      publicKey: r.public_key,
      alg: r.alg,
      signCount: r.sign_count,
      user: r.user_name,
      createdAt: r.created_at,
      usedAt: r.used_at,
    }));
  }

  /**
   * The inbox (see migrations/0006_inbox.sql): the newest `limit`
   * messages, and every one still waiting on someone however old
   * (INBOX_PENDING; 0007_inbox_pending.sql), oldest first, each with where
   * it is now and whether the person has read its thread.
   */
  inbox({ limit = 500 } = {}) {
    return this.sql(
      `SELECT *, rowid AS seq FROM inbox_messages
       WHERE rowid IN (SELECT rowid FROM inbox_messages ORDER BY at DESC, rowid DESC LIMIT ?)
          OR state IN (${INBOX_PENDING.map(() => "?").join(", ")})
       ORDER BY at, seq`,
    )
      .all(limit, ...INBOX_PENDING)
      .map(inboxRow);
  }

  /** One message, or null. */
  inboxMessage(id) {
    const row = this.sql("SELECT * FROM inbox_messages WHERE id = ?").get(String(id));
    return row ? inboxRow(row) : null;
  }

  /** The tasks that take messages from the person's own agents without asking first. */
  inboxAuto() {
    return this.sql("SELECT task_id FROM inbox_auto WHERE auto = 1").all().map((r) => r.task_id);
  }

  /** Whether the OS was already told about this item. */
  wasNotified(key) {
    return Boolean(this.sql("SELECT 1 AS hit FROM notified WHERE key = ?").get(String(key)));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    // Fold the write-ahead log back in, so the file is whole on its own.
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // another connection holds it; SQLite checkpoints later
    }
    this.statements.clear();
    this.db.close();
  }
}

/**
 * Open (or create) the store at `path`, bringing its schema up to date.
 * `:memory:` gives a throwaway store.
 */
export function openStore(path, { now = () => Date.now() } = {}) {
  if (!sqlite) throw new Error("the store needs Node 22.13+ (built-in SQLite)");
  const db = new sqlite.DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    migrate(db, migrations(), () => new Date(now()).toISOString());
  } catch (err) {
    db.close();
    throw err;
  }
  return new Store(db, path, now);
}

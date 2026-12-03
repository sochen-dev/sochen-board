/**
 * The team relay: a mailbox per team that stores and forwards ciphertext.
 *
 * It knows a team by a random id and a member by an Ed25519 public key
 * (plus the X25519 key teammates wrap new team keys to). It never sees a
 * team key or a plaintext: messages, invites and key wraps arrive sealed
 * on the members' own computers, and it hands them back as they came.
 * It keeps no accounts, no emails, no analytics and no request log.
 *
 * What it does keep, in one SQLite file: teams (id, owner key, created),
 * members (keys, joined, how far each has read), open invites (an id, a
 * hash of the invite's server half, the sealed blob, an expiry), messages
 * (sequence, team, sender, optional recipient, time, size, blob) and,
 * for ten minutes, the nonces of signed requests.
 *
 * A message is deleted once every member has read past it, or after the
 * retention time, whichever comes first. A member who leaves or is
 * removed takes their messages and invites with them; the last one out
 * deletes the team.
 */
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createHash, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { ID_PATTERN, KEY_PATTERN, MAX_SKEW_MS, unb64u, verifyRequest } from "./protocol.mjs";

export const DEFAULT_LIMITS = {
  maxBody: 320 * 1024, // one request
  maxBlob: 300 * 1024, // one sealed message
  teamBytes: 64 * 1024 * 1024, // everything waiting in one team's mailbox
  maxMembers: 50,
  maxInvites: 20, // open at once, per team
  // A post-quantum invite carries the inviter's ML-KEM and ML-DSA keys (about 6 KiB
  // sealed); apps keep invites under 8 KiB for older relays, this leaves room.
  maxInviteBlob: 16 * 1024,
  inviteTtlMs: 24 * 3_600_000,
  maxInviteTtlMs: 7 * 24 * 3_600_000,
  retentionMs: 30 * 24 * 3_600_000,
  maxWaitMs: 30_000,
  pageSize: 200,
  keyRate: { burst: 90, perSecond: 1 },
  ipRate: { burst: 180, perSecond: 3 },
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  team TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  box TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  cursor INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (team, key)
);
CREATE TABLE IF NOT EXISTS invites (
  team TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  auth_hash TEXT NOT NULL,
  blob TEXT NOT NULL,
  created_by TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (team, id)
);
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  team TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  sender TEXT NOT NULL,
  recipient TEXT,
  at INTEGER NOT NULL,
  size INTEGER NOT NULL,
  blob TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_team ON messages (team, seq);
CREATE TABLE IF NOT EXISTS nonces (
  key TEXT NOT NULL,
  nonce TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (key, nonce)
);
`;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const fail = (status, message) => {
  throw new HttpError(status, message);
};

const sha256hex = (buf) => createHash("sha256").update(buf).digest("hex");

function sameHex(a, b) {
  const x = Buffer.from(String(a), "hex");
  const y = Buffer.from(String(b), "hex");
  return x.length === 32 && y.length === 32 && timingSafeEqual(x, y);
}

/**
 * The address a request is rate-limited by. Behind the operator's own
 * proxy (`trustProxy`), the last X-Forwarded-For entry, the one that proxy
 * appended; earlier entries are whatever the client sent. Otherwise the
 * socket's address, and the header is ignored.
 */
export function clientAddress(req, trustProxy = false) {
  const socket = req.socket?.remoteAddress ?? "";
  if (!trustProxy) return socket;
  const hops = String(req.headers?.["x-forwarded-for"] ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  return hops.at(-1) || socket;
}

const ROUTES = [
  ["POST", /^\/v1\/teams$/, "createTeam"],
  ["GET", /^\/v1\/teams\/([^/]+)\/members$/, "members"],
  ["DELETE", /^\/v1\/teams\/([^/]+)\/members\/([^/]+)$/, "removeMember"],
  ["POST", /^\/v1\/teams\/([^/]+)\/invites$/, "createInvite"],
  ["GET", /^\/v1\/teams\/([^/]+)\/invites$/, "invites"],
  ["DELETE", /^\/v1\/teams\/([^/]+)\/invites\/([^/]+)$/, "revokeInvite"],
  ["POST", /^\/v1\/teams\/([^/]+)\/join$/, "join"],
  ["POST", /^\/v1\/teams\/([^/]+)\/messages$/, "post"],
  ["GET", /^\/v1\/teams\/([^/]+)\/messages$/, "fetch"],
];

/**
 * The relay without a listener: `handle(req, res)` for node:http, plus
 * `prune()` and `close()`. `now` is injectable for tests.
 */
export function createSync({ db: file = ":memory:", now = () => Date.now(), limits = {}, trustProxy = false, log = () => {} } = {}) {
  const L = { ...DEFAULT_LIMITS, ...limits };
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(SCHEMA);
  const q = (text) => db.prepare(text);
  const waiters = new Map(); // team → Set of wake functions
  const buckets = new Map(); // "key:…" or "ip:…" → { tokens, at }
  let closed = false;

  const tx = (fn) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      db.exec("COMMIT");
      return r;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };

  /** A token bucket per key and per address; false when it is empty. */
  function take(id, { burst, perSecond }, cost = 1) {
    const t = now();
    const b = buckets.get(id) ?? { tokens: burst, at: t };
    b.tokens = Math.min(burst, b.tokens + ((t - b.at) / 1000) * perSecond);
    b.at = t;
    buckets.set(id, b);
    if (b.tokens < cost) return false;
    b.tokens -= cost;
    if (buckets.size > 50_000) {
      for (const [k, v] of buckets) if (v.tokens >= burst) buckets.delete(k);
    }
    return true;
  }

  const seen = (key, nonce) => {
    try {
      q("INSERT INTO nonces (key, nonce, at) VALUES (?, ?, ?)").run(key, nonce, now());
      return false;
    } catch {
      return true; // the primary key says it was used
    }
  };

  function wake(team) {
    const set = waiters.get(team);
    if (!set) return;
    waiters.delete(team);
    for (const fn of set) fn();
  }

  const member = (team, key) => q("SELECT * FROM members WHERE team = ? AND key = ?").get(team, key);
  const teamRow = (team) => q("SELECT * FROM teams WHERE id = ?").get(team);

  /** The signer must be a member of the team; a missing team looks the same. */
  function mustBeMember(team, key) {
    if (!ID_PATTERN.test(team)) fail(404, "no such team");
    const m = member(team, key);
    if (!m) fail(403, "not a member of this team");
    return m;
  }

  function membersOf(team) {
    const owner = teamRow(team)?.owner;
    return q("SELECT key, box, joined_at FROM members WHERE team = ? ORDER BY joined_at, key").all(team)
      .map((m) => ({ key: m.key, box: m.box, joinedAt: m.joined_at, owner: m.key === owner }));
  }

  const handlers = {
    createTeam(signer, _params, body) {
      const { team, box } = body;
      if (!ID_PATTERN.test(String(team))) fail(400, "a team id is 16 random bytes in base64url");
      if (!KEY_PATTERN.test(String(box))) fail(400, "a box key is 32 bytes in base64url");
      tx(() => {
        if (teamRow(team)) fail(409, "that team id is taken");
        q("INSERT INTO teams (id, owner, created_at) VALUES (?, ?, ?)").run(team, signer, now());
        q("INSERT INTO members (team, key, box, joined_at) VALUES (?, ?, ?, ?)").run(team, signer, box, now());
      });
      return { status: 201, body: { team, members: membersOf(team) } };
    },

    members(signer, [team]) {
      mustBeMember(team, signer);
      return { body: { members: membersOf(team) } };
    },

    removeMember(signer, [team, key]) {
      mustBeMember(team, signer);
      const owner = teamRow(team).owner;
      if (key !== signer && signer !== owner) fail(403, "only the team's owner removes someone else");
      if (!member(team, key)) fail(404, "not a member");
      const left = tx(() => {
        q("DELETE FROM members WHERE team = ? AND key = ?").run(team, key);
        q("DELETE FROM messages WHERE team = ? AND (sender = ? OR recipient = ?)").run(team, key, key);
        q("DELETE FROM invites WHERE team = ? AND created_by = ?").run(team, key);
        const rest = q("SELECT key FROM members WHERE team = ? ORDER BY joined_at, key").all(team);
        if (!rest.length) q("DELETE FROM teams WHERE id = ?").run(team);
        else if (key === owner) q("UPDATE teams SET owner = ? WHERE id = ?").run(rest[0].key, team);
        return rest.length;
      });
      wake(team);
      return { body: { removed: key, teamDeleted: left === 0 } };
    },

    createInvite(signer, [team], body) {
      mustBeMember(team, signer);
      const { id, auth, blob } = body;
      if (!ID_PATTERN.test(String(id))) fail(400, "an invite id is 16 random bytes in base64url");
      if (!/^[0-9a-f]{64}$/.test(String(auth))) fail(400, "auth is a sha256 in hex");
      if (typeof blob !== "string" || !blob || blob.length > L.maxInviteBlob) fail(413, "invite too large");
      const ttl = Math.min(Math.max(60_000, Number(body.ttlMs) || L.inviteTtlMs), L.maxInviteTtlMs);
      tx(() => {
        q("DELETE FROM invites WHERE team = ? AND expires_at < ?").run(team, now());
        const open = q("SELECT count(*) AS n FROM invites WHERE team = ?").get(team).n;
        if (open >= L.maxInvites) fail(429, "too many open invites; revoke one first");
        q("INSERT INTO invites (team, id, auth_hash, blob, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?)").run(team, id, auth, blob, signer, now() + ttl);
      });
      return { status: 201, body: { id, expiresAt: now() + ttl } };
    },

    /** The invites still open: ids and expiry only, so a member sees which of theirs are unused. */
    invites(signer, [team]) {
      mustBeMember(team, signer);
      const rows = q("SELECT id, created_by, expires_at FROM invites WHERE team = ? AND expires_at >= ? ORDER BY expires_at").all(team, now());
      return { body: { invites: rows.map((r) => ({ id: r.id, createdBy: r.created_by, expiresAt: r.expires_at })) } };
    },

    /** Only whoever made the invite, or the team's owner, may revoke it. */
    revokeInvite(signer, [team, id]) {
      mustBeMember(team, signer);
      const row = q("SELECT created_by FROM invites WHERE team = ? AND id = ?").get(team, id);
      if (row && row.created_by !== signer && teamRow(team).owner !== signer) fail(403, "only whoever made an invite, or the team's owner, revokes it");
      q("DELETE FROM invites WHERE team = ? AND id = ?").run(team, id);
      return { body: { revoked: id } };
    },

    join(signer, [team], body) {
      // Every way an invite can be wrong gets the same answer.
      const refuse = () => fail(403, "that invite is not valid: it was used, it expired, or it was revoked");
      if (!ID_PATTERN.test(team) || !teamRow(team)) refuse();
      const { invite, auth, box } = body;
      if (!KEY_PATTERN.test(String(box))) fail(400, "a box key is 32 bytes in base64url");
      const secret = unb64u(auth);
      if (secret.length !== 32 || !ID_PATTERN.test(String(invite))) refuse();
      const result = tx(() => {
        const row = q("SELECT * FROM invites WHERE team = ? AND id = ?").get(team, invite);
        if (!row || row.expires_at < now() || !sameHex(row.auth_hash, sha256hex(secret))) refuse();
        if (member(team, signer)) fail(409, "already a member");
        const count = q("SELECT count(*) AS n FROM members WHERE team = ?").get(team).n;
        if (count >= L.maxMembers) fail(429, "this team is full");
        // One use: the invite is gone the moment it works.
        q("DELETE FROM invites WHERE team = ? AND id = ?").run(team, invite);
        q("INSERT INTO members (team, key, box, joined_at) VALUES (?, ?, ?, ?)").run(team, signer, box, now());
        return { blob: row.blob };
      });
      wake(team);
      return { status: 201, body: { ...result, members: membersOf(team) } };
    },

    post(signer, [team], body) {
      mustBeMember(team, signer);
      const { blob } = body;
      const to = body.to ?? null;
      if (typeof blob !== "string" || !blob) fail(400, "a message needs a blob");
      if (blob.length > L.maxBlob) fail(413, "message too large");
      if (to !== null && !member(team, String(to))) fail(404, "the recipient is not a member");
      const seq = tx(() => {
        const used = q("SELECT coalesce(sum(size), 0) AS n FROM messages WHERE team = ?").get(team).n;
        if (used + blob.length > L.teamBytes) fail(413, "this team's mailbox is full until members catch up");
        return Number(q("INSERT INTO messages (team, sender, recipient, at, size, blob) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq").get(team, signer, to, now(), blob.length, blob).seq);
      });
      wake(team);
      return { status: 201, body: { seq } };
    },

    async fetch(signer, [team], _body, url, req) {
      mustBeMember(team, signer);
      const after = Math.max(0, Number.parseInt(url.searchParams.get("after") ?? "0", 10) || 0);
      const wait = Math.min(Math.max(0, Number(url.searchParams.get("wait")) || 0) * 1000, L.maxWaitMs);
      // Asking for what comes after `after` says everything up to it arrived.
      q("UPDATE members SET cursor = max(cursor, ?) WHERE team = ? AND key = ?").run(after, team, signer);
      const read = () =>
        q(`SELECT seq, sender, recipient, at, blob FROM messages
           WHERE team = ? AND seq > ? AND (recipient IS NULL OR recipient = ?)
           ORDER BY seq LIMIT ?`).all(team, after, signer, L.pageSize + 1);
      let rows = read();
      if (!rows.length && wait > 0 && !closed) {
        await new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            waiters.get(team)?.delete(finish);
            resolve();
          };
          const timer = setTimeout(finish, wait);
          if (!waiters.has(team)) waiters.set(team, new Set());
          waiters.get(team).add(finish);
          req.on("close", finish);
        });
        // Removed while waiting: nothing more for them.
        if (closed || !member(team, signer)) fail(403, "not a member of this team");
        rows = read();
      }
      const more = rows.length > L.pageSize;
      const messages = rows.slice(0, L.pageSize).map((r) => ({ seq: Number(r.seq), from: r.sender, to: r.recipient, at: r.at, blob: r.blob }));
      return { body: { messages, more } };
    },
  };

  /** Drop what everyone has read, what is past retention, old nonces and expired invites. */
  function prune() {
    const t = now();
    q("DELETE FROM messages WHERE at < ?").run(t - L.retentionMs);
    q("DELETE FROM messages WHERE seq <= (SELECT min(cursor) FROM members m WHERE m.team = messages.team)").run();
    q("DELETE FROM nonces WHERE at < ?").run(t - 2 * MAX_SKEW_MS);
    q("DELETE FROM invites WHERE expires_at < ?").run(t);
  }

  function send(res, status, body, extra = {}) {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(text), ...extra });
    res.end(text);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const declared = Number(req.headers["content-length"] ?? 0);
      if (declared > L.maxBody) return reject(new HttpError(413, "request too large"));
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        size += c.length;
        if (size > L.maxBody) {
          reject(new HttpError(413, "request too large"));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  async function handle(req, res) {
    try {
      const url = new URL(req.url, "http://relay.invalid");
      // The relay may sit under a path prefix; routes start at /v1/.
      const at = url.pathname.indexOf("/v1/");
      const path = at >= 0 ? url.pathname.slice(at) : url.pathname;
      if (req.method === "GET" && path === "/v1/health") return send(res, 200, { ok: true, service: "sochen-sync", version: 1 });
      const address = clientAddress(req, trustProxy);
      if (!take(`ip:${address}`, L.ipRate)) return send(res, 429, { error: "slow down" }, { "retry-after": "5" });
      const route = ROUTES.find(([method, re]) => method === req.method && re.test(path));
      if (!route) return send(res, 404, { error: "not found" });
      const raw = req.method === "GET" || req.method === "DELETE" ? Buffer.alloc(0) : await readBody(req);
      const checked = verifyRequest({ method: req.method, path: req.url, headers: req.headers, body: raw, now: now(), seen });
      if (!checked.ok) return send(res, checked.status, { error: checked.reason });
      if (!take(`key:${checked.key}`, L.keyRate)) return send(res, 429, { error: "slow down" }, { "retry-after": "5" });
      let body = {};
      if (raw.length) {
        try {
          body = JSON.parse(raw.toString("utf8"));
        } catch {
          return send(res, 400, { error: "the body is not JSON" });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) return send(res, 400, { error: "the body is not a JSON object" });
      }
      const params = route[1].exec(path).slice(1).map(decodeURIComponent);
      const out = await handlers[route[2]](checked.key, params, body, url, req);
      return send(res, out.status ?? 200, out.body);
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      // Never the request or its body: only that something broke.
      log(`error: ${err?.code ?? err?.name ?? "unknown"}`);
      if (!res.headersSent) send(res, 500, { error: "server error" });
    }
  }

  const timer = setInterval(() => {
    try {
      prune();
    } catch {
      // the next round tries again
    }
  }, 60_000);
  timer.unref();

  return {
    handle,
    prune,
    db,
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      for (const team of [...waiters.keys()]) wake(team);
      db.close();
    },
  };
}

/**
 * Start the relay on a port. `tls: { cert, key }` (PEM) serves HTTPS
 * itself; otherwise put any TLS-terminating proxy in front.
 */
export function startSync({ port = 8787, host = "127.0.0.1", tls = null, ...options } = {}) {
  const sync = createSync(options);
  const listener = (req, res) => sync.handle(req, res);
  const server = tls ? createTlsServer({ cert: tls.cert, key: tls.key }, listener) : createServer(listener);
  // Long polls hold a request for up to 30 s.
  server.requestTimeout = 60_000;
  server.headersTimeout = 20_000;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const { port: bound } = server.address();
      const shown = host.includes(":") ? `[${host}]` : host;
      resolve({
        url: `${tls ? "https" : "http"}://${shown}:${bound}`,
        server,
        sync,
        close: () =>
          new Promise((done) => {
            sync.close();
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

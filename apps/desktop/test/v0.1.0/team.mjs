// The team module as released in v0.1.0 (git show v0.1.0:apps/desktop/main/team.mjs), for
// the mixed-version tests; only the imports of modules it shares with today are pointed at main/.
/**
 * A team on this computer: membership, keys, the mailbox loop, what
 * teammates shared, and review and run requests.
 *
 * Everything sent to the relay is sealed first (team-crypto.mjs). Who is
 * a teammate is decided here, not by the relay: a key counts once this
 * device has opened a message it signed under the newest team key (or it
 * is the person who invited us). The relay's member list is used only to
 * notice someone has gone; a key the relay lists but nobody has heard
 * from never receives a team key.
 *
 * Removing someone makes a new team key and wraps it to each remaining
 * teammate; when someone leaves on their own, the remaining teammate
 * with the smallest key does the same.
 *
 * An invite never carries the team key. It carries a one-time key; the
 * joiner says hello under it, and the inviter, the only one holding it,
 * wraps the current team key to the joiner's X25519 key and forgets the
 * one-time key. A code and invite that leak after use open nothing.
 *
 * Who may make a key: any current teammate, but only one generation
 * ahead of the newest key here (or the same generation, when two rotate
 * at once). Each key remembers who wrapped it to this device; when that
 * person is dropped, keys they wrapped are discarded and the next
 * rotation replaces them, so a key planted before a removal never
 * outlives it.
 *
 * Nothing here runs an agent. A teammate's request or handoff waits
 * until the person answers it; index.mjs starts the agent on this
 * computer, with this person's own CLI, only after they accept. Inbox
 * messages are handed to inbox.mjs, which holds them for the person.
 */
import { EventEmitter } from "node:events";
import { plainName } from "@sochen/integrations/message.mjs";
import { cleanHandoff } from "../../main/handoff.mjs";
import { cleanShared, fitTasks } from "../../main/team-share.mjs";
import { RelayError, plainHttp, relayClient, relayUrl } from "../../main/team-client.mjs";
import {
  KEY_MISSING, acceptableKey, currentKey, decodeInvite, deviceKeys, encodeInvite, fingerprint, inviteKeys, newDevice, newInvite, keyBase, newTeamKey, open, openFrom, openInvite, randomId, seal, sealInvite, sealTo, unwrap, wrapFor,
} from "./team-crypto.mjs";

const MAX_PATCH = 200_000;
const MAX_TEXT = 20_000;
const MAX_REQUESTS = 60;
// The relay's limit on one sealed message (apps/sync DEFAULT_LIMITS.maxBlob).
const MAX_SEALED = 300 * 1024;
// Direct messages remembered, so the relay cannot replay one (a dismissed request) later.
const SEEN_IDS = 2_000;
// A direct message older than the relay keeps anything is refused.
const MAX_AGE_MS = 30 * 24 * 3_600_000;
// How long after an invite expires its one-time key is kept, for a hello
// sent in time that this computer had not seen yet (it was off).
const PENDING_GRACE_MS = 24 * 3_600_000;
// How far a joiner's clock may run ahead of the invite's expiry.
const CLOCK_SKEW_MS = 5 * 60_000;
// Shown on the Team page when a teammate's new key is more than one generation ahead.
export const MISSED_KEY = "You missed a key change; ask a teammate for a new invite code.";

const text = (v, max) => {
  const s = typeof v === "string" ? v : "";
  return s.length > max ? `${s.slice(0, max)}\n… (cut at ${max} characters)` : s;
};
// A name, title or label from another computer: one plain line, no breaks or control characters.
const short = (v, max) => (typeof v === "string" ? plainName(v, max) : "");

export class Team extends EventEmitter {
  /**
   * @param {object} o
   * @param {ReturnType<import("./team-vault.mjs").createVault>} o.vault
   * @param {(o: { server: string, keys: object }) => { call: Function }} [o.client]
   */
  constructor({ vault, client = relayClient, now = () => Date.now(), log = () => {}, pollWait = 25, membersMs = 30_000, heartbeatMs = 4 * 60_000, publishDelayMs = 1_500, rotateDelayMs = 3_000 }) {
    super();
    this.vault = vault;
    this.makeClient = client;
    this.now = now;
    this.log = log;
    this.pollWait = pollWait;
    this.membersMs = membersMs;
    this.heartbeatMs = heartbeatMs;
    this.publishDelayMs = publishDelayMs;
    this.rotateDelayMs = rotateDelayMs;
    this.data = { device: null, name: null, team: null, notice: null };
    this.running = false;
    this.abort = null;
    this.connection = { state: "idle", error: null, at: null };
    this.lastSent = { tasks: null, at: 0 };
    this.outgoing = null;
    this.publishTimer = null;
    this.heartbeat = null;
    this.saveTimer = null;
    this.lastAnnounce = 0;
    this.membersAt = 0;
    this.leaving = new Set(); // keys this device is removing right now
    this.rotateDue = null; // { n, at }: rotate then, unless a newer key came first
    this.unopened = []; // messages under a key not here yet, tried again when one arrives
    this.rotating = null;
  }

  async load() {
    const saved = await this.vault.load().catch(() => null);
    if (saved && typeof saved === "object") this.data = { device: null, name: null, team: null, notice: null, ...saved };
    if (this.data.team) this.start();
    return this;
  }

  // ── Keys and storage ───────────────────────────────────────────────

  get keys() {
    if (!this.data.device) this.data.device = newDevice();
    if (!this.cachedKeys || this.cachedKeys.key !== this.data.device.sign.public) this.cachedKeys = deviceKeys(this.data.device);
    return this.cachedKeys;
  }

  get me() {
    return this.keys.key;
  }

  persist() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 250);
    this.emit("change");
  }

  flush() {
    clearTimeout(this.saveTimer);
    return this.vault.save(this.data).catch((err) => this.log(`team vault: ${err.message}`));
  }

  relay(server = this.data.team?.server) {
    return this.makeClient({ server, keys: this.keys });
  }

  mustHaveVault() {
    const v = this.vault.available();
    if (!v.ok) throw new Error(v.reason);
  }

  mustHaveTeam() {
    if (!this.data.team) throw new Error("you are not in a team");
    return this.data.team;
  }

  // ── What the pages see ─────────────────────────────────────────────

  view() {
    const t = this.data.team;
    const vault = this.vault.available();
    if (!t) return { available: vault, name: this.data.name, team: null, teammates: [], requests: [], connection: this.connection, notice: this.data.notice };
    const listed = new Map((t.members ?? []).map((m) => [m.key, m]));
    const keys = new Set([...listed.keys(), ...Object.keys(t.roster)]);
    const members = [...keys].map((key) => {
      const r = t.roster[key];
      const m = listed.get(key);
      return {
        key,
        name: key === this.me ? (this.data.name ?? "You") : (r?.name ?? "Not heard from yet"),
        fingerprint: fingerprint(key),
        you: key === this.me,
        owner: Boolean(m?.owner),
        trusted: Boolean(r),
        joinedAt: m?.joinedAt ? new Date(m.joinedAt).toISOString() : null,
        seenAt: r?.seenAt ? new Date(r.seenAt).toISOString() : null,
      };
    }).sort((a, b) => Number(b.you) - Number(a.you) || String(a.joinedAt).localeCompare(String(b.joinedAt)));
    const teammates = Object.entries(t.tasks)
      .filter(([key]) => t.roster[key] && key !== this.me)
      .map(([key, v]) => ({ key, name: t.roster[key].name, at: new Date(v.at).toISOString(), tasks: v.tasks }));
    return {
      available: vault,
      name: this.data.name,
      team: {
        id: t.id,
        name: t.name,
        server: t.server,
        plainHttp: plainHttp(t.server),
        you: this.me,
        fingerprint: fingerprint(this.me),
        owner: members.find((m) => m.you)?.owner ?? t.owner === this.me,
        members,
        invites: (t.invites ?? []).filter((i) => i.expiresAt > this.now()).map((i) => ({ id: i.id, expiresAt: new Date(i.expiresAt).toISOString() })),
        generation: keyBase(t.keys, t.keyFloor),
      },
      teammates,
      requests: t.requests.map((r) => ({ ...r, peerName: t.roster[r.peer]?.name ?? r.peerName ?? "a former teammate" })),
      connection: this.connection,
      notice: this.data.notice,
    };
  }

  /** A teammate's display name, or null for someone this device does not trust. */
  nameOf(key) {
    return this.data.team?.roster[key]?.name ?? null;
  }

  // ── Create, invite, join, leave, remove ────────────────────────────

  setName(name) {
    const clean = String(name ?? "").trim().slice(0, 60);
    if (!clean) throw new Error("say what teammates should call you");
    this.data.name = clean;
    this.persist();
    if (this.data.team) this.announce(true).catch(() => {});
  }

  async create({ server, teamName, name }) {
    this.mustHaveVault();
    if (this.data.team) throw new Error("leave this team first");
    const url = relayUrl(server);
    this.setName(name);
    const id = randomId();
    const team = String(teamName ?? "").trim().slice(0, 60) || "Our team";
    const res = await this.relay(url).call("POST", "/v1/teams", { team: id, box: this.keys.box });
    this.data.notice = null;
    this.data.team = {
      id,
      server: url,
      name: team,
      owner: this.me,
      keys: [newTeamKey(0, this.me)],
      cursor: 0,
      roster: { [this.me]: { name: this.data.name, box: this.keys.box, seenAt: this.now() } },
      members: res.members ?? [],
      removed: [],
      tasks: {},
      requests: [],
      invites: [],
    };
    await this.flush();
    this.start();
    this.emit("change");
    return this.view();
  }

  /**
   * A one-time code for one person. It carries a one-time key (never the
   * team key) sealed with a secret the relay never sees; this device
   * keeps that key until the joiner's hello under it arrives.
   */
  async invite({ ttlMs = 24 * 3_600_000 } = {}) {
    const t = this.mustHaveTeam();
    const { invite, secret } = newInvite();
    const once = newTeamKey(-1, this.me); // generation 0: never a team key
    const blob = sealInvite(secret, { name: t.name, once: { id: once.id, key: once.key }, from: this.me, fromName: this.data.name, fromBox: this.keys.box }, { team: t.id, invite });
    const res = await this.relay().call("POST", `/v1/teams/${t.id}/invites`, { id: invite, auth: inviteKeys(secret).authHash, blob, ttlMs });
    const expiresAt = res.expiresAt ?? this.now() + ttlMs;
    t.invites = [...(t.invites ?? []).filter((i) => i.expiresAt > this.now()), { id: invite, expiresAt }];
    t.pending = [...(t.pending ?? []).filter((p) => p.expiresAt + PENDING_GRACE_MS > this.now()), { invite, id: once.id, n: 0, key: once.key, expiresAt }];
    this.persist();
    return { code: encodeInvite({ server: t.server, team: t.id, invite, secret }), expiresAt: new Date(res.expiresAt ?? this.now() + ttlMs).toISOString() };
  }

  async revokeInvite(id) {
    const t = this.mustHaveTeam();
    // Dead here first, whatever the relay says: its one-time key is forgotten
    // and a hello under it is never welcomed, even from a relay that kept it.
    t.revokedInvites = [...new Set([...(t.revokedInvites ?? []), id])].slice(-100);
    t.pending = (t.pending ?? []).filter((p) => p.invite !== id);
    this.persist();
    await this.relay().call("DELETE", `/v1/teams/${t.id}/invites/${id}`);
    t.invites = (t.invites ?? []).filter((i) => i.id !== id);
    this.persist();
  }

  async join({ code, name }) {
    this.mustHaveVault();
    if (this.data.team) throw new Error("leave this team first");
    const { server, team, invite, secret } = decodeInvite(code);
    const url = relayUrl(server);
    this.setName(name);
    const res = await this.relay(url).call("POST", `/v1/teams/${team}/join`, { invite, auth: inviteKeys(secret).auth, box: this.keys.box });
    let sealed;
    try {
      sealed = openInvite(secret, res.blob, { team, invite });
      if (typeof sealed?.once?.id !== "string" || typeof sealed.once.key !== "string" || typeof sealed.fromBox !== "string") throw new Error("no one-time key");
    } catch {
      // Joined at the relay, but the code's secret does not open its invite: leave again.
      await this.relay(url).call("DELETE", `/v1/teams/${team}/members/${this.me}`).catch(() => {});
      throw new Error("that code does not match its invite; ask for a new one");
    }
    this.data.notice = null;
    this.data.team = {
      id: team,
      server: url,
      name: short(sealed.name, 60) || "Team",
      owner: sealed.from,
      // No team key yet: the inviter wraps it to this device after the hello under the one-time key.
      keys: [],
      joining: { inviter: sealed.from, once: { id: sealed.once.id, n: 0, key: sealed.once.key } },
      cursor: 0,
      roster: {
        [this.me]: { name: this.data.name, box: this.keys.box, seenAt: this.now() },
        [sealed.from]: { name: short(sealed.fromName, 60) || "Teammate", box: sealed.fromBox, seenAt: this.now() },
      },
      members: res.members ?? [],
      removed: [],
      tasks: {},
      requests: [],
      invites: [],
    };
    await this.flush();
    // The loop's first round says hello to the inviter, under the one-time key.
    this.start();
    this.emit("change");
    return this.view();
  }

  async leave() {
    const t = this.mustHaveTeam();
    await this.relay().call("DELETE", `/v1/teams/${t.id}/members/${this.me}`).catch((err) => {
      if (!(err instanceof RelayError && [403, 404].includes(err.status))) throw err;
    });
    this.forget(null);
  }

  /** The owner removes someone: the relay drops their data, and a new team key goes to everyone else. */
  async remove(key) {
    const t = this.mustHaveTeam();
    if (key === this.me) return this.leave();
    this.leaving.add(key);
    try {
      await this.relay().call("DELETE", `/v1/teams/${t.id}/members/${key}`);
      this.drop(key);
      t.members = (t.members ?? []).filter((m) => m.key !== key);
      await this.rotate();
    } finally {
      this.leaving.delete(key);
    }
  }

  /** Stop, and keep the device keys but nothing of the team. */
  forget(notice) {
    this.stop();
    this.data.team = null;
    this.data.notice = notice;
    this.lastSent = { tasks: null, at: 0 };
    this.persist();
  }

  /** Forget a member: their roster entry, what they shared, and every team key they wrapped to us. */
  drop(key) {
    const t = this.data.team;
    delete t.roster[key];
    delete t.tasks[key];
    if (t.heard) delete t.heard[key];
    t.removed = [...new Set([...(t.removed ?? []), key])].slice(-200);
    const theirs = t.keys.filter((k) => k.by === key);
    if (theirs.length) {
      // An inviter's generation nobody else has confirmed is no floor: it may be inflated.
      if (t.provisional !== key) t.keyFloor = keyBase(theirs, t.keyFloor);
      t.keys = t.keys.filter((k) => k.by !== key);
    }
  }

  /** A new team key, wrapped to every teammate this device trusts who is still listed. */
  rotate() {
    // One rotation at a time; a second ask while one runs shares it.
    this.rotating ??= this.rotateNow().finally(() => {
      this.rotating = null;
    });
    return this.rotating;
  }

  async rotateNow() {
    const t = this.mustHaveTeam();
    this.rotateDue = null;
    const next = newTeamKey(keyBase(t.keys, t.keyFloor), this.me);
    // Who is in the team right now, not as of the last look.
    const { members } = await this.relay().call("GET", `/v1/teams/${t.id}/members`);
    t.members = members;
    const listed = new Set(members.map((m) => m.key));
    for (const [key, r] of Object.entries(t.roster)) {
      if (key === this.me || !listed.has(key)) continue;
      const blob = wrapFor(r.box, { kind: "key", key: next }, { team: t.id, from: this.me, signPrivate: this.keys.signPrivate });
      await this.relay().call("POST", `/v1/teams/${t.id}/messages`, { to: key, blob });
    }
    t.keys = [...t.keys, next].slice(-8);
    // Invites carry no team key, so open ones keep working: a joiner gets the newest key.
    this.persist();
    await this.announce(true);
    await this.retryUnopened();
  }

  // ── Sending ────────────────────────────────────────────────────────

  /**
   * Send to the whole team (under the team key), or to one teammate:
   * sealed to their own X25519 key, so no other member can open it.
   */
  async send(body, { to = null } = {}) {
    const t = this.mustHaveTeam();
    const from = this.me;
    const signPrivate = this.keys.signPrivate;
    if (to) {
      const r = to === from ? null : t.roster[to];
      if (!r?.box) throw new Error("pick a teammate");
      const blob = sealTo({ to, toBox: r.box }, body, { team: t.id, from, signPrivate, at: this.now() });
      // Said here, in words, rather than as the relay's 413 after the upload.
      if (blob.length > MAX_SEALED) throw new Error(`that is ${Math.ceil(blob.length / 1024)} KB once sealed; the relay takes at most ${MAX_SEALED / 1024} KB in one message`);
      return this.relay().call("POST", `/v1/teams/${t.id}/messages`, { to, blob });
    }
    const key = currentKey(t.keys);
    // Every key here was discarded (its maker was removed): wait for the next one.
    if (!key) throw new Error("waiting for the team's new key");
    const blob = seal(key, { team: t.id, from, body, signPrivate, at: this.now() });
    return this.relay().call("POST", `/v1/teams/${t.id}/messages`, { to: null, blob });
  }

  /** Say who this is (and what is shared), so teammates trust this key and can wrap keys to it. */
  async announce(force = false) {
    const t = this.data.team;
    if (!t) return;
    if (!force && this.now() - this.lastAnnounce < 10_000) return;
    this.lastAnnounce = this.now();
    if (t.joining) {
      // Still joining: only the inviter holds the one-time key this hello is sealed with.
      const blob = seal(t.joining.once, { team: t.id, from: this.me, body: { kind: "join", name: this.data.name ?? "Teammate", box: this.keys.box }, signPrivate: this.keys.signPrivate, at: this.now() });
      await this.relay().call("POST", `/v1/teams/${t.id}/messages`, { to: t.joining.inviter, blob });
      return;
    }
    if (!currentKey(t.keys)) return;
    await this.send({ kind: "hello", name: this.data.name ?? "Teammate", box: this.keys.box });
    if (this.outgoing) await this.sendTasks(true);
  }

  /** What to share now; sent shortly after the last change, and again with each heartbeat. */
  publish(tasks) {
    this.outgoing = fitTasks(tasks);
    if (!this.data.team) return;
    clearTimeout(this.publishTimer);
    this.publishTimer = setTimeout(() => this.sendTasks(false).catch((err) => this.log(`team: ${err.message}`)), this.publishDelayMs);
  }

  async sendTasks(force) {
    if (!this.data.team || !this.outgoing || !currentKey(this.data.team.keys)) return;
    const body = JSON.stringify(this.outgoing);
    if (!force && body === this.lastSent.tasks) return;
    await this.send({ kind: "tasks", tasks: this.outgoing });
    this.lastSent = { tasks: body, at: this.now() };
  }

  // ── Requests: review and borrow ────────────────────────────────────

  mustBeTeammate(key) {
    const t = this.mustHaveTeam();
    if (key === this.me || !t.roster[key]) throw new Error("pick a teammate");
    return t;
  }

  addRequest(r) {
    const t = this.data.team;
    t.requests = [r, ...t.requests.filter((x) => x.id !== r.id)].slice(0, MAX_REQUESTS);
    this.persist();
    return r;
  }

  request(id) {
    return this.data.team?.requests.find((r) => r.id === id) ?? null;
  }

  /** Ask a teammate to review a task's diff. The diff is the one thing shared, and only with them. */
  async requestReview({ to, task, patch, note = "" }) {
    this.mustBeTeammate(to);
    const id = randomId();
    const body = { kind: "review-request", id, task: cleanShared(task), patch: text(patch, MAX_PATCH), note: text(note, MAX_TEXT) };
    await this.send(body, { to });
    return this.addRequest({ id, kind: "review", direction: "out", peer: to, peerName: this.nameOf(to), title: body.task?.title ?? "a task", repo: body.task?.repo ?? "", repoTag: body.task?.repoTag ?? null, note: body.note, state: "waiting", at: new Date(this.now()).toISOString(), result: null, taskId: task?.id ?? null });
  }

  /** Ask a teammate to run a task with their own agent, on their own plan, if they agree. */
  async requestRun({ to, title, prompt, repo, repoTag, note = "" }) {
    this.mustBeTeammate(to);
    const words = String(prompt ?? "").trim();
    if (!words) throw new Error("say what their agent should do");
    const id = randomId();
    const body = { kind: "run-request", id, title: short(title || words.split(/\r?\n/)[0], 120), prompt: text(words, MAX_TEXT), repo: short(repo, 80), repoTag: short(repoTag, 40), note: text(note, MAX_TEXT) };
    await this.send(body, { to });
    return this.addRequest({ id, kind: "run", direction: "out", peer: to, peerName: this.nameOf(to), title: body.title, repo: body.repo, repoTag: body.repoTag, note: body.note, prompt: body.prompt, state: "waiting", at: new Date(this.now()).toISOString(), result: null });
  }

  /**
   * Hand a task off to a teammate: the body handoff.mjs built from the
   * parts the person ticked, sealed to them alone. Nothing starts on their
   * side until they accept it in Needs you.
   */
  async handOff({ to, body, taskId = null }) {
    this.mustBeTeammate(to);
    if (body?.kind !== "handoff" || typeof body.id !== "string") throw new Error("not a handoff");
    await this.send(body, { to });
    return this.addRequest({
      id: body.id, kind: "handoff", direction: "out", peer: to, peerName: this.nameOf(to), title: body.title,
      repo: body.repo?.name ?? "", repoTag: body.repo?.tag ?? null, base: body.repo?.base ?? null, note: body.note ?? "",
      parts: { summary: Boolean(body.summary), diff: Boolean(body.patch), repo: Boolean(body.repo), note: Boolean(body.note), prompt: Boolean(body.prompt) },
      state: "waiting", at: new Date(this.now()).toISOString(), result: null, taskId,
    });
  }

  /** An inbox message (inbox.mjs builds it), or what became of one, sealed to one teammate. */
  async sendDirect(to, body) {
    this.mustBeTeammate(to);
    if (!["message", "message-state"].includes(body?.kind)) throw new Error("not a message");
    await this.send(body, { to });
  }

  /** The answer went out, or could not: either way this computer has answered. */
  settle(id, accepted) {
    const r = this.request(id);
    if (!r || r.direction !== "in" || r.state !== "waiting") return;
    r.state = accepted ? "accepted" : "declined";
    this.persist();
  }

  /** Accept or decline a teammate's request. Accepting starts nothing here; index.mjs does, then calls `attach`. */
  async answer(id, accepted) {
    const r = this.request(id);
    if (!r || r.direction !== "in") throw new Error("that request is gone");
    if (r.state !== "waiting") throw new Error("you already answered it");
    await this.send({ kind: "request-answer", id, accepted: Boolean(accepted) }, { to: r.peer });
    r.state = accepted ? "accepted" : "declined";
    this.persist();
    return r;
  }

  /** The local task that is working on an accepted request. */
  attach(id, taskId) {
    const r = this.request(id);
    if (!r) return;
    r.taskId = taskId;
    this.persist();
  }

  /** Send back what the person chose to share: the review text, or a patch and its branch. */
  async sendResult(id, { text: words = "", patch = "", branch = null } = {}) {
    const r = this.request(id);
    if (!r || r.direction !== "in" || r.state !== "accepted") throw new Error("that request is not waiting for a result");
    await this.send({ kind: "result", id, text: text(words, MAX_TEXT), patch: text(patch, MAX_PATCH), branch: branch ? short(branch, 120) : null }, { to: r.peer });
    r.state = "sent";
    this.persist();
    return r;
  }

  /** Keep the result to yourself: nothing is sent. */
  keep(id) {
    const r = this.request(id);
    if (!r || r.direction !== "in") throw new Error("that request is gone");
    r.state = "kept";
    this.persist();
  }

  dismiss(id) {
    const t = this.mustHaveTeam();
    t.requests = t.requests.filter((r) => r.id !== id);
    this.persist();
  }

  // ── The mailbox ────────────────────────────────────────────────────

  start() {
    if (this.running || !this.data.team) return;
    this.running = true;
    this.connection = { state: "connecting", error: null, at: new Date(this.now()).toISOString() };
    this.heartbeat = setInterval(() => {
      this.announce().catch(() => {});
    }, this.heartbeatMs);
    this.heartbeat.unref?.();
    this.loop();
  }

  stop() {
    this.running = false;
    clearInterval(this.heartbeat);
    clearTimeout(this.publishTimer);
    this.abort?.abort();
    this.connection = { state: "idle", error: null, at: null };
  }

  async loop() {
    let backoff = 1_000;
    let first = true;
    while (this.running && this.data.team) {
      const t = this.data.team;
      try {
        if (first || this.now() - this.membersAt >= this.membersMs || (this.rotateDue && this.now() >= this.rotateDue.at)) {
          await this.refreshMembers();
          if (first) await this.announce(true);
          first = false;
        }
        if (!this.running || this.data.team !== t) break;
        this.abort = new AbortController();
        const res = await this.relay().call("GET", `/v1/teams/${t.id}/messages?after=${t.cursor}&wait=${this.pollWait}`, null, { signal: this.abort.signal, timeoutMs: (this.pollWait + 15) * 1000 });
        if (this.data.team !== t) break;
        if (this.connection.state !== "online") {
          this.connection = { state: "online", error: null, at: new Date(this.now()).toISOString() };
          this.emit("change");
        }
        backoff = 1_000;
        for (const m of res.messages ?? []) {
          await this.receive(m).catch((err) => this.log(`team: a message was skipped (${err.message})`));
          t.cursor = Math.max(t.cursor, m.seq);
        }
        if (res.messages?.length) this.persist();
      } catch (err) {
        if (!this.running) break;
        if (err instanceof RelayError && [403, 404].includes(err.status)) {
          this.forget(`You are no longer in ${t.name}. Its data on this computer was removed.`);
          this.emit("removed");
          break;
        }
        this.connection = { state: "offline", error: String(err.message ?? err), at: new Date(this.now()).toISOString() };
        this.emit("change");
        await new Promise((done) => setTimeout(done, backoff));
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  /** Who the relay lists; a trusted teammate it no longer lists has gone. */
  async refreshMembers() {
    const t = this.data.team;
    const { members } = await this.relay().call("GET", `/v1/teams/${t.id}/members`);
    if (this.data.team !== t) return;
    this.membersAt = this.now();
    t.members = members;
    const listed = new Set(members.map((m) => m.key));
    if (!listed.has(this.me)) throw new RelayError(403, "not a member");
    // Codes someone used, or that ran out, are no longer listed as open.
    const open = await this.relay().call("GET", `/v1/teams/${t.id}/invites`).then((r) => new Set(r.invites.map((i) => i.id)), () => null);
    if (open) t.invites = (t.invites ?? []).filter((i) => open.has(i.id));
    // A used invite's one-time key stays until the joiner's hello arrives, or a while after it expired.
    t.pending = (t.pending ?? []).filter((p) => p.expiresAt + PENDING_GRACE_MS > this.now());
    const gone = Object.keys(t.roster).filter((key) => key !== this.me && !listed.has(key) && !this.leaving.has(key));
    for (const key of gone) this.drop(key);
    if (gone.length) {
      // One teammate makes the new key: the remaining one with the smallest
      // key, after a moment, in case whoever removed them already did.
      const stay = Object.keys(t.roster).filter((key) => listed.has(key)).sort();
      if (stay[0] === this.me) this.rotateDue = { n: keyBase(t.keys, t.keyFloor), at: this.now() + this.rotateDelayMs };
    }
    if (this.rotateDue && this.now() >= this.rotateDue.at) {
      if (keyBase(t.keys, t.keyFloor) === this.rotateDue.n) await this.rotate();
      this.rotateDue = null;
    }
    this.persist();
  }

  /** Whether `at` is no older than the last `kind` message from `from`; records it when it is. */
  fresher(from, kind, at) {
    const t = this.data.team;
    if (!Number.isFinite(at)) return false;
    t.heard ??= {};
    const last = t.heard[from]?.[kind] ?? 0;
    if (at < last) return false;
    t.heard[from] = { ...t.heard[from], [kind]: at };
    return true;
  }

  /** Whether a message id is new here; remembers the last SEEN_IDS of them, saved with the team. */
  firstTime(id) {
    const t = this.data.team;
    t.seen ??= [];
    if (t.seen.includes(id)) return false;
    t.seen = [...t.seen, id].slice(-SEEN_IDS);
    return true;
  }

  /** A teammate's key was too far ahead to take: this computer cannot follow the team without a new invite. */
  missedKey() {
    if (this.data.notice === MISSED_KEY) return;
    this.data.notice = MISSED_KEY;
    this.persist();
    this.emit("change");
  }

  /** Messages under a key that was not here yet, once one arrives. */
  async retryUnopened() {
    const later = this.unopened;
    this.unopened = [];
    for (const x of later) await this.receive(x).catch(() => {});
  }

  /**
   * A joiner's hello under one of this device's invite keys: they hold the
   * code. The invite key is forgotten at once (it works once), the joiner
   * is trusted, and the current team key is wrapped to their X25519 key.
   */
  async welcome(m, pending) {
    const t = this.data.team;
    const key = currentKey(t.keys);
    if (!key) {
      // Between a removal and its rotation: try again once the new key is here.
      this.unopened = [...this.unopened, m].slice(-50);
      return;
    }
    // Revoked here, or seen too long after it expired: the code is dead.
    if ((t.revokedInvites ?? []).includes(pending.invite) || this.now() > pending.expiresAt + PENDING_GRACE_MS) {
      t.pending = t.pending.filter((p) => p !== pending);
      this.persist();
      return;
    }
    const opened = open([pending], m.blob, { team: t.id, from: m.from });
    const body = opened.body ?? {};
    if (body.kind !== "join" || typeof body.box !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.box)) return;
    // The joiner signs when they said hello; a hello made after the invite expired is not a join.
    if (!Number.isFinite(opened.at) || opened.at > pending.expiresAt + CLOCK_SKEW_MS) return;
    t.pending = t.pending.filter((p) => p !== pending);
    t.roster[m.from] = { name: short(body.name, 60) || "Teammate", box: body.box, seenAt: this.now() };
    this.persist();
    const blob = wrapFor(body.box, { kind: "key", key: { id: key.id, n: key.n, key: key.key } }, { team: t.id, from: this.me, signPrivate: this.keys.signPrivate });
    await this.relay().call("POST", `/v1/teams/${t.id}/messages`, { to: m.from, blob });
    this.membersAt = 0;
    await this.announce(true);
  }

  async receive(m) {
    const t = this.data.team;
    if (m.from === this.me) return;
    if ((t.removed ?? []).includes(m.from)) return;
    if (String(m.blob).startsWith("w1.")) {
      if (m.to !== this.me) return;
      // A new team key, accepted only from a teammate this device already trusts.
      if (!t.roster[m.from]) return;
      const { payload } = unwrap(m.blob, { team: t.id, from: m.from, box: this.keys.box, boxPrivate: this.keys.boxPrivate });
      const k = payload?.key;
      if (payload?.kind !== "key" || typeof k?.id !== "string" || !Number.isInteger(k.n) || typeof k.key !== "string") return;
      if (k.n < 1) return;
      const base = keyBase(t.keys, t.keyFloor);
      if (t.joining) {
        // The first team key comes from the inviter, whatever its generation.
        // That generation is the inviter's word alone (they could inflate it),
        // so it stays provisional until a rotation from someone else.
        if (m.from !== t.joining.inviter) return;
        delete t.joining;
        t.provisional = m.from;
      } else if (t.provisional && m.from !== t.provisional) {
        // The first rotation from another teammate sets the generation: it
        // may be below what the inviter claimed, never more than one ahead.
        if (t.keys.some((x) => x.id === k.id)) return;
        if (t.keys.length && k.n > base + 1) return this.missedKey();
        t.keys = t.keys.filter((x) => !(x.by === t.provisional && x.n > k.n));
        t.keyFloor = Math.min(t.keyFloor ?? 0, k.n);
        delete t.provisional;
      } else if (!acceptableKey(t.keys, k, t.keyFloor)) {
        // One generation ahead at most. Further ahead from a trusted teammate
        // means this computer missed a rotation: say so, since it cannot catch up.
        if (k.n > base + 1) this.missedKey();
        return;
      }
      // Who wrapped it is recorded here, never taken from the payload.
      t.keys = [...t.keys, { id: k.id, n: k.n, key: k.key, by: m.from }].sort((a, b) => a.n - b.n).slice(-8);
      if (this.data.notice === MISSED_KEY) this.data.notice = null;
      this.persist();
      // Look at the members before sealing anything with the new key: a
      // rotation usually means someone was removed, and a key they planted
      // earlier at the same generation could otherwise win the tie in
      // currentKey until the next routine look. Dropping them drops it.
      await this.refreshMembers();
      await this.announce(true);
      await this.retryUnopened();
      return;
    }
    const pending = (t.pending ?? []).find((p) => p.id === String(m.blob).split(".")[1]);
    if (pending) return this.welcome(m, pending);
    if (String(m.blob).startsWith("d1.")) {
      // Sealed to this device alone, and signed for it: what the relay says about `to` does not matter.
      if (!t.roster[m.from]) return;
      const opened = openFrom(m.blob, { team: t.id, from: m.from, me: this.me, box: this.keys.box, boxPrivate: this.keys.boxPrivate });
      return this.receiveDirect(m.from, opened);
    }
    let opened;
    try {
      opened = open(t.keys, m.blob, { team: t.id, from: m.from });
    } catch (err) {
      // From a teammate, under a key whose wrap is still on its way; or, while
      // joining, anything before the team key arrived (teammates' hellos among it).
      // Only a missing key is worth waiting out; a bad signature or a changed byte never opens later.
      if (err.message === KEY_MISSING && (t.roster[m.from] || t.joining)) this.unopened = [...this.unopened, m].slice(-200);
      throw err;
    }
    if (!t.roster[m.from]) {
      // A new teammate proves themselves with a message under the newest key.
      if (opened.n !== currentKey(t.keys)?.n || opened.body?.kind !== "hello") return;
    }
    // Under the team key every member can read it: only what is meant for everyone counts.
    const body = opened.body ?? {};
    // State a teammate announces (who they are, what they share) only moves forward:
    // an older copy the relay sends again is ignored.
    if (["hello", "tasks"].includes(body.kind) && !this.fresher(m.from, body.kind, opened.at)) return;
    switch (body.kind) {
      case "hello": {
        if (typeof body.box !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.box)) return;
        const isNew = !t.roster[m.from];
        t.roster[m.from] = { name: short(body.name, 60) || "Teammate", box: body.box, seenAt: this.now() };
        if (isNew) {
          // Someone joined: look at the members (and the codes still open) on the next round.
          this.membersAt = 0;
          await this.announce();
        }
        break;
      }
      case "tasks": {
        if (!Array.isArray(body.tasks)) return;
        const name = t.roster[m.from].name;
        t.tasks[m.from] = { at: opened.at, tasks: body.tasks.slice(0, 60).map(cleanShared).filter(Boolean).map((x) => ({ ...x, owner: name })) };
        break;
      }
      default:
        return;
    }
    this.persist();
  }

  /** A message one teammate sealed to this device: requests, answers and results. */
  receiveDirect(from, opened) {
    const t = this.data.team;
    const body = opened.body ?? {};
    // Each request, answer and result counts once, even after it was dismissed, and not when stale.
    if (!Number.isFinite(opened.at) || this.now() - opened.at > MAX_AGE_MS) return;
    if (!this.firstTime(`${from}|${String(body.kind)}|${String(body.id)}`)) return;
    switch (body.kind) {
      case "review-request":
      case "run-request": {
        if (typeof body.id !== "string") return;
        if (t.requests.some((r) => r.id === body.id)) return;
        const review = body.kind === "review-request";
        const task = review ? cleanShared(body.task) : null;
        const r = this.addRequest({
          id: short(body.id, 40),
          kind: review ? "review" : "run",
          direction: "in",
          peer: from,
          peerName: t.roster[from].name,
          title: review ? (task?.title ?? "a task") : short(body.title, 120) || "a task",
          repo: review ? (task?.repo ?? "") : short(body.repo, 80),
          repoTag: review ? (task?.repoTag ?? null) : short(body.repoTag, 40) || null,
          branch: review ? (task?.branch ?? null) : null,
          paths: review ? (task?.paths ?? []) : [],
          note: text(body.note, MAX_TEXT),
          patch: review ? text(body.patch, MAX_PATCH) : null,
          prompt: review ? null : text(body.prompt, MAX_TEXT),
          state: "waiting",
          at: new Date(opened.at).toISOString(),
          result: null,
          taskId: null,
        });
        this.emit("request", r);
        break;
      }
      case "handoff": {
        const h = cleanHandoff(body);
        if (!h || t.requests.some((r) => r.id === h.id)) return;
        const r = this.addRequest({
          id: h.id, kind: "handoff", direction: "in", peer: from, peerName: t.roster[from].name, title: h.title,
          repo: h.repo?.name ?? "", repoTag: h.repo?.tag ?? null, base: h.repo?.base ?? null,
          summary: h.summary, note: h.note ?? "", patch: h.patch, prompt: h.prompt,
          state: "waiting", at: new Date(opened.at).toISOString(), result: null, taskId: null,
        });
        this.emit("request", r);
        break;
      }
      case "message":
        // inbox.mjs records it, as a message held for the person or for them to read.
        this.emit("message", { from, body, at: opened.at });
        break;
      case "message-state":
        this.emit("message-state", { from, body });
        break;
      case "request-answer": {
        const r = this.request(body.id);
        if (!r || r.direction !== "out" || r.peer !== from || r.state !== "waiting") return;
        r.state = body.accepted ? "accepted" : "declined";
        this.emit("answer", r);
        break;
      }
      case "result": {
        const r = this.request(body.id);
        if (!r || r.direction !== "out" || r.peer !== from) return;
        r.state = "done";
        r.result = { text: text(body.text, MAX_TEXT), patch: text(body.patch, MAX_PATCH), branch: body.branch ? short(body.branch, 120) : null, at: new Date(opened.at).toISOString() };
        this.emit("result", r);
        break;
      }
      default:
        return;
    }
    this.persist();
  }
}

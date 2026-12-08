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
 * Post-quantum (v2, from v0.1.1): every device also has ML-KEM-768 and
 * ML-DSA-65 keys. A new team is v2 from the start: every key wrap and
 * direct message uses the hybrid KEM, every signature is Ed25519 and
 * ML-DSA-65, and nothing of v1 is taken.
 *
 * Whose post-quantum keys are whose, in a v2 team, never rests on a hello
 * alone, nor on a vouch alone: the inviter gets the joiner's keys under
 * the invite's one-time key (symmetric, from the code), vouches for them
 * to the team in a broadcast signed both ways, and vouches to the joiner
 * for everyone it knows inside the joiner's first key wrap. A teammate
 * pins a joiner's keys only when the vouch from the inviter the joiner's
 * own hello names agrees with that hello on all four keys, and the relay
 * lists the joiner; either one waits for the other. A vouch is a record
 * only (t.vouches): it never touches an entry in the roster, never bars a
 * key, and goes with its voucher. Once pinned, a hello naming other keys
 * is ignored.
 *
 * A team from v0.1.0 stays v1 while anyone listed has no post-quantum keys
 * here (v0.1.1 still talks v1 to them; two updated members seal direct
 * messages to each other the v2 way, and refuse v1 from each other). Its
 * members' keys arrive in classical hellos: that binding is only
 * classical, so after the switch the person is asked to compare the new
 * fingerprints. The switch: once every listed member has post-quantum keys
 * here, the member with the smallest key rotates to a key wrapped only the
 * v2 way (if it does not, the next one does, a little later), naming every
 * member and their keys; a teammate takes it only if that matches who and
 * what it counts, so a 0.1.0 member is never silently cut off. From then
 * on the team takes nothing v1: no downgrade, whoever asks.
 *
 * Nothing here runs an agent. A teammate's request or handoff waits
 * until the person answers it; index.mjs starts the agent on this
 * computer, with this person's own CLI, only after they accept. Inbox
 * messages are handed to inbox.mjs, which holds them for the person.
 */
import { EventEmitter } from "node:events";
import { plainName } from "@sochen/integrations/message.mjs";
import { cleanHandoff } from "./handoff.mjs";
import { cleanShared, fitTasks } from "./team-share.mjs";
import { RelayError, plainHttp, relayClient, relayUrl } from "./team-client.mjs";
import {
  DOWNGRADE, KEY_MISSING, MAX_INVITE_BLOB, PQ_KEYS_MISSING, acceptableKey, blobVersion, currentKey, decodeInvite, deviceKeys, encodeInvite, fingerprint, hasPq, inviteKeys, isBoxKey, isDsaKey,
  isKemKey, memberId, newDevice, newInvite, pqFingerprint, keyBase, newTeamKey, open, openFrom, openInvite, randomId, seal, sealInvite, sealTo, unwrap, withPq, wrapFor,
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
// Shown to an inviter when one of their codes was used by an app that cannot join a post-quantum team.
export const OLD_JOINER = "Someone used one of your invite codes with an older Sochen Board. This team is post-quantum now, so they need version 0.1.1 or later and a new code.";

// Shown once a team from 0.1.0 turns post-quantum: the keys it switched to were exchanged the classical way.
export const PQ_RECHECK = "This team is post-quantum now. Compare each teammate's fingerprint on the Team page with them once more: their post-quantum keys reached this computer the classical way, before the switch.";
// Shown when a teammate's switch to post-quantum left out someone this computer counts as a member.
export const UPGRADE_SPLIT = "A teammate switched this team to post-quantum for a member list that does not match the one here. This computer stays as it is, so nobody is cut off; check that everyone has updated, and remove anyone you do not recognise.";
// Not-yet-opened messages kept across a restart: small ones only (key wraps, hellos), at most this many.
const KEEP_UNOPENED = 50;
const KEEP_UNOPENED_BYTES = 16 * 1024;
// Held messages, per queue: at most `all` in it, and `each` from one sender.
const HOLD = { w: { all: 50, each: 10 }, d: { all: 50, each: 10 }, m: { all: 200, each: 50 }, u: { all: 100, each: 4 } };

// Vouches kept for members not pinned yet, per voucher: a member's own oldest go first. With no
// cap per member vouched for, no other member's vouches can crowd out the inviter's.
const MAX_VOUCHES_EACH = 20;
// An inviter vouches again for a joiner on its heartbeat, at doubling gaps, for this long, so a
// teammate that missed the first vouch (or had it pushed out) still gets one.
const REVOUCH_MS = 24 * 3_600_000;
const MAX_REVOUCHING = 20;
// Shown when a member's own hello and their inviter's vouch name different keys: nothing was pinned.
export const KEYS_DISAGREE = "A new member's keys and the keys their inviter vouched for do not match, so this computer did not take them. Compare fingerprints with them and with their inviter, and remove anyone you do not recognise.";

/** Whether a roster entry has both post-quantum public keys. */
const pqOf = (r) => Boolean(r && isKemKey(r.kem) && isDsaKey(r.dsa));
/** A teammate's post-quantum keys, from a hello or an invite, when both are well-formed. */
const pqKeys = (kem, dsa) => (isKemKey(kem) && isDsaKey(dsa) ? { kem, dsa } : {});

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
  constructor({ vault, client = relayClient, now = () => Date.now(), log = () => {}, pollWait = 25, membersMs = 30_000, heartbeatMs = 4 * 60_000, publishDelayMs = 1_500, rotateDelayMs = 3_000, upgradeFallbackMs = 60_000 }) {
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
    // If the member elected to upgrade the team does not, the next one tries this much later, and so on.
    this.upgradeFallbackMs = upgradeFallbackMs;
    this.upgradeSince = null;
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
    // Saved by v0.1.0: this device gets its post-quantum keys (it stays the
    // same member), and its team is a v1 team until everyone in it has updated.
    const upgraded = Boolean(this.data.device && !hasPq(this.data.device));
    if (upgraded) this.data.device = withPq(this.data.device);
    const t = this.data.team;
    if (t) {
      t.version ??= 1;
      t.roster[this.me] = { ...t.roster[this.me], box: this.keys.box, kem: this.keys.kem, dsa: this.keys.dsa };
      // What was waiting for a key or a teammate's post-quantum keys when the app closed.
      this.unopened = Array.isArray(t.unopened) ? t.unopened.slice(-KEEP_UNOPENED) : [];
    }
    if (upgraded) await this.flush();
    if (this.data.team) this.start();
    return this;
  }

  // ── Keys and storage ───────────────────────────────────────────────

  get keys() {
    if (!this.data.device) this.data.device = newDevice();
    if (!hasPq(this.data.device)) this.data.device = withPq(this.data.device);
    const d = this.data.device;
    if (!this.cachedKeys || this.cachedKeys.key !== d.sign.public || this.cachedKeys.kem !== d.kem.public) this.cachedKeys = deviceKeys(d);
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
    // The cursor is saved past these, so they are saved too (the small ones), or a restart would lose them.
    const t = this.data.team;
    if (t) {
      // Key wraps first: losing one can cost this computer the team.
      const small = this.unopened.filter((m) => String(m.blob).length <= KEEP_UNOPENED_BYTES);
      const wraps = small.filter((m) => m.hold === "w").slice(-KEEP_UNOPENED);
      t.unopened = [...wraps, ...small.filter((m) => m.hold !== "w").slice(-(KEEP_UNOPENED - wraps.length) || small.length)].slice(0, KEEP_UNOPENED);
    }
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

  /** Whether this team is post-quantum (v2): then nothing v1 is sent or taken. */
  get pq() {
    return this.data.team?.version === 2;
  }

  /** The team key to send with: in a post-quantum team, only one made (and wrapped) the v2 way. */
  teamKey() {
    const t = this.data.team;
    if (!t) return null;
    return currentKey(t.version === 2 ? t.keys.filter((k) => k.v === 2) : t.keys);
  }

  /** This device's receiving keys, for team-crypto.mjs. */
  get mine() {
    const k = this.keys;
    return { box: k.box, boxPrivate: k.boxPrivate, kem: k.kem, kemPrivate: k.kemPrivate };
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
        // Over all four public keys for a member with post-quantum keys, so comparing it checks them too.
        fingerprint: this.fingerprintOf(key, r),
        // In a team from 0.1.0, what a teammate still on 0.1.0 sees for them.
        classicFingerprint: t.version === 2 ? null : fingerprint(key),
        you: key === this.me,
        owner: Boolean(m?.owner),
        trusted: Boolean(r),
        // Whether they have post-quantum keys (v0.1.1 or later); null for someone not heard from.
        pq: key === this.me ? true : r ? pqOf(r) || Boolean(r.vouchedId) : null,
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
        fingerprint: this.fingerprintOf(this.me, t.roster[this.me]),
        classicFingerprint: t.version === 2 ? null : fingerprint(this.me),
        owner: members.find((m) => m.you)?.owner ?? t.owner === this.me,
        members,
        invites: (t.invites ?? []).filter((i) => i.expiresAt > this.now()).map((i) => ({ id: i.id, expiresAt: new Date(i.expiresAt).toISOString() })),
        generation: keyBase(t.keys, t.keyFloor),
        // 2: hybrid post-quantum. `needUpdate`: teammates in it with no post-quantum keys, whatever
        // the version (in a post-quantum team they read nothing until they update).
        version: t.version ?? 1,
        needUpdate: members.filter((m) => m.trusted && !m.pq && (!listed.size || listed.has(m.key))).length,
      },
      teammates,
      requests: t.requests.map((r) => ({ ...r, peerName: t.roster[r.peer]?.name ?? r.peerName ?? "a former teammate" })),
      connection: this.connection,
      notice: this.data.notice,
    };
  }

  /** The fingerprint to compare for a member: over all four keys once their post-quantum keys are known. */
  fingerprintOf(key, r) {
    if (!pqOf(r)) return fingerprint(key);
    try {
      return pqFingerprint({ key, box: r.box, kem: r.kem, dsa: r.dsa });
    } catch {
      return fingerprint(key);
    }
  }

  /**
   * Who a post-quantum switch is for: each listed member's Ed25519 key and
   * the id of all four of their public keys, sorted. Null while anyone
   * listed (a teammate not heard from yet included) has no post-quantum
   * keys here: then the team is not ready to switch.
   */
  upgradeRoster(listed = new Set((this.data.team?.members ?? []).map((m) => m.key))) {
    const t = this.data.team;
    const keys = [...new Set([...listed, this.me])];
    if (!keys.every((key) => pqOf(t.roster[key]))) return null;
    return keys.map((key) => `${key}.${memberId({ key, ...t.roster[key] })}`).sort();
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
      // A new team is post-quantum from its first key.
      version: 2,
      keys: [newTeamKey(0, this.me, 2)],
      cursor: 0,
      roster: { [this.me]: { name: this.data.name, box: this.keys.box, kem: this.keys.kem, dsa: this.keys.dsa, seenAt: this.now() } },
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
    // A v1 team's code is one v0.1.0 can use too; a post-quantum team's is not.
    const v = this.pq ? 2 : 1;
    const once = newTeamKey(-1, this.me, v); // generation 0: never a team key
    const payload = { name: t.name, once: { id: once.id, key: once.key }, from: this.me, fromName: this.data.name, fromBox: this.keys.box, fromKem: this.keys.kem, fromDsa: this.keys.dsa, v };
    const blob = sealInvite(secret, payload, { team: t.id, invite, v });
    // Said here rather than as a relay's 413 (a relay from v0.1.0 takes 8 KiB); names are capped well below it.
    if (blob.length > MAX_INVITE_BLOB) throw new Error("this invite is too large for the relay; shorten the team's name or yours");
    const res = await this.relay().call("POST", `/v1/teams/${t.id}/invites`, { id: invite, auth: inviteKeys(secret).authHash, blob, ttlMs });
    const expiresAt = res.expiresAt ?? this.now() + ttlMs;
    t.invites = [...(t.invites ?? []).filter((i) => i.expiresAt > this.now()), { id: invite, expiresAt }];
    t.pending = [...(t.pending ?? []).filter((p) => p.expiresAt + PENDING_GRACE_MS > this.now()), { invite, id: once.id, n: 0, key: once.key, v, expiresAt }];
    this.persist();
    return { code: encodeInvite({ server: t.server, team: t.id, invite, secret, v }), expiresAt: new Date(res.expiresAt ?? this.now() + ttlMs).toISOString() };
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
    const { server, team, invite, secret, v } = decodeInvite(code);
    const url = relayUrl(server);
    this.setName(name);
    const res = await this.relay(url).call("POST", `/v1/teams/${team}/join`, { invite, auth: inviteKeys(secret).auth, box: this.keys.box });
    let sealed;
    try {
      sealed = openInvite(secret, res.blob, { team, invite, v });
      if (typeof sealed?.once?.id !== "string" || typeof sealed.once.key !== "string" || !isBoxKey(sealed.fromBox)) throw new Error("no one-time key");
      // A post-quantum team's invite carries the inviter's post-quantum keys, sealed with the code's secret.
      if (v === 2 && !pqOf({ kem: sealed.fromKem, dsa: sealed.fromDsa })) throw new Error("no post-quantum keys");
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
      // Named in this device's hellos, so teammates match them with that member's vouch.
      invitedBy: sealed.from,
      version: v,
      // No team key yet: the inviter wraps it to this device after the hello under the one-time key.
      keys: [],
      joining: { inviter: sealed.from, once: { id: sealed.once.id, n: 0, key: sealed.once.key, v } },
      cursor: 0,
      roster: {
        [this.me]: { name: this.data.name, box: this.keys.box, kem: this.keys.kem, dsa: this.keys.dsa, seenAt: this.now() },
        [sealed.from]: { name: short(sealed.fromName, 60) || "Teammate", box: sealed.fromBox, ...pqKeys(sealed.fromKem, sealed.fromDsa), seenAt: this.now() },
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
    this.unopened = [];
    this.upgradeSince = null;
    this.persist();
  }

  /** Forget a member: their roster entry, what they shared, and every team key they wrapped to us. */
  drop(key) {
    const t = this.data.team;
    delete t.roster[key];
    delete t.tasks[key];
    if (t.heard) delete t.heard[key];
    t.removed = [...new Set([...(t.removed ?? []), key])].slice(-200);
    // Their word goes with them: vouches they made, and members known only from their word
    // and not heard from yet (they are looked at afresh when they say hello).
    for (const [j, by] of Object.entries(t.vouches ?? {})) {
      delete by[key];
      if (!Object.keys(by).length) delete t.vouches[j];
    }
    for (const [j, r] of Object.entries(t.roster)) if (r.vouchedBy === key && !r.seenAt) delete t.roster[j];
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
    // Who is in the team right now, not as of the last look.
    const { members } = await this.relay().call("GET", `/v1/teams/${t.id}/members`);
    t.members = members;
    const listed = new Set(members.map((m) => m.key));
    const others = Object.entries(t.roster).filter(([key]) => key !== this.me && listed.has(key));
    // Once everyone listed has post-quantum keys here the new key is v2, wrapped only
    // the v2 way: in a v1 team this rotation is the upgrade, and there is no way back.
    // It names the members it was made for (each one's four public keys, by id), signed
    // both ways inside the wrap, so a teammate who counts someone else does not switch.
    const roster = this.upgradeRoster(listed);
    const v = this.pq || roster ? 2 : 1;
    const next = newTeamKey(keyBase(t.keys, t.keyFloor), this.me, v);
    for (const [key, r] of others) {
      const blob = this.wrapTo(r, { kind: "key", key: next, ...(v === 2 && roster ? { roster } : {}) });
      await this.relay().call("POST", `/v1/teams/${t.id}/messages`, { to: key, blob });
    }
    t.keys = [...t.keys, next].slice(-8);
    if (v === 2 && !this.pq) this.becamePq("everyone has post-quantum keys");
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
  async send(body, { to = null, withKey = false } = {}) {
    const t = this.mustHaveTeam();
    const from = this.me;
    const signPrivate = this.keys.signPrivate;
    if (to) {
      const r = to === from ? null : t.roster[to];
      if (!r?.box) throw new Error("pick a teammate");
      // Hybrid to anyone with post-quantum keys, in a v1 team too: only v0.1.0 gets v1.
      if (!pqOf(r) && this.pq) throw new Error(`${r.name} has no post-quantum keys yet`);
      const blob = pqOf(r)
        ? sealTo({ to, toBox: r.box, toKem: r.kem }, body, { team: t.id, from, signPrivate, dsaPrivate: this.keys.dsaPrivate, at: this.now() })
        : sealTo({ to, toBox: r.box }, body, { team: t.id, from, signPrivate, at: this.now() });
      // Said here, in words, rather than as the relay's 413 after the upload.
      if (blob.length > MAX_SEALED) throw new Error(`that is ${Math.ceil(blob.length / 1024)} KB once sealed; the relay takes at most ${MAX_SEALED / 1024} KB in one message`);
      return this.relay().call("POST", `/v1/teams/${t.id}/messages`, { to, blob });
    }
    const key = this.teamKey();
    // Every key here was discarded (its maker was removed): wait for the next one.
    if (!key) throw new Error("waiting for the team's new key");
    // A v1 team's broadcasts stay v1, so its v0.1.0 members can read them.
    const blob = seal(key, { team: t.id, from, body, signPrivate, dsaPrivate: this.keys.dsaPrivate, v: this.pq ? 2 : 1, withKey: withKey && this.pq, at: this.now() });
    return this.relay().call("POST", `/v1/teams/${t.id}/messages`, { to: null, blob });
  }

  /**
   * A team from 0.1.0 is post-quantum from now on, here. Its members'
   * post-quantum keys were exchanged under classical protection, so the
   * person is asked to compare fingerprints again.
   */
  becamePq(why) {
    const t = this.data.team;
    t.version = 2;
    this.upgradeSince = null;
    this.data.notice = PQ_RECHECK;
    this.log(`team: ${why}; the team is post-quantum now`);
  }

  /** Wrap a payload to one teammate: hybrid when they have post-quantum keys; v1 only to a v0.1.0 member of a v1 team. */
  wrapTo(r, payload) {
    const t = this.data.team;
    const o = { team: t.id, from: this.me, signPrivate: this.keys.signPrivate, dsaPrivate: this.keys.dsaPrivate };
    if (pqOf(r)) return wrapFor({ box: r.box, kem: r.kem }, payload, o);
    if (this.pq) throw new Error("a post-quantum team wraps keys only to post-quantum keys");
    return wrapFor(r.box, payload, o);
  }

  /** Say who this is (and what is shared), so teammates trust this key and can wrap keys to it. */
  async announce(force = false) {
    const t = this.data.team;
    if (!t) return;
    if (!force && this.now() - this.lastAnnounce < 10_000) return;
    this.lastAnnounce = this.now();
    const me = { name: this.data.name ?? "Teammate", box: this.keys.box, kem: this.keys.kem, dsa: this.keys.dsa, ...(t.invitedBy ? { inviter: t.invitedBy } : {}) };
    if (t.joining) {
      // Still joining: only the inviter holds the one-time key this hello is sealed with.
      // Signed both ways when the inviter has post-quantum keys (always, in a post-quantum team).
      const v = this.pq || pqOf(t.roster[t.joining.inviter]) ? 2 : 1;
      // The inviter has no ML-DSA key for this device yet: it travels with the hello, under the one-time key.
      const blob = seal(t.joining.once, { team: t.id, from: this.me, body: { kind: "join", ...me }, signPrivate: this.keys.signPrivate, dsaPrivate: this.keys.dsaPrivate, v, withKey: v === 2, at: this.now() });
      await this.relay().call("POST", `/v1/teams/${t.id}/messages`, { to: t.joining.inviter, blob });
      return;
    }
    if (!this.teamKey()) return;
    // It carries its ML-DSA key, for a joiner who has only the hash of this device's keys from its inviter.
    await this.send({ kind: "hello", ...me }, { withKey: true });
    if (this.outgoing) await this.sendTasks(true);
  }

  /**
   * Vouch again for the members this device let in recently, at doubling gaps
   * from one heartbeat up, for a day after each joined: a teammate that missed
   * the first vouch, or had it pushed out, still gets one. A teammate that has
   * the joiner pinned already ignores it.
   */
  async revouch() {
    const t = this.data.team;
    if (!t || t.joining || !this.teamKey()) return;
    const listed = new Set((t.members ?? []).map((x) => x.key));
    // A record ends only for good reasons: a day has passed, or the member is gone from the roster.
    // Not being in the member list held here is not one: that list can be older than the join (a
    // heartbeat can fall between letting someone in and the next look at the relay), and dropping the
    // record then would end the repeats for good. Until it is listed, nothing is said, and it waits.
    t.vouching = (t.vouching ?? []).filter((v) => this.now() - v.since < REVOUCH_MS && t.roster[v.key]);
    for (const v of t.vouching) {
      if (this.now() < v.next || !listed.has(v.key)) continue;
      const { since: _s, gap: _g, next: _n, ...record } = v;
      await this.send(record);
      v.gap *= 2;
      v.next = this.now() + v.gap;
    }
  }

  /** What to share now; sent shortly after the last change, and again with each heartbeat. */
  publish(tasks) {
    this.outgoing = fitTasks(tasks);
    if (!this.data.team) return;
    clearTimeout(this.publishTimer);
    this.publishTimer = setTimeout(() => this.sendTasks(false).catch((err) => this.log(`team: ${err.message}`)), this.publishDelayMs);
  }

  async sendTasks(force) {
    if (!this.data.team || !this.outgoing || !this.teamKey()) return;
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
      this.revouch().then(() => this.persist(), () => {});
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
    // Someone only vouched for, never heard from, is forgotten, not barred: another's word
    // alone never keeps a key out of the team.
    const unheard = gone.filter((key) => t.roster[key].vouchedBy && !t.roster[key].seenAt);
    for (const key of unheard) delete t.roster[key];
    const left = gone.filter((key) => !unheard.includes(key));
    for (const key of left) this.drop(key);
    // One teammate makes a new key: the remaining one with the smallest key,
    // after a moment, in case someone else already did.
    const stay = Object.keys(t.roster).filter((key) => listed.has(key)).sort();
    if (left.length && stay[0] === this.me) this.rotateDue = { n: keyBase(t.keys, t.keyFloor), at: this.now() + this.rotateDelayMs };
    // The upgrade: a v1 team where everyone listed has post-quantum keys here rotates
    // to a v2 key (rotateNow makes it v2 when it sees the same). The member with the
    // smallest key goes first; if it does not (it is offline), the next one tries
    // upgradeFallbackMs later, and so on. Two that rotate at once land on the same
    // generation, and every member picks the same of the two (currentKey).
    const ready = !this.pq && !t.joining && this.teamKey() && this.upgradeRoster(listed);
    if (!ready) this.upgradeSince = null;
    else if (!this.rotateDue) {
      this.upgradeSince ??= this.now();
      const rank = [...listed].sort().indexOf(this.me);
      this.rotateDue = { n: keyBase(t.keys, t.keyFloor), at: this.upgradeSince + this.rotateDelayMs + Math.max(0, rank) * this.upgradeFallbackMs };
    }
    if (this.rotateDue && this.now() >= this.rotateDue.at) {
      if (keyBase(t.keys, t.keyFloor) === this.rotateDue.n) await this.rotate();
      this.rotateDue = null;
    }
    this.persist();
    // A hello held because its sender was not listed yet: try it now they are.
    if (this.unopened.some((x) => x.hold === "u" && listed.has(x.from))) await this.retryUnopened();
  }

  /** Whether `at` is no older than the last `kind` message from `from`; records it when it is. */
  fresher(from, kind, at, record = true) {
    const t = this.data.team;
    if (!Number.isFinite(at)) return false;
    t.heard ??= {};
    const last = t.heard[from]?.[kind] ?? 0;
    if (at < last) return false;
    if (record) t.heard[from] = { ...t.heard[from], [kind]: at };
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

  /**
   * Keep a message to try again later, in its own bounded queue: key wraps
   * ("w"), direct messages ("d"), team messages from a teammate ("m"), and
   * from someone not pinned yet ("u"), each with a cap per sender too, so a
   * flood of one kind (unvouched hellos, say) never pushes out another (a
   * key wrap still on its way).
   */
  hold(m, bucket) {
    const cap = HOLD[bucket];
    let list = [...this.unopened, { ...m, hold: bucket }];
    const theirs = list.filter((x) => x.hold === bucket && x.from === m.from);
    if (theirs.length > cap.each) list = list.filter((x) => x !== theirs[0]);
    const all = list.filter((x) => x.hold === bucket);
    if (all.length > cap.all) list = list.filter((x) => x !== all[0]);
    this.unopened = list;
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
    const key = this.teamKey();
    if (!key) {
      // Between a removal and its rotation: try again once the new key is here.
      this.hold(m, "u");
      return;
    }
    // Revoked here, or seen too long after it expired: the code is dead.
    if ((t.revokedInvites ?? []).includes(pending.invite) || this.now() > pending.expiresAt + PENDING_GRACE_MS) {
      t.pending = t.pending.filter((p) => p !== pending);
      this.persist();
      return;
    }
    if (this.pq && blobVersion(m.blob)?.v !== 2) {
      // A hello the v1 way, to a post-quantum team: an app too old to join it.
      if (this.data.notice !== OLD_JOINER) {
        this.data.notice = OLD_JOINER;
        this.persist();
      }
      return;
    }
    // The joiner's ML-DSA key travels in their hello's envelope, under the one-time key only
    // the code opens: symmetric, from the code's secret, so it counts as v2 whichever code
    // carried it, and this exchange is post-quantum end to end.
    const opened = open([{ ...pending, v: 2 }], m.blob, { team: t.id, from: m.from, dsa: (k) => k, min: this.pq ? 2 : 1 });
    const body = opened.body ?? {};
    if (body.kind !== "join" || !isBoxKey(body.box)) return;
    const pq = pqKeys(body.kem, body.dsa);
    if (this.pq && !pq.kem) return;
    // Signed with the key it names, and no other.
    if (opened.v === 2 && pq.dsa !== opened.dsa) return;
    // The joiner signs when they said hello; a hello made after the invite expired is not a join.
    if (!Number.isFinite(opened.at) || opened.at > pending.expiresAt + CLOCK_SKEW_MS) return;
    t.pending = t.pending.filter((p) => p !== pending);
    const name = short(body.name, 60) || "Teammate";
    t.roster[m.from] = { name, box: body.box, ...pq, seenAt: this.now() };
    this.persist();
    // Vouch for the joiner's keys to the team, signed both ways (in a post-quantum team), before
    // the joiner has the key to say hello: teammates pin them from this, never from a hello alone.
    if (pq.kem) {
      const record = { kind: "member", key: m.from, name, box: body.box, ...pq };
      await this.send(record);
      // And again later, on the heartbeat, for teammates that missed it.
      t.vouching = [...(t.vouching ?? []).filter((v) => v.key !== m.from), { ...record, since: this.now(), gap: this.heartbeatMs, next: this.now() + this.heartbeatMs }].slice(-MAX_REVOUCHING);
    }
    // And vouch to the joiner for everyone here, inside the wrap only they open: each member's
    // name, X25519 key and the hash of all four of their keys (the keys themselves come with
    // their hellos, checked against it), so a team of 50 still fits in one message.
    const members = Object.fromEntries(Object.entries(t.roster).filter(([k]) => k !== m.from).slice(0, 60)
      .map(([k, r]) => [k, { name: r.name, box: r.box, ...(pqOf(r) ? { id: memberId({ key: k, ...r }) } : {}) }]));
    const blob = this.wrapTo(t.roster[m.from], { kind: "key", key: { id: key.id, n: key.n, key: key.key, v: key.v ?? 1 }, members });
    await this.relay().call("POST", `/v1/teams/${t.id}/messages`, { to: m.from, blob });
    this.membersAt = 0;
    await this.announce(true);
  }

  async receive(m) {
    const t = this.data.team;
    if (m.from === this.me) return;
    if ((t.removed ?? []).includes(m.from)) return;
    const ver = blobVersion(m.blob);
    // A joiner's hello under one of this device's invite keys (welcome says what to do with an old one).
    const pending = ver?.kind === "m" ? (t.pending ?? []).find((p) => p.id === String(m.blob).split(".")[1]) : null;
    if (pending) return this.welcome(m, pending);
    // After the upgrade nothing v1 is taken, from anyone: no downgrade.
    if (this.pq && ver?.v === 1) throw new Error(DOWNGRADE);
    const min = this.pq ? 2 : 1;
    let sender = t.roster[m.from];
    // Nor, in any team, a key wrap or direct message the v1 way from someone whose post-quantum
    // keys are pinned here. (If they sent it so, they lack this device's keys: say hello again.)
    if (ver?.v === 1 && (ver.kind === "w" || ver.kind === "d") && pqOf(sender)) {
      this.announce().catch(() => {});
      throw new Error(DOWNGRADE);
    }
    if (ver?.kind === "w") {
      if (m.to !== this.me) return;
      // A new team key, accepted only from a teammate this device already trusts.
      if (!sender) return;
      // Signed both ways by someone whose ML-DSA key is not here yet (their inviter's word is on its way).
      if (ver.v === 2 && !isDsaKey(sender.dsa)) return this.waitForKeys(m);
      const { payload, v } = unwrap(m.blob, { team: t.id, from: m.from, ...this.mine, dsa: sender.dsa, min });
      const k = payload?.key;
      if (payload?.kind !== "key" || typeof k?.id !== "string" || !Number.isInteger(k.n) || typeof k.key !== "string") return;
      if (k.n < 1) return;
      // A key is v2 only when it was made for v2 and came the v2 way.
      const kv = v === 2 && k.v === 2 ? 2 : 1;
      if (this.pq && kv !== 2) return;
      const joined = Boolean(t.joining);
      // A switch to post-quantum counts here only if it was made for the members this
      // device counts, with the keys it has for them; otherwise nobody is cut off.
      if (kv === 2 && !this.pq && !joined && !(await this.agreesWith(payload.roster))) {
        this.hold(m, "w");
        if (this.data.notice !== UPGRADE_SPLIT) {
          this.data.notice = UPGRADE_SPLIT;
          this.log("team: a switch to post-quantum named other members than this computer counts; it stays as it is");
        }
        this.persist();
        return;
      }
      const base = keyBase(t.keys, t.keyFloor);
      if (t.joining) {
        // The first team key comes from the inviter, whatever its generation.
        // That generation is the inviter's word alone (they could inflate it),
        // so it stays provisional until a rotation from someone else.
        if (m.from !== t.joining.inviter) return;
        delete t.joining;
        t.provisional = m.from;
        // With it, the inviter vouches for everyone it knows, keys and all.
        this.takeVouched(payload.members, m.from);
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
      t.keys = [...t.keys, { id: k.id, n: k.n, key: k.key, by: m.from, v: kv }].sort((a, b) => a.n - b.n).slice(-8);
      if (kv === 2 && !this.pq) {
        // A joiner had every key vouched for by its inviter under the invite's secret: nothing to compare again.
        if (joined) t.version = 2;
        else this.becamePq("a teammate switched it, for the same members");
      }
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
    if (ver?.kind === "d") {
      // Sealed to this device alone, and signed for it: what the relay says about `to` does not matter.
      if (!sender) return;
      if (ver.v === 2 && !isDsaKey(sender.dsa)) return this.waitForKeys(m);
      const opened = openFrom(m.blob, { team: t.id, from: m.from, me: this.me, ...this.mine, dsa: sender.dsa, min });
      return this.receiveDirect(m.from, opened);
    }
    let opened;
    // In a post-quantum team, someone not pinned here may only be adopted through their own
    // hello: it carries its ML-DSA key, which is tried, then checked against their inviter's vouch.
    const unknown = !sender && this.pq;
    try {
      // The ML-DSA key a teammate signs with is the one pinned here for them (from the
      // invite, a vouch matched by their own hello, or a joiner's inviter's hash of their
      // keys). Otherwise the key a hello carries is tried, and the hello checked before it counts.
      const dsa = sender?.dsa ?? (sender?.vouchedId || unknown ? (k) => k : null);
      opened = open(t.keys, m.blob, { team: t.id, from: m.from, dsa, min });
    } catch (err) {
      // From a teammate, under a key whose wrap is still on its way; or, while
      // joining, anything before the team key arrived (teammates' hellos among it);
      // or, from someone not pinned yet. A bad signature or a changed byte never opens later.
      const wait = (err.message === KEY_MISSING && (sender || t.joining)) || (err.message === PQ_KEYS_MISSING);
      if (wait) this.hold(m, sender || t.joining ? "m" : "u");
      throw err;
    }
    if (unknown) {
      // Anything but a hello from them waits until their hello has been matched.
      if (opened.body?.kind !== "hello") {
        this.hold(m, "u");
        return;
      }
      if (!this.adopt(m, opened)) return;
      sender = t.roster[m.from];
    } else if (!sender) {
      // In a team from 0.1.0, a new teammate proves themselves with a hello under the newest key
      // (classical: their keys are compared again after the switch).
      if (opened.n !== this.teamKey()?.n || opened.body?.kind !== "hello") return;
    }
    // Signed with a key the message brought: nothing but a hello, checked below, counts.
    if (opened.v === 2 && !sender?.dsa && opened.body?.kind !== "hello") return;
    // Under the team key every member can read it: only what is meant for everyone counts.
    const body = opened.body ?? {};
    // State a teammate announces (who they are, what they share) only moves forward:
    // an older copy the relay sends again is ignored.
    // Recorded only once it is taken, so a message turned down (a forged hello) cannot move it on.
    if (["hello", "tasks"].includes(body.kind) && !this.fresher(m.from, body.kind, opened.at, false)) return;
    let gained = false;
    switch (body.kind) {
      case "hello": {
        if (!isBoxKey(body.box)) return;
        const pq = pqKeys(body.kem, body.dsa);
        // Post-quantum keys, once known, are pinned, and the X25519 key with them:
        // a hello naming others (or none) is not theirs.
        if (pqOf(sender) && (pq.kem !== sender.kem || pq.dsa !== sender.dsa || body.box !== sender.box)) return;
        if (this.pq && !pq.kem) return;
        // Vouched for by the hash of their keys: these must be the keys, and the hello signed with them.
        if (!pqOf(sender) && sender?.vouchedId && (!pq.kem || opened.dsa !== pq.dsa || memberId({ key: m.from, box: body.box, ...pq }) !== sender.vouchedId)) return;
        // New here, or vouched for and heard from for the first time.
        const isNew = !sender || !sender.seenAt;
        gained = Boolean(pq.kem) && !pqOf(sender);
        const { vouchedId: _id, ...rest } = sender ?? {};
        t.roster[m.from] = { ...rest, name: short(body.name, 60) || "Teammate", box: body.box, ...pq, seenAt: this.now() };
        if (isNew) {
          // Someone joined: look at the members (and the codes still open) on the next round,
          // and say hello back now, so they have this device's keys without waiting.
          this.membersAt = 0;
          await this.announce(true);
        }
        if (gained && !isNew) {
          // A teammate updated: tell them this device's post-quantum keys too, and look
          // at the members soon, in case they were the last one the upgrade waited for.
          this.membersAt = 0;
          await this.announce(true);
        }
        break;
      }
      case "member": {
        // A teammate vouches for someone they let in: the keys they got from them under the
        // invite's one-time key. It is only a record: it never touches anyone's entry here,
        // and counts only once that member's own hello names this voucher and the same keys.
        const key = body.key;
        if (!pqOf(sender) || !isBoxKey(key) || key === this.me || (t.removed ?? []).includes(key)) return;
        // Pinned here already (an inviter vouches again until everyone has them): nothing to keep.
        if (pqOf(t.roster[key])) return;
        const pq = pqKeys(body.kem, body.dsa);
        if (!pq.kem || !isBoxKey(body.box)) return;
        t.vouches ??= {};
        const forKey = (t.vouches[key] ??= {});
        // Each voucher's own word stands; one voucher's (or several) never takes another's place.
        if (forKey[m.from]) return;
        forKey[m.from] = { name: short(body.name, 60) || "Teammate", box: body.box, ...pq, at: this.now() };
        // Bounded per voucher: a member vouching for many keys pushes out only their own oldest.
        const theirs = Object.entries(t.vouches).filter(([, by]) => by[m.from]).sort((a, b) => a[1][m.from].at - b[1][m.from].at);
        for (const [j] of theirs.slice(0, Math.max(0, theirs.length - MAX_VOUCHES_EACH))) {
          delete t.vouches[j][m.from];
          if (!Object.keys(t.vouches[j]).length) delete t.vouches[j];
        }
        gained = true;
        this.membersAt = 0;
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
    if (["hello", "tasks"].includes(body.kind)) this.fresher(m.from, body.kind, opened.at);
    this.persist();
    // What was signed both ways before these keys were here can be opened now.
    if (gained) await this.retryUnopened();
  }

  /**
   * Someone this device has no entry for, in a post-quantum team: their own
   * hello (signed both ways, with the ML-DSA key it carries) names the
   * member who invited them. They are pinned only if that member, a
   * teammate pinned here, vouched for exactly these four keys, and only
   * while the relay lists them. Until then the hello waits; if the inviter
   * it names vouched for other keys, nothing is pinned and the page says
   * so. A vouch from anyone else is never used.
   */
  adopt(m, opened) {
    const t = this.data.team;
    const body = opened.body ?? {};
    const pq = pqKeys(body.kem, body.dsa);
    if (!pq.kem || !isBoxKey(body.box) || opened.dsa !== pq.dsa || opened.n !== this.teamKey()?.n) return false;
    const listed = new Set((t.members ?? []).map((x) => x.key));
    const inviter = typeof body.inviter === "string" ? body.inviter : null;
    const vouch = inviter && pqOf(t.roster[inviter]) ? t.vouches?.[m.from]?.[inviter] : null;
    if (!listed.has(m.from) || !vouch) {
      // Not listed yet, or no word from the inviter it names yet: wait for both.
      this.hold(m, "u");
      return false;
    }
    for (const by of Object.keys(t.vouches[m.from]).filter((by) => by !== inviter)) {
      this.log(`team: a vouch from ${by.slice(0, 8)} for ${m.from.slice(0, 8)} was ignored: they name ${inviter.slice(0, 8)} as their inviter`);
    }
    if (vouch.box !== body.box || vouch.kem !== pq.kem || vouch.dsa !== pq.dsa) {
      this.log(`team: ${m.from.slice(0, 8)}'s keys and their inviter's vouch differ; nothing was pinned`);
      if (this.data.notice !== KEYS_DISAGREE) {
        this.data.notice = KEYS_DISAGREE;
        this.persist();
      }
      return false;
    }
    t.roster[m.from] = { name: short(body.name, 60) || vouch.name, box: body.box, ...pq, seenAt: null, vouchedBy: inviter };
    delete t.vouches[m.from];
    return true;
  }

  /** The members (and keys) an inviter vouched for in a joiner's first key wrap: only ones listed, never over an entry here. */
  takeVouched(members, by) {
    const t = this.data.team;
    if (!members || typeof members !== "object" || Array.isArray(members)) return;
    const listed = new Set((t.members ?? []).map((x) => x.key));
    for (const [key, e] of Object.entries(members).slice(0, 60)) {
      if (!isBoxKey(key) || key === this.me || t.roster[key] || !listed.has(key) || (t.removed ?? []).includes(key) || !isBoxKey(e?.box)) continue;
      const vouchedId = typeof e.id === "string" && /^[A-Za-z0-9_-]{43}$/.test(e.id) ? e.id : undefined;
      t.roster[key] = { name: short(e.name, 60) || "Teammate", box: e.box, vouchedId, seenAt: null, vouchedBy: by };
    }
  }
  /** Whether a switch to post-quantum names exactly the members (and keys) this device counts; looks at the relay's list once more if not. */
  async agreesWith(roster) {
    const t = this.data.team;
    if (!Array.isArray(roster) || roster.length > 200 || !roster.every((s) => typeof s === "string" && s.length <= 100)) return false;
    const theirs = [...roster].sort().join(",");
    if (this.upgradeRoster()?.join(",") === theirs) return true;
    const { members } = await this.relay().call("GET", `/v1/teams/${t.id}/members`);
    if (this.data.team !== t) return false;
    t.members = members;
    return this.upgradeRoster()?.join(",") === theirs;
  }

  /** A message signed by a teammate whose ML-DSA key is not here yet: kept until their hello brings it. */
  waitForKeys(m) {
    this.hold(m, blobVersion(m.blob)?.kind === "d" ? "d" : "w");
    throw new Error(PQ_KEYS_MISSING);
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

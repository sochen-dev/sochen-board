/**
 * Confirming risky actions with a passkey or a security key.
 *
 * Merging a task (and anything else that changes more than the agent's
 * own worktree) asks the person to confirm with WebAuthn: Windows Hello
 * on Windows, a security key anywhere. The page runs the ceremony; this
 * process makes the challenge, and checks the answer with node:crypto
 * before the action runs:
 *
 *   - the challenge is ours, unexpired, used once, and bound to the one
 *     action it was made for;
 *   - the client data says the right ceremony, from the app's own page;
 *   - the authenticator data is for our relying party, with the user
 *     present and verified;
 *   - the signature over authenticatorData ‖ sha256(clientDataJSON)
 *     verifies with the public key registered on first use;
 *   - the signature counter never goes backwards.
 *
 * The first confirmation registers a credential instead: its public key
 * (never anything secret) goes into the store as an event. Until one is
 * registered, and only then, a typed confirmation is accepted, for
 * computers with neither a platform authenticator nor a key; the page
 * says plainly that it stops a stray click and nothing more.
 *
 * Which proof counts depends on the state here, never on what the page
 * says it sent: with no key, a registration or the typed name; with a
 * key, only an assertion from it. A page can always make a new key pair
 * and a valid-looking registration, so once a key exists a registration
 * proves nothing. Adding another key is its own two-step flow (Settings):
 * an assertion from a registered key opens one registration challenge,
 * good only for adding a key.
 */
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";

const TTL_MS = 3 * 60_000;

/** The purposes of the two steps of adding a key; never a risky action's purpose. */
const ADD = "passkey:add";
const ADD_NEW = "passkey:add:new";

export const b64url = (buf) => Buffer.from(buf).toString("base64url");
export const fromB64url = (text) => Buffer.from(String(text ?? ""), "base64url");
const sha256 = (data) => createHash("sha256").update(data).digest();

// ── CBOR, as much as WebAuthn uses ───────────────────────────────────

/** Decode one CBOR item. Maps come back as Map, so integer keys survive. */
export function decodeCbor(input) {
  const buf = Buffer.from(input);
  let at = 0;
  const need = (n) => {
    if (at + n > buf.length) throw new Error("CBOR: truncated");
  };
  const length = (info) => {
    if (info < 24) return info;
    const size = { 24: 1, 25: 2, 26: 4, 27: 8 }[info];
    if (!size) throw new Error("CBOR: indefinite lengths are not supported");
    need(size);
    const n = size === 8 ? Number(buf.readBigUInt64BE(at)) : buf.readUIntBE(at, size);
    at += size;
    return n;
  };
  const item = (depth = 0) => {
    if (depth > 16) throw new Error("CBOR: nested too deep");
    need(1);
    const head = buf[at++];
    const major = head >> 5;
    const info = head & 31;
    switch (major) {
      case 0:
        return length(info);
      case 1:
        return -1 - length(info);
      case 2: {
        const n = length(info);
        need(n);
        const out = buf.subarray(at, at + n);
        at += n;
        return Buffer.from(out);
      }
      case 3: {
        const n = length(info);
        need(n);
        const out = buf.toString("utf8", at, at + n);
        at += n;
        return out;
      }
      case 4: {
        const n = length(info);
        return Array.from({ length: n }, () => item(depth + 1));
      }
      case 5: {
        const n = length(info);
        const map = new Map();
        for (let i = 0; i < n; i++) map.set(item(depth + 1), item(depth + 1));
        return map;
      }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        throw new Error("CBOR: unsupported simple value");
      default:
        throw new Error("CBOR: unsupported type");
    }
  };
  const value = item();
  return { value, used: at };
}

/** Encode the subset decodeCbor reads (used to build fixtures and keys in tests). */
export function encodeCbor(value) {
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 0x100) return Buffer.from([(major << 5) | 24, n]);
    if (n < 0x10000) {
      const b = Buffer.alloc(3);
      b[0] = (major << 5) | 25;
      b.writeUInt16BE(n, 1);
      return b;
    }
    const b = Buffer.alloc(5);
    b[0] = (major << 5) | 26;
    b.writeUInt32BE(n, 1);
    return b;
  };
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.concat([head(2, value.length), Buffer.from(value)]);
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(encodeCbor)]);
  if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [encodeCbor(k), encodeCbor(v)])]);
  if (value === true) return Buffer.from([0xf5]);
  if (value === false) return Buffer.from([0xf4]);
  if (value === null) return Buffer.from([0xf6]);
  throw new Error("CBOR: cannot encode that");
}

// ── Keys ─────────────────────────────────────────────────────────────

/** The COSE algorithms accepted: ES256, EdDSA, RS256. */
export const ALGS = { "-7": "ES256", "-8": "EdDSA", "-257": "RS256" };

/** A COSE_Key (a Map) as a node:crypto public key, with its algorithm. */
export function coseToKey(cose) {
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (!ALGS[String(alg)]) throw new Error(`the key uses an algorithm this app does not accept (${alg})`);
  let jwk;
  if (kty === 2 && alg === -7) {
    if (cose.get(-1) !== 1) throw new Error("only P-256 keys are accepted for ES256");
    jwk = { kty: "EC", crv: "P-256", x: b64url(cose.get(-2)), y: b64url(cose.get(-3)) };
  } else if (kty === 1 && alg === -8) {
    if (cose.get(-1) !== 6) throw new Error("only Ed25519 keys are accepted for EdDSA");
    jwk = { kty: "OKP", crv: "Ed25519", x: b64url(cose.get(-2)) };
  } else if (kty === 3 && alg === -257) {
    jwk = { kty: "RSA", n: b64url(cose.get(-1)), e: b64url(cose.get(-2)) };
  } else {
    throw new Error("the key's type does not match its algorithm");
  }
  return { key: createPublicKey({ key: jwk, format: "jwk" }), alg };
}

/** Check a signature with a stored public key (SPKI DER, base64url). */
export function checkSignature({ publicKey, alg }, data, signature) {
  const key = createPublicKey({ key: fromB64url(publicKey), format: "der", type: "spki" });
  if (alg === -7) return verify("sha256", data, { key, dsaEncoding: "der" }, signature);
  if (alg === -257) return verify("sha256", data, key, signature);
  if (alg === -8) return verify(null, data, key, signature);
  return false;
}

/** Authenticator data: the RP id hash, flags, counter, and a new credential when attested. */
export function parseAuthData(input) {
  const buf = Buffer.from(input);
  if (buf.length < 37) throw new Error("authenticator data is too short");
  const flags = buf[32];
  const out = {
    rpIdHash: buf.subarray(0, 32),
    up: Boolean(flags & 0x01),
    uv: Boolean(flags & 0x04),
    attested: Boolean(flags & 0x40),
    signCount: buf.readUInt32BE(33),
    credential: null,
  };
  if (out.attested) {
    if (buf.length < 55) throw new Error("authenticator data is too short for a credential");
    const idLength = buf.readUInt16BE(53);
    const credentialId = buf.subarray(55, 55 + idLength);
    if (credentialId.length !== idLength) throw new Error("authenticator data is truncated");
    const { value: cose } = decodeCbor(buf.subarray(55 + idLength));
    if (!(cose instanceof Map)) throw new Error("the credential's key is not a COSE key");
    out.credential = { id: Buffer.from(credentialId), cose };
  }
  return out;
}

const same = (a, b) => a.length === b.length && timingSafeEqual(a, b);

// ── The ceremony ─────────────────────────────────────────────────────

/**
 * @param {object} o
 * @param {import("@sochen/store").Store} o.store  where public keys and their counters live
 * @param {string} [o.rpId]                        the relying party: the page's host
 * @param {(origin: string) => boolean} o.originOk the app's own page origin(s)
 * @param {string} o.user                          the OS user, shown as the one approving
 * @param {() => Promise<boolean>} [o.askAdd]      the main process's own native question before another
 *                                                 key is added (the page cannot answer it); without it, none is
 */
export class Passkeys {
  constructor({ store, rpId = "localhost", originOk, user = "you", now = () => Date.now(), askAdd = async () => false }) {
    this.store = store;
    this.askAdd = askAdd;
    this.rpId = rpId;
    this.originOk = originOk;
    this.user = user;
    this.now = now;
    this.pending = new Map(); // challenge → { purpose, expires }
  }

  registered() {
    try {
      return this.store.passkeys();
    } catch {
      return [];
    }
  }

  /**
   * A one-time challenge for one action. `purpose` is a short string that
   * names it ("merge:<task id>"); the answer counts only for that action.
   */
  begin(purpose) {
    if (String(purpose).startsWith(`${ADD}`)) throw new Error("adding a key has its own flow");
    return this.challengeFor(String(purpose));
  }

  challengeFor(purpose, { mode = null } = {}) {
    const challenge = b64url(randomBytes(32));
    for (const [key, p] of this.pending) if (p.expires < this.now()) this.pending.delete(key);
    this.pending.set(challenge, { purpose, expires: this.now() + TTL_MS });
    const keys = this.registered();
    return {
      challenge,
      rpId: this.rpId,
      user: this.user,
      // No key yet: the page registers one, and the registration confirms.
      mode: mode ?? (keys.length ? "assert" : "register"),
      // For an assertion, the keys that may answer; for a registration, the ones not to register again.
      credentials: keys.map((k) => k.credentialId),
      userId: b64url(sha256(`sochen-board:${this.user}`).subarray(0, 16)),
      typedAllowed: keys.length === 0 && !purpose.startsWith(ADD),
    };
  }

  /**
   * Step one of adding a key from Settings. With no key yet it is a plain
   * registration; with one, the page must first answer with a registered key.
   */
  beginAdd() {
    return this.challengeFor(ADD);
  }

  /**
   * Step two: with no key, the registration itself; with one, an assertion
   * from it, which opens one registration challenge (returned as `next`);
   * step three is that registration, which adds the key.
   *
   * Between the assertion and the registration the main process asks its
   * own native question (`askAdd`). The OS prompt for the assertion names
   * no purpose, so a page could otherwise spend a touch meant for a merge
   * on enrolling a key of its own; the question is not the page's to skip.
   */
  async add(proof) {
    if (!proof || typeof proof !== "object") throw new Error("adding a key needs a passkey or security key");
    const step = this.pending.get(proof.challenge)?.purpose;
    if (!step) this.take(proof.challenge, ADD); // throws: not ours, or already used
    if (step === ADD_NEW && proof.kind === "register") return { added: this.enroll({ ...proof, purpose: ADD_NEW }).credentialId };
    if (this.registered().length === 0) {
      if (proof.kind !== "register") throw new Error("adding a key needs a passkey or security key");
      return { added: this.enroll({ ...proof, purpose: ADD }).credentialId };
    }
    if (proof.kind !== "assert") throw new Error("confirm with a registered key first, then add the new one");
    this.verify({ ...proof, purpose: ADD });
    if (!(await this.askAdd())) return { cancelled: true };
    return { next: this.challengeFor(ADD_NEW, { mode: "register" }) };
  }

  /** Take a challenge out of the pending set (it is never good twice). */
  take(challenge, purpose) {
    const p = this.pending.get(challenge);
    this.pending.delete(challenge);
    if (!p) throw new Error("that confirmation is not one this app asked for, or it was already used");
    if (p.expires < this.now()) throw new Error("that confirmation took too long; try again");
    if (p.purpose !== String(purpose)) throw new Error("that confirmation was for something else");
  }

  clientData(clientDataJSON, type, challenge) {
    let data;
    try {
      data = JSON.parse(fromB64url(clientDataJSON).toString("utf8"));
    } catch {
      throw new Error("the client data is not JSON");
    }
    if (data.type !== type) throw new Error(`expected a ${type} ceremony`);
    if (data.challenge !== challenge) throw new Error("the challenge does not match");
    if (!this.originOk(String(data.origin ?? ""))) throw new Error("the confirmation did not come from this app's own page");
    if (data.crossOrigin === true) throw new Error("a cross-origin confirmation is not accepted");
  }

  authData(raw) {
    const auth = parseAuthData(raw);
    if (!same(auth.rpIdHash, sha256(this.rpId))) throw new Error("the key answered for another site");
    if (!auth.up) throw new Error("the key did not see you present");
    if (!auth.uv) throw new Error("the key did not verify you (PIN, fingerprint or Windows Hello)");
    return auth;
  }

  /** First use: check the new credential and keep its public key. Confirms `purpose`. */
  register(proof) {
    if (this.registered().length) throw new Error("a passkey is registered here, so confirm with it");
    return this.enroll(proof);
  }

  /** Check a new credential and keep its public key. Callers decide whether a new key may be added. */
  enroll({ challenge, purpose, clientDataJSON, attestationObject }) {
    this.take(challenge, purpose);
    this.clientData(clientDataJSON, "webauthn.create", challenge);
    const { value: att } = decodeCbor(fromB64url(attestationObject));
    if (!(att instanceof Map) || !Buffer.isBuffer(att.get("authData"))) throw new Error("the attestation has no authenticator data");
    const auth = this.authData(att.get("authData"));
    if (!auth.credential) throw new Error("the key sent no credential");
    const { key, alg } = coseToKey(auth.credential.cose);
    const credentialId = b64url(auth.credential.id);
    if (this.registered().some((k) => k.credentialId === credentialId)) throw new Error("that key is already registered here");
    const publicKey = b64url(key.export({ type: "spki", format: "der" }));
    this.store.appendEvent({ kind: "passkey-registered", payload: { credentialId, publicKey, alg, signCount: auth.signCount, user: this.user } });
    return { credentialId, alg };
  }

  /** Later uses: check the assertion against the stored key. Confirms `purpose`. */
  verify({ challenge, purpose, credentialId, clientDataJSON, authenticatorData, signature }) {
    this.take(challenge, purpose);
    const stored = this.registered().find((k) => k.credentialId === credentialId);
    if (!stored) throw new Error("that key is not registered with this app");
    this.clientData(clientDataJSON, "webauthn.get", challenge);
    const rawAuth = fromB64url(authenticatorData);
    const auth = this.authData(rawAuth);
    const signed = Buffer.concat([rawAuth, sha256(fromB64url(clientDataJSON))]);
    if (!checkSignature(stored, signed, fromB64url(signature))) throw new Error("the signature does not verify");
    // A counter that does not move forward means a copied key; 0 means the authenticator keeps none.
    if ((auth.signCount !== 0 || stored.signCount !== 0) && auth.signCount <= stored.signCount) {
      throw new Error("the key's counter went backwards; it may have been copied");
    }
    this.store.appendEvent({ kind: "passkey-used", payload: { credentialId, signCount: auth.signCount } });
    return { credentialId };
  }

  /** No authenticator and no key registered: the person types `expected`. */
  typed({ challenge, purpose, text, expected }) {
    if (this.registered().length) throw new Error("a passkey is registered here, so confirm with it");
    this.take(challenge, purpose);
    if (String(text ?? "").trim().toLowerCase() !== String(expected).trim().toLowerCase()) {
      throw new Error(`type "${expected}" to confirm`);
    }
    return { typed: true };
  }

  /**
   * Check the proof for `purpose`; throws with the reason when it fails.
   * The proofs that count follow the state here: with a key registered,
   * only an assertion; with none, a registration or the typed name.
   */
  confirm(proof, purpose, { expected } = {}) {
    if (!proof || typeof proof !== "object") throw new Error("this needs your confirmation first");
    if (String(purpose).startsWith(ADD)) throw new Error("adding a key has its own flow");
    if (this.registered().length) {
      if (proof.kind === "assert") return this.verify({ ...proof, purpose });
      throw new Error("a passkey is registered here, so confirm with it");
    }
    if (proof.kind === "register") return this.register({ ...proof, purpose });
    if (proof.kind === "typed") return this.typed({ ...proof, purpose, expected });
    throw new Error("this needs your confirmation first");
  }
}

/**
 * End-to-end encryption for teams, with node:crypto only.
 *
 * Two versions of everything sealed travel on the wire. Version 2 (v0.1.1
 * on) is hybrid post-quantum, following NIST's PQC standards next to the
 * classical algorithms: break either kind alone and it still holds.
 *
 *   - A device has four key pairs, made on this computer and kept with
 *     Electron's safeStorage (team-vault.mjs): Ed25519 and ML-DSA-65
 *     (FIPS 204) to sign, X25519 and ML-KEM-768 (FIPS 203) to receive.
 *   - A team key is 32 random bytes, made on the creator's computer. Each
 *     has an id, a generation `n` and the version `v` it was made for;
 *     removing someone makes a new one.
 *   - A message is AES-256-GCM under the team key. Inside the ciphertext
 *     the sender signs the body, so a member knows which teammate wrote
 *     it, and the relay (which never holds a team key) can neither read
 *     nor forge one. v1: Ed25519. v2: Ed25519 and ML-DSA-65 over the same
 *     bytes, and both must hold.
 *   - A new team key reaches each member wrapped to their own keys, signed
 *     by the sender. v1: ephemeral X25519, HKDF-SHA256, AES-256-GCM. v2:
 *     the hybrid KEM below, then AES-256-GCM.
 *   - A message meant for one member (a review's diff, a run's prompt, a
 *     patch sent back) is sealed the same way to that member's keys, never
 *     under the team key, and the recipient's keys are in both the
 *     signature and the AAD: other members cannot open it, and the relay
 *     cannot hand it to anyone else.
 *   - An invite is a one-time code that carries a 32-byte secret out of
 *     band. HKDF splits it into a half the relay checks (it stores only
 *     its hash) and a half that seals, for the joiner, a one-time key
 *     (never the team key: team.mjs wraps that to the joiner after their
 *     hello under the one-time key). It is symmetric end to end, so a
 *     quantum computer gains nothing but Grover's square root on a
 *     256-bit secret.
 *
 * The hybrid KEM (v2), in the style of X-Wing: an ephemeral X25519 key
 * agreement with the recipient's X25519 key gives ss1; ML-KEM-768
 * encapsulation to their ML-KEM key gives (ct, ss2); the key is
 *
 *   HKDF-SHA256(ikm  = ss1 ‖ ss2,
 *               salt = SHA-256(eph_x25519_pub ‖ mlkem_ct ‖ recipient_x25519_pub ‖ recipient_mlkem_pk),
 *               info = "sochen-team-wrap-v2" or "sochen-team-direct-v2", 32 bytes)
 *
 * binding both ciphertexts and both public keys. A v1 thing is never
 * taken where v2 is required (`min`); team.mjs decides when that is.
 *
 * A v2 signature covers a hash of the signer's ML-DSA public key, and is
 * checked against the key the receiver has pinned for them, never one
 * the message brings (except a joiner's first hello, under the invite's
 * one-time key, where the caller asks for it). Which keys a member has is
 * team.mjs's business: they are pinned from the invite and from an
 * inviter's vouch. `pqFingerprint` covers all four public keys, for
 * people to compare out loud.
 *
 * Derived keys and shared secrets are wiped once used, on every path;
 * team keys themselves are JavaScript strings, which cannot be.
 */
import {
  createCipheriv, createDecipheriv, createHash, createPublicKey, decapsulate, diffieHellman, encapsulate, generateKeyPairSync, hkdfSync, randomBytes, sign, verify,
} from "node:crypto";
import { b64u, boxKey, privateKey, randomId, rawPublic, signingKey, unb64u } from "@sochen/sync/protocol.mjs";

export { randomId };

/** Sizes in bytes, from FIPS 203 (ML-KEM-768) and FIPS 204 (ML-DSA-65). */
export const SIZES = { kemPublic: 1184, kemCiphertext: 1088, dsaPublic: 1952, dsaSignature: 3309, edSignature: 64, x25519: 32 };

// The DER prefixes that wrap a raw public key as SPKI (RFC 9881 / RFC 9935 algorithm ids).
const KEM_SPKI = Buffer.from("308204b2300b0609608648016503040402038204a100", "hex");
const DSA_SPKI = Buffer.from("308207b2300b0609608648016503040312038207a100", "hex");

// The longest blob anything here parses: the relay takes 300 KiB per message.
const MAX_BLOB = 320 * 1024;

const exact = (bytes) => new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((bytes * 4) / 3)}}$`);
const KEM_KEY = exact(SIZES.kemPublic);
const KEM_CT = exact(SIZES.kemCiphertext);
const DSA_KEY = exact(SIZES.dsaPublic);
const DSA_SIG = exact(SIZES.dsaSignature);
const ED_SIG = exact(SIZES.edSignature);
const X_KEY = exact(SIZES.x25519);
const NONCE = exact(12);

const canonical = (s) => b64u(unb64u(s)) === s;
export const isKemKey = (s) => typeof s === "string" && KEM_KEY.test(s) && canonical(s);
export const isDsaKey = (s) => typeof s === "string" && DSA_KEY.test(s) && canonical(s);
export const isBoxKey = (s) => typeof s === "string" && X_KEY.test(s) && canonical(s);

/** What `open` and friends throw. team.mjs waits out the two "missing" ones. */
export const KEY_MISSING = "sealed with a key this device does not hold";
export const PQ_KEYS_MISSING = "the sender's post-quantum keys are not here yet";
export const DOWNGRADE = "refused: this team is post-quantum, and that came the older way";

const json = (value) => Buffer.from(JSON.stringify(value), "utf8");

/** Decode base64url that must match `pattern` exactly (length and alphabet), or throw. */
function strict(text, pattern, what) {
  if (typeof text !== "string" || !pattern.test(text)) throw new Error(`malformed ${what}`);
  const bytes = unb64u(text);
  // Canonical only: a spelling with stray trailing bits decodes the same, so it would let one key look like two.
  if (b64u(bytes) !== text) throw new Error(`malformed ${what}`);
  return bytes;
}

/** A blob's parts, checked for its prefix, count and overall size before anything is decoded. */
function parts(blob, prefix, count) {
  const text = String(blob ?? "");
  if (text.length > MAX_BLOB) throw new Error("too large");
  const p = text.split(".");
  if (p[0] !== prefix || p.length !== count || p.some((x) => !x)) return null;
  return p;
}

/** Which kind and version a blob is: `{ kind: "m"|"w"|"d"|"i", v: 1|2 }`, or null. */
export function blobVersion(blob) {
  const m = /^([mwdi])([12])\./.exec(String(blob ?? "").slice(0, 3));
  return m ? { kind: m[1], v: Number(m[2]) } : null;
}

// ── Keys ─────────────────────────────────────────────────────────────

const pkcs8 = (k) => b64u(k.export({ format: "der", type: "pkcs8" }));

function rawPq(keyObject, prefix) {
  const der = keyObject.export({ format: "der", type: "spki" });
  if (!der.subarray(0, prefix.length).equals(prefix)) throw new Error("unexpected key encoding");
  return b64u(der.subarray(prefix.length));
}

const cache = new Map();
/** A public KeyObject, kept for a while: the same few teammates' keys are used over and over. */
function cached(tag, raw, make) {
  const id = `${tag}:${raw}`;
  let k = cache.get(id);
  if (!k) {
    k = make();
    if (cache.size > 256) cache.clear();
    cache.set(id, k);
  }
  return k;
}

/** An ML-KEM-768 public KeyObject from its raw base64url form (1184 bytes). */
export function kemKey(raw) {
  return cached("kem", raw, () => createPublicKey({ key: Buffer.concat([KEM_SPKI, strict(raw, KEM_KEY, "ML-KEM key")]), format: "der", type: "spki" }));
}

/** An ML-DSA-65 public KeyObject from its raw base64url form (1952 bytes). */
export function dsaKey(raw) {
  return cached("dsa", raw, () => createPublicKey({ key: Buffer.concat([DSA_SPKI, strict(raw, DSA_KEY, "ML-DSA key")]), format: "der", type: "spki" }));
}

function pqPairs() {
  const k = generateKeyPairSync("ml-kem-768");
  const d = generateKeyPairSync("ml-dsa-65");
  return {
    kem: { public: rawPq(k.publicKey, KEM_SPKI), private: pkcs8(k.privateKey) },
    dsa: { public: rawPq(d.publicKey, DSA_SPKI), private: pkcs8(d.privateKey) },
  };
}

/** A device's key pairs, as base64url strings to keep in the vault. */
export function newDevice() {
  const s = generateKeyPairSync("ed25519");
  const x = generateKeyPairSync("x25519");
  return {
    sign: { public: rawPublic(s.publicKey), private: pkcs8(s.privateKey) },
    box: { public: rawPublic(x.publicKey), private: pkcs8(x.privateKey) },
    ...pqPairs(),
  };
}

/** Whether a saved device already has its post-quantum key pairs. */
export const hasPq = (device) => Boolean(device && isKemKey(device.kem?.public) && isDsaKey(device.dsa?.public) && device.kem.private && device.dsa.private);

/**
 * A device saved by v0.1.0 gets its post-quantum key pairs; its Ed25519
 * and X25519 keys stay, so it stays the same member of its team.
 */
export const withPq = (device) => (hasPq(device) ? device : { ...device, ...pqPairs() });

/** The device's keys as KeyObjects, ready to use. */
export function deviceKeys(device) {
  const pq = hasPq(device);
  return {
    key: device.sign.public,
    box: device.box.public,
    kem: pq ? device.kem.public : null,
    dsa: pq ? device.dsa.public : null,
    signPrivate: privateKey(device.sign.private),
    boxPrivate: privateKey(device.box.private),
    kemPrivate: pq ? privateKey(device.kem.private) : null,
    dsaPrivate: pq ? privateKey(device.dsa.private) : null,
  };
}

/** A new team key, one generation after `previous`, made (and wrapped) by `by`, for version `v`. */
export function newTeamKey(previous = 0, by = null, v = 1) {
  return { id: b64u(randomBytes(9)), n: previous + 1, key: b64u(randomBytes(32)), by, v };
}

/**
 * The generation a new key is measured against: the newest key held, or,
 * when every key was discarded (team.mjs drops those a removed member
 * made), the newest generation discarded.
 */
export function keyBase(keys, floor = 0) {
  return Math.max(floor ?? 0, ...keys.map((k) => k.n));
}

/**
 * Whether a key wrapped by a current teammate may be taken: one
 * generation ahead of the base, or the same generation (two teammates
 * rotated at once; currentKey picks the same one everywhere). A key
 * further ahead is refused, so nobody can plant a key that outranks the
 * next rotation.
 */
export function acceptableKey(keys, k, floor = 0) {
  const base = keyBase(keys, floor);
  return (k.n === base + 1 || k.n === base) && !keys.some((x) => x.id === k.id);
}

/** The key to send with: the newest generation, ties broken by id so every member picks the same. */
export function currentKey(keys) {
  return [...keys].sort((a, b) => b.n - a.n || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))[0] ?? null;
}

// ── Building blocks ──────────────────────────────────────────────────

function gcmSeal(key, plain, aad) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return { nonce, body };
}

function gcmOpen(key, nonce, sealed, aad) {
  if (nonce.length !== 12) throw new Error("malformed nonce");
  if (sealed.length < 16) throw new Error("too short");
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
}

/** AES-256-GCM under a key derived for this one message, wiped whatever happens. */
function sealWith(key, plain, aad) {
  try {
    return gcmSeal(key, plain, aad);
  } finally {
    key.fill(0);
  }
}

const signed = (label, items) => Buffer.from([label, ...items].join("\n"), "utf8");

/** A short, fixed-size name for a public key, for signatures to bind it without carrying it. */
const keyId = (raw) => b64u(createHash("sha256").update(unb64u(raw)).digest());

/**
 * The hybrid KEM's combiner: HKDF-SHA256 over ss1 ‖ ss2, salted with a
 * hash of both ciphertexts and both public keys. The shared secrets are
 * zeroed once used.
 */
export function combineHybrid(ss1, ss2, { eph, ct, box, kem }, info) {
  const ikm = Buffer.concat([ss1, ss2]);
  const salt = createHash("sha256").update(eph).update(ct).update(box).update(kem).digest();
  try {
    return Buffer.from(hkdfSync("sha256", ikm, salt, info, 32));
  } finally {
    ikm.fill(0);
    ss1.fill(0);
    ss2.fill(0);
  }
}

/** Encapsulate to a recipient's X25519 and ML-KEM-768 keys: `{ eph, ct, key }` (eph, ct in base64url). */
export function hybridEncapsulate({ box, kem }, info) {
  const boxBytes = strict(box, X_KEY, "X25519 key");
  const kemBytes = strict(kem, KEM_KEY, "ML-KEM key");
  const eph = generateKeyPairSync("x25519");
  const ephRaw = unb64u(rawPublic(eph.publicKey));
  const ss1 = diffieHellman({ privateKey: eph.privateKey, publicKey: boxKey(box) });
  const { sharedKey: ss2, ciphertext } = encapsulate(kemKey(kem));
  const key = combineHybrid(ss1, ss2, { eph: ephRaw, ct: ciphertext, box: boxBytes, kem: kemBytes }, info);
  return { eph: b64u(ephRaw), ct: b64u(ciphertext), key };
}

/** The other side: the same key from `{ eph, ct }` and this device's private keys. */
export function hybridDecapsulate({ eph, ct }, { box, boxPrivate, kem, kemPrivate }, info) {
  const ephBytes = strict(eph, X_KEY, "ephemeral key");
  const ctBytes = strict(ct, KEM_CT, "ML-KEM ciphertext");
  if (!kemPrivate || !isKemKey(kem)) throw new Error("this device has no post-quantum keys");
  const ss1 = diffieHellman({ privateKey: boxPrivate, publicKey: boxKey(eph) });
  // ML-KEM rejects implicitly: a changed ciphertext gives an unrelated secret, so the AEAD fails.
  let ss2;
  try {
    ss2 = decapsulate(kemPrivate, ctBytes);
  } catch (err) {
    ss1.fill(0);
    throw err;
  }
  return combineHybrid(ss1, ss2, { eph: ephBytes, ct: ctBytes, box: unb64u(box), kem: unb64u(kem) }, info);
}

/** Ed25519 and ML-DSA-65 over the same bytes. */
export function hybridSign(bytes, { signPrivate, dsaPrivate }) {
  if (!dsaPrivate) throw new Error("this device has no post-quantum keys");
  return { s: b64u(sign(null, bytes, signPrivate)), q: b64u(sign(null, bytes, dsaPrivate)) };
}

/** Both signatures must hold: Ed25519 by `from`, ML-DSA-65 by `dsa`. */
export function hybridVerify(bytes, { s, q }, { from, dsa }) {
  let ed = false;
  let pq = false;
  try {
    ed = verify(null, bytes, signingKey(from), strict(s, ED_SIG, "Ed25519 signature"));
  } catch {
    ed = false;
  }
  try {
    pq = verify(null, bytes, dsaKey(dsa), strict(q, DSA_SIG, "ML-DSA signature"));
  } catch {
    pq = false;
  }
  return ed && pq;
}

const publicDsa = new WeakMap();
/** The ML-DSA public key that goes with a private one, as raw base64url (derived once per KeyObject). */
function dsaPublicOf(dsaPrivate) {
  let raw = publicDsa.get(dsaPrivate);
  if (!raw) {
    raw = rawPq(createPublicKey(dsaPrivate), DSA_SPKI);
    publicDsa.set(dsaPrivate, raw);
  }
  return raw;
}

/**
 * The signed envelope inside every ciphertext: the body as text, the
 * time, the signature(s). v2 signs a hash of the signer's ML-DSA public
 * key too, so each signature names the key pair it was made with; with
 * `withKey`, that public key also travels in the envelope (`k`), for a
 * receiver who has none for the signer yet (a joiner's first hello, under
 * the invite's one-time key).
 */
function envelope(v, label, items, body, at, keys, { withKey = false } = {}) {
  const text = JSON.stringify(body);
  if (v === 1) return json({ b: text, t: at, s: b64u(sign(null, signed(label, [...items, at, text]), keys.signPrivate)) });
  if (!keys.dsaPrivate) throw new Error("this device has no post-quantum keys");
  const dsa = dsaPublicOf(keys.dsaPrivate);
  const bytes = signed(label, [...items, keyId(dsa), at, text]);
  return json({ b: text, t: at, ...hybridSign(bytes, keys), ...(withKey ? { k: dsa } : {}) });
}

/**
 * Check an envelope's signature(s), then parse its body. `dsa` is the
 * sender's ML-DSA key, or a function of the key the envelope carries
 * (`k`, not yet verified) that says which key to use. Returns the key
 * that verified it, so a caller can check the body names the same.
 */
function unseal(v, label, items, plain, { from, dsa }) {
  const env = JSON.parse(plain.toString("utf8"));
  const { b, t } = env ?? {};
  if (typeof b !== "string" || !Number.isFinite(t)) throw new Error("not a signed envelope");
  let good;
  let key = null;
  if (v === 1) {
    try {
      good = verify(null, signed(label, [...items, t, b]), signingKey(from), strict(env.s, ED_SIG, "signature"));
    } catch {
      good = false;
    }
  } else {
    key = typeof dsa === "function" ? dsa(typeof env.k === "string" ? env.k : null) : dsa;
    if (!isDsaKey(key)) throw new Error(PQ_KEYS_MISSING);
    good = hybridVerify(signed(label, [...items, keyId(key), t, b]), env, { from, dsa: key });
  }
  if (!good) throw new Error("the sender's signature does not hold");
  // Only what verified is parsed.
  return { body: JSON.parse(b), at: t, dsa: key };
}

const atLeast = (v, min) => {
  if (v < min) throw new Error(DOWNGRADE);
};

// ── Messages for the whole team ──────────────────────────────────────

/**
 * Seal a message for the team: `m1.<keyId>.<nonce>.<ciphertext>`, or
 * `m2.…` with both signatures. The body is any JSON value; `from` is the
 * sender's Ed25519 key.
 */
export function seal(teamKey, { team, from, body, signPrivate, dsaPrivate = null, v = 1, at = Date.now(), withKey = false }) {
  const label = v === 2 ? "sochen-team-msg-sig-v2" : "sochen-team-msg-sig-v1";
  const plain = envelope(v, label, [team, teamKey.id, from], body, at, { signPrivate, dsaPrivate }, { withKey });
  const key = unb64u(teamKey.key);
  try {
    const { nonce, body: c } = gcmSeal(key, plain, `sochen-team-msg-v${v}|${team}|${teamKey.id}|${from}`);
    return `m${v}.${teamKey.id}.${b64u(nonce)}.${b64u(c)}`;
  } finally {
    key.fill(0);
  }
}

/**
 * Open a sealed message with whichever of `keys` it names, and check
 * that `from` (who the relay says sent it) really signed it. Throws on
 * any mismatch: an unknown key, a changed byte, another sender. With
 * `min: 2`, a v1 message, or a v2 one under a key made for v1, is refused.
 */
export function open(keys, blob, { team, from, dsa = null, min = 1 }) {
  const ver = blobVersion(blob);
  if (ver?.kind !== "m") throw new Error("not a sealed message");
  atLeast(ver.v, min);
  const p = parts(blob, `m${ver.v}`, 4);
  if (!p) throw new Error("not a sealed message");
  const [, id, nonce, c] = p;
  const teamKey = keys.find((k) => k.id === id);
  if (!teamKey) throw new Error(KEY_MISSING);
  atLeast(teamKey.v ?? 1, min);
  const key = unb64u(teamKey.key);
  let plain;
  try {
    plain = gcmOpen(key, strict(nonce, NONCE, "nonce"), unb64u(c), `sochen-team-msg-v${ver.v}|${team}|${id}|${from}`);
  } finally {
    key.fill(0);
  }
  const label = ver.v === 2 ? "sochen-team-msg-sig-v2" : "sochen-team-msg-sig-v1";
  const { body, at, dsa: signer } = unseal(ver.v, label, [team, id, from], plain, { from, dsa });
  return { body, at, keyId: id, n: teamKey.n, v: ver.v, dsa: signer };
}

// ── Team keys, wrapped to one member ─────────────────────────────────

const wrapKey = (shared, eph, to) => Buffer.from(hkdfSync("sha256", shared, Buffer.concat([unb64u(eph), unb64u(to)]), "sochen-team-wrap-v1", 32));

/**
 * Wrap a payload (a new team key) to one member, signed by the sender.
 * `to` is their X25519 key (v1: `w1.<ephemeral>.<nonce>.<ciphertext>`)
 * or `{ box, kem }` with their ML-KEM key too (v2, hybrid:
 * `w2.<ephemeral>.<mlkem-ct>.<nonce>.<ciphertext>`).
 */
export function wrapFor(to, payload, { team, from, signPrivate, dsaPrivate = null, at = Date.now() }) {
  const toBox = typeof to === "string" ? to : to.box;
  if (typeof to === "object" && to.kem) {
    // Signed first, so nothing can throw while a derived key is in memory but the AEAD.
    const plain = envelope(2, "sochen-team-wrap-sig-v2", [team, from, toBox, keyId(to.kem)], payload, at, { signPrivate, dsaPrivate });
    const { eph, ct, key } = hybridEncapsulate({ box: toBox, kem: to.kem }, "sochen-team-wrap-v2");
    const { nonce, body } = sealWith(key, plain, `sochen-team-wrap-v2|${team}|${from}|${toBox}`);
    return `w2.${eph}.${ct}.${b64u(nonce)}.${b64u(body)}`;
  }
  const plain = envelope(1, "sochen-team-wrap-sig-v1", [team, from, toBox], payload, at, { signPrivate });
  const eph = generateKeyPairSync("x25519");
  const ephRaw = rawPublic(eph.publicKey);
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: boxKey(toBox) });
  const key = wrapKey(shared, ephRaw, toBox);
  shared.fill(0);
  const { nonce, body } = sealWith(key, plain, `sochen-team-wrap-v1|${team}|${from}|${toBox}`);
  return `w1.${ephRaw}.${b64u(nonce)}.${b64u(body)}`;
}

/** Unwrap a payload sent to this device, checking the sender signed it. */
export function unwrap(blob, { team, from, box, boxPrivate, kem = null, kemPrivate = null, dsa = null, min = 1 }) {
  const ver = blobVersion(blob);
  if (ver?.kind !== "w") throw new Error("not a wrapped key");
  atLeast(ver.v, min);
  if (ver.v === 2) {
    const p = parts(blob, "w2", 5);
    if (!p) throw new Error("not a wrapped key");
    const [, eph, ct, nonce, c] = p;
    const key = hybridDecapsulate({ eph, ct }, { box, boxPrivate, kem, kemPrivate }, "sochen-team-wrap-v2");
    let plain;
    try {
      plain = gcmOpen(key, strict(nonce, NONCE, "nonce"), unb64u(c), `sochen-team-wrap-v2|${team}|${from}|${box}`);
    } finally {
      key.fill(0);
    }
    const { body, at } = unseal(2, "sochen-team-wrap-sig-v2", [team, from, box, keyId(kem)], plain, { from, dsa });
    return { payload: body, at, v: 2 };
  }
  const p = parts(blob, "w1", 4);
  if (!p) throw new Error("not a wrapped key");
  const [, eph, nonce, c] = p;
  const shared = diffieHellman({ privateKey: boxPrivate, publicKey: boxKey(eph) });
  const key = wrapKey(shared, eph, box);
  shared.fill(0);
  let plain;
  try {
    plain = gcmOpen(key, strict(nonce, NONCE, "nonce"), unb64u(c), `sochen-team-wrap-v1|${team}|${from}|${box}`);
  } finally {
    key.fill(0);
  }
  const { body, at } = unseal(1, "sochen-team-wrap-sig-v1", [team, from, box], plain, { from });
  return { payload: body, at, v: 1 };
}

// ── Messages for one member ──────────────────────────────────────────

const directKey = (shared, eph, to) => Buffer.from(hkdfSync("sha256", shared, Buffer.concat([unb64u(eph), unb64u(to)]), "sochen-team-direct-v1", 32));
const directAad = (v, team, from, to, toBox) => `sochen-team-direct-v${v}|${team}|${from}|${to}|${toBox}`;

/**
 * Seal a message for one member, naming them (`to`, their signing key)
 * in the signature and the AAD. To their X25519 key `toBox`
 * (`d1.<ephemeral>.<nonce>.<ciphertext>`), or, with their ML-KEM key
 * `toKem`, hybrid (`d2.<ephemeral>.<mlkem-ct>.<nonce>.<ciphertext>`).
 */
export function sealTo({ to, toBox, toKem = null }, body, { team, from, signPrivate, dsaPrivate = null, at = Date.now() }) {
  if (toKem) {
    const plain = envelope(2, "sochen-team-direct-sig-v2", [team, from, to, toBox, keyId(toKem)], body, at, { signPrivate, dsaPrivate });
    const { eph, ct, key } = hybridEncapsulate({ box: toBox, kem: toKem }, "sochen-team-direct-v2");
    const { nonce, body: c } = sealWith(key, plain, directAad(2, team, from, to, toBox));
    return `d2.${eph}.${ct}.${b64u(nonce)}.${b64u(c)}`;
  }
  const plain = envelope(1, "sochen-team-direct-sig-v1", [team, from, to, toBox], body, at, { signPrivate });
  const eph = generateKeyPairSync("x25519");
  const ephRaw = rawPublic(eph.publicKey);
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: boxKey(toBox) });
  const key = directKey(shared, ephRaw, toBox);
  shared.fill(0);
  const { nonce, body: c } = sealWith(key, plain, directAad(1, team, from, to, toBox));
  return `d1.${ephRaw}.${b64u(nonce)}.${b64u(c)}`;
}

/**
 * Open a message sealed to this device (`me`, `box`, `kem`), checking
 * that `from` signed it for exactly this device. Throws otherwise.
 */
export function openFrom(blob, { team, from, me, box, boxPrivate, kem = null, kemPrivate = null, dsa = null, min = 1 }) {
  const ver = blobVersion(blob);
  if (ver?.kind !== "d") throw new Error("not a direct message");
  atLeast(ver.v, min);
  if (ver.v === 2) {
    const p = parts(blob, "d2", 5);
    if (!p) throw new Error("not a direct message");
    const [, eph, ct, nonce, c] = p;
    const key = hybridDecapsulate({ eph, ct }, { box, boxPrivate, kem, kemPrivate }, "sochen-team-direct-v2");
    let plain;
    try {
      plain = gcmOpen(key, strict(nonce, NONCE, "nonce"), unb64u(c), directAad(2, team, from, me, box));
    } finally {
      key.fill(0);
    }
    const { body, at } = unseal(2, "sochen-team-direct-sig-v2", [team, from, me, box, keyId(kem)], plain, { from, dsa });
    return { body, at, v: 2 };
  }
  const p = parts(blob, "d1", 4);
  if (!p) throw new Error("not a direct message");
  const [, eph, nonce, c] = p;
  const shared = diffieHellman({ privateKey: boxPrivate, publicKey: boxKey(eph) });
  const key = directKey(shared, eph, box);
  shared.fill(0);
  let plain;
  try {
    plain = gcmOpen(key, strict(nonce, NONCE, "nonce"), unb64u(c), directAad(1, team, from, me, box));
  } finally {
    key.fill(0);
  }
  const { body, at } = unseal(1, "sochen-team-direct-sig-v1", [team, from, me, box], plain, { from });
  return { body, at, v: 1 };
}

// ── Invites ──────────────────────────────────────────────────────────

/**
 * The invite secret's two halves: `auth` for the relay, `wrap` that never
 * leaves members' computers. The same for both versions: it is symmetric
 * from a 256-bit secret, which a quantum computer does not break.
 */
export function inviteKeys(secret) {
  const ikm = strict(secret, X_KEY, "invite secret");
  const both = Buffer.from(hkdfSync("sha256", ikm, Buffer.from("sochen-team-invite-v1"), "auth+wrap", 64));
  ikm.fill(0);
  const auth = both.subarray(0, 32);
  return { auth: b64u(auth), authHash: createHash("sha256").update(auth).digest("hex"), wrap: both.subarray(32) };
}

/** The longest sealed invite made here: a relay from v0.1.0 takes at most 8 KiB. */
export const MAX_INVITE_BLOB = 8 * 1024;

/** Seal what a joiner needs (a one-time key and the inviter's keys) with the invite's wrap half. */
export function sealInvite(secret, payload, { team, invite, v = 1 }) {
  const { wrap } = inviteKeys(secret);
  const { nonce, body } = gcmSeal(wrap, json(payload), `sochen-team-invite-v${v}|${team}|${invite}`);
  wrap.fill(0);
  return `i${v}.${b64u(nonce)}.${b64u(body)}`;
}

/** Open a sealed invite; `v` is the code's version, and the blob must be the same. */
export function openInvite(secret, blob, { team, invite, v = 1 }) {
  const p = parts(blob, `i${v}`, 3);
  if (!p || String(blob).length > 2 * MAX_INVITE_BLOB) throw new Error("not a sealed invite");
  const [, nonce, c] = p;
  const { wrap } = inviteKeys(secret);
  try {
    return JSON.parse(gcmOpen(wrap, strict(nonce, NONCE, "nonce"), unb64u(c), `sochen-team-invite-v${v}|${team}|${invite}`).toString("utf8"));
  } finally {
    wrap.fill(0);
  }
}

const CODE = /^sochen-team-([12])\.([A-Za-z0-9_-]{1,2048})$/;

/**
 * The one-time code a person passes to the joiner themselves (chat, in
 * person). `sochen-team-2.` is a post-quantum team's: v0.1.0 does not
 * know the prefix, so it refuses the code before it is used.
 */
export function encodeInvite({ server, team, invite, secret, v = 1 }) {
  return `sochen-team-${v}.${b64u(json({ s: server, t: team, i: invite, k: secret }))}`;
}

export function decodeInvite(code) {
  const text = String(code ?? "").trim().replace(/\s+/g, "");
  const m = CODE.exec(text.slice(0, 2100));
  if (!m) {
    if (text.startsWith("sochen-team-")) throw new Error(/^sochen-team-[12]\./.test(text) ? "that code is damaged; ask for a new one" : "that code is from a newer Sochen Board; update this app first");
    throw new Error("that is not a Sochen Board team code");
  }
  let o;
  try {
    o = JSON.parse(unb64u(m[2]).toString("utf8"));
  } catch {
    throw new Error("that code is damaged; ask for a new one");
  }
  if (!o || typeof o.s !== "string" || typeof o.t !== "string" || typeof o.i !== "string" || !isBoxKey(o.k)) {
    throw new Error("that code is damaged; ask for a new one");
  }
  return { server: o.s, team: o.t, invite: o.i, secret: o.k, v: Number(m[1]) };
}

/** A new invite: its id and secret. */
export const newInvite = () => ({ invite: randomId(), secret: b64u(randomBytes(32)) });

/** A short fingerprint of a signing key, for people to compare out loud: a member without post-quantum keys. */
export function fingerprint(key) {
  const hex = createHash("sha256").update(unb64u(key)).digest("hex").slice(0, 16).toUpperCase();
  return hex.match(/.{4}/g).join(" ");
}

/** SHA-256 over all four of a member's public keys, each of fixed length, after a label. */
function memberHash({ key, box, kem, dsa }) {
  return createHash("sha256")
    .update("sochen-member-keys-v2\n")
    .update(strict(key, X_KEY, "Ed25519 key"))
    .update(strict(box, X_KEY, "X25519 key"))
    .update(strict(kem, KEM_KEY, "ML-KEM key"))
    .update(strict(dsa, DSA_KEY, "ML-DSA key"))
    .digest();
}

/**
 * The fingerprint of a member with post-quantum keys: 128 bits over their
 * Ed25519, X25519, ML-KEM-768 and ML-DSA-65 public keys, so comparing it
 * out loud checks all four (and 128 bits leave a quantum search for a
 * second preimage at 2^64).
 */
export function pqFingerprint(member) {
  return memberHash(member).subarray(0, 16).toString("hex").toUpperCase().match(/.{4}/g).join(" ");
}

/** The same hash, whole, as an id: what a rotation names for each member it was made for. */
export const memberId = (member) => b64u(memberHash(member));

// The team crypto as released in v0.1.0 (git show v0.1.0:apps/desktop/main/team-crypto.mjs), unchanged, for the mixed-version tests.
/**
 * End-to-end encryption for teams, with node:crypto only.
 *
 *   - A device has two key pairs, made on this computer and kept with
 *     Electron's safeStorage (team-vault.mjs): Ed25519 to sign, X25519 to
 *     receive team keys.
 *   - A team key is 32 random bytes, made on the creator's computer. Each
 *     has an id and a generation `n`; removing someone makes a new one.
 *   - A message is AES-256-GCM under the team key. Inside the ciphertext
 *     the sender signs the body with their Ed25519 key, so a member knows
 *     which teammate wrote it, and the relay (which never holds a team
 *     key) can neither read nor forge one.
 *   - A new team key reaches each member wrapped to their X25519 key:
 *     ephemeral X25519, HKDF-SHA256, AES-256-GCM, signed by the sender.
 *   - A message meant for one member (a review's diff, a run's prompt, a
 *     patch sent back) is sealed the same way to that member's X25519
 *     key, never under the team key, and the recipient's keys are in both
 *     the signature and the AAD: other members cannot open it, and the
 *     relay cannot hand it to anyone else.
 *   - An invite is a one-time code that carries a 32-byte secret out of
 *     band. HKDF splits it into a half the relay checks (it stores only
 *     its hash) and a half that seals, for the joiner, a one-time key
 *     (never the team key: team.mjs wraps that to the joiner after their
 *     hello under the one-time key).
 */
import { createCipheriv, createDecipheriv, createHash, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign, verify } from "node:crypto";
import { b64u, boxKey, privateKey, randomId, rawPublic, signingKey, unb64u } from "@sochen/sync/protocol.mjs";

export { randomId };

const json = (value) => Buffer.from(JSON.stringify(value), "utf8");

/** A device's key pairs, as base64url strings to keep in the vault. */
export function newDevice() {
  const s = generateKeyPairSync("ed25519");
  const x = generateKeyPairSync("x25519");
  const pkcs8 = (k) => b64u(k.export({ format: "der", type: "pkcs8" }));
  return {
    sign: { public: rawPublic(s.publicKey), private: pkcs8(s.privateKey) },
    box: { public: rawPublic(x.publicKey), private: pkcs8(x.privateKey) },
  };
}

/** The device's keys as KeyObjects, ready to use. */
export function deviceKeys(device) {
  return {
    key: device.sign.public,
    box: device.box.public,
    signPrivate: privateKey(device.sign.private),
    boxPrivate: privateKey(device.box.private),
  };
}

/** A new team key, one generation after `previous`, made (and wrapped) by `by`. */
export function newTeamKey(previous = 0, by = null) {
  return { id: b64u(randomBytes(9)), n: previous + 1, key: b64u(randomBytes(32)), by };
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

function gcmSeal(key, plain, aad) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return { nonce, body };
}

function gcmOpen(key, nonce, sealed, aad) {
  if (sealed.length < 16) throw new Error("too short");
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
}

const signed = (label, parts) => Buffer.from([label, ...parts].join("\n"), "utf8");

/**
 * Seal a message for the team: `m1.<keyId>.<nonce>.<ciphertext>`.
 * The body is any JSON value; `from` is the sender's signing key.
 */
export function seal(teamKey, { team, from, body, signPrivate, at = Date.now() }) {
  const text = JSON.stringify(body);
  const sig = b64u(sign(null, signed("sochen-team-msg-sig-v1", [team, teamKey.id, from, at, text]), signPrivate));
  const aad = `sochen-team-msg-v1|${team}|${teamKey.id}|${from}`;
  const { nonce, body: c } = gcmSeal(unb64u(teamKey.key), json({ b: text, t: at, s: sig }), aad);
  return `m1.${teamKey.id}.${b64u(nonce)}.${b64u(c)}`;
}

/** What `open` throws when the message names a key not held here (yet): the one error worth waiting out. */
export const KEY_MISSING = "sealed with a key this device does not hold";

/**
 * Open a sealed message with whichever of `keys` it names, and check
 * that `from` (who the relay says sent it) really signed it. Throws on
 * any mismatch: an unknown key, a changed byte, another sender.
 */
export function open(keys, blob, { team, from }) {
  const [v, keyId, nonce, c] = String(blob).split(".");
  if (v !== "m1" || !keyId || !nonce || !c) throw new Error("not a sealed message");
  const teamKey = keys.find((k) => k.id === keyId);
  if (!teamKey) throw new Error(KEY_MISSING);
  const plain = gcmOpen(unb64u(teamKey.key), unb64u(nonce), unb64u(c), `sochen-team-msg-v1|${team}|${keyId}|${from}`);
  const { b, t, s } = JSON.parse(plain.toString("utf8"));
  if (!verify(null, signed("sochen-team-msg-sig-v1", [team, keyId, from, t, b]), signingKey(from), unb64u(s))) {
    throw new Error("the sender's signature does not hold");
  }
  return { body: JSON.parse(b), at: t, keyId, n: teamKey.n };
}

const wrapKey = (shared, eph, to) => Buffer.from(hkdfSync("sha256", shared, Buffer.concat([unb64u(eph), unb64u(to)]), "sochen-team-wrap-v1", 32));

/**
 * Wrap a payload (a new team key) to one member's X25519 key:
 * `w1.<ephemeral>.<nonce>.<ciphertext>`, signed by the sender.
 */
export function wrapFor(toBox, payload, { team, from, signPrivate, at = Date.now() }) {
  const eph = generateKeyPairSync("x25519");
  const ephRaw = rawPublic(eph.publicKey);
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: boxKey(toBox) });
  const text = JSON.stringify(payload);
  const sig = b64u(sign(null, signed("sochen-team-wrap-sig-v1", [team, from, toBox, at, text]), signPrivate));
  const { nonce, body } = gcmSeal(wrapKey(shared, ephRaw, toBox), json({ b: text, t: at, s: sig }), `sochen-team-wrap-v1|${team}|${from}|${toBox}`);
  return `w1.${ephRaw}.${b64u(nonce)}.${b64u(body)}`;
}

/** Unwrap a payload sent to this device, checking the sender signed it. */
export function unwrap(blob, { team, from, box, boxPrivate }) {
  const [v, eph, nonce, c] = String(blob).split(".");
  if (v !== "w1" || !eph || !nonce || !c) throw new Error("not a wrapped key");
  const shared = diffieHellman({ privateKey: boxPrivate, publicKey: boxKey(eph) });
  const plain = gcmOpen(wrapKey(shared, eph, box), unb64u(nonce), unb64u(c), `sochen-team-wrap-v1|${team}|${from}|${box}`);
  const { b, t, s } = JSON.parse(plain.toString("utf8"));
  if (!verify(null, signed("sochen-team-wrap-sig-v1", [team, from, box, t, b]), signingKey(from), unb64u(s))) {
    throw new Error("the sender's signature does not hold");
  }
  return { payload: JSON.parse(b), at: t };
}

const directKey = (shared, eph, to) => Buffer.from(hkdfSync("sha256", shared, Buffer.concat([unb64u(eph), unb64u(to)]), "sochen-team-direct-v1", 32));
const directAad = (team, from, to, toBox) => `sochen-team-direct-v1|${team}|${from}|${to}|${toBox}`;

/**
 * Seal a message for one member: `d1.<ephemeral>.<nonce>.<ciphertext>`,
 * to their X25519 key `toBox`, naming them (`to`, their signing key) in
 * the signature and the AAD.
 */
export function sealTo({ to, toBox }, body, { team, from, signPrivate, at = Date.now() }) {
  const eph = generateKeyPairSync("x25519");
  const ephRaw = rawPublic(eph.publicKey);
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: boxKey(toBox) });
  const text = JSON.stringify(body);
  const sig = b64u(sign(null, signed("sochen-team-direct-sig-v1", [team, from, to, toBox, at, text]), signPrivate));
  const { nonce, body: c } = gcmSeal(directKey(shared, ephRaw, toBox), json({ b: text, t: at, s: sig }), directAad(team, from, to, toBox));
  return `d1.${ephRaw}.${b64u(nonce)}.${b64u(c)}`;
}

/**
 * Open a message sealed to this device (`me`, `box`), checking that
 * `from` signed it for exactly this device. Throws otherwise.
 */
export function openFrom(blob, { team, from, me, box, boxPrivate }) {
  const [v, eph, nonce, c] = String(blob).split(".");
  if (v !== "d1" || !eph || !nonce || !c) throw new Error("not a direct message");
  const shared = diffieHellman({ privateKey: boxPrivate, publicKey: boxKey(eph) });
  const plain = gcmOpen(directKey(shared, eph, box), unb64u(nonce), unb64u(c), directAad(team, from, me, box));
  const { b, t, s } = JSON.parse(plain.toString("utf8"));
  if (!verify(null, signed("sochen-team-direct-sig-v1", [team, from, me, box, t, b]), signingKey(from), unb64u(s))) {
    throw new Error("the sender's signature does not hold");
  }
  return { body: JSON.parse(b), at: t };
}

/** The invite secret's two halves: `auth` for the relay, `wrap` that never leaves members' computers. */
export function inviteKeys(secret) {
  const ikm = unb64u(secret);
  if (ikm.length !== 32) throw new Error("an invite secret is 32 bytes");
  const both = Buffer.from(hkdfSync("sha256", ikm, Buffer.from("sochen-team-invite-v1"), "auth+wrap", 64));
  const auth = both.subarray(0, 32);
  return { auth: b64u(auth), authHash: createHash("sha256").update(auth).digest("hex"), wrap: both.subarray(32) };
}

/** Seal what a joiner needs (a one-time key and the inviter's keys) with the invite's wrap half. */
export function sealInvite(secret, payload, { team, invite }) {
  const { nonce, body } = gcmSeal(inviteKeys(secret).wrap, json(payload), `sochen-team-invite-v1|${team}|${invite}`);
  return `i1.${b64u(nonce)}.${b64u(body)}`;
}

export function openInvite(secret, blob, { team, invite }) {
  const [v, nonce, c] = String(blob).split(".");
  if (v !== "i1" || !nonce || !c) throw new Error("not a sealed invite");
  return JSON.parse(gcmOpen(inviteKeys(secret).wrap, unb64u(nonce), unb64u(c), `sochen-team-invite-v1|${team}|${invite}`).toString("utf8"));
}

const CODE_PREFIX = "sochen-team-1.";

/** The one-time code a person passes to the joiner themselves (chat, in person). */
export function encodeInvite({ server, team, invite, secret }) {
  return CODE_PREFIX + b64u(json({ s: server, t: team, i: invite, k: secret }));
}

export function decodeInvite(code) {
  const text = String(code ?? "").trim().replace(/\s+/g, "");
  if (!text.startsWith(CODE_PREFIX)) throw new Error("that is not a Sochen Board team code");
  let o;
  try {
    o = JSON.parse(unb64u(text.slice(CODE_PREFIX.length)).toString("utf8"));
  } catch {
    throw new Error("that code is damaged; ask for a new one");
  }
  if (!o || typeof o.s !== "string" || typeof o.t !== "string" || typeof o.i !== "string" || typeof o.k !== "string") {
    throw new Error("that code is damaged; ask for a new one");
  }
  return { server: o.s, team: o.t, invite: o.i, secret: o.k };
}

/** A new invite: its id and secret. */
export const newInvite = () => ({ invite: randomId(), secret: b64u(randomBytes(32)) });

/** A short fingerprint of a signing key, for people to compare out loud. */
export function fingerprint(key) {
  const hex = createHash("sha256").update(unb64u(key)).digest("hex").slice(0, 16).toUpperCase();
  return hex.match(/.{4}/g).join(" ");
}

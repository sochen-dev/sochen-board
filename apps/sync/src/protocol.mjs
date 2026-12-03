/**
 * The request signature both sides share.
 *
 * There are no accounts. A member is an Ed25519 public key, and every
 * request carries four headers: the key, the time, a random nonce and a
 * signature over
 *
 *   sochen-sync-v1 \n METHOD \n /path?query \n time \n nonce \n sha256(body)
 *
 * The server refuses a time more than five minutes off its own clock and
 * a nonce it has already seen from that key, so a captured request cannot
 * be sent again. Keys travel as their raw 32 bytes in base64url.
 *
 * This signature stays Ed25519 alone, on purpose, while what members seal
 * for each other is hybrid post-quantum (apps/desktop team-crypto.mjs). It
 * only tells the relay which member is asking: the relay reads nothing
 * either way, and every message inside is signed again, both ways, by its
 * sender. Forging one needs a quantum computer at the time of the forgery
 * (a request is good for five minutes). What it would gain is the relay
 * operator's power, extended to whoever on the network has that computer:
 * see who talks to which team and when, fetch ciphertext, post ciphertext
 * members refuse, and act for a member at the relay, including making them
 * leave (which teammates then take as final) or, as the owner, removing
 * others. It reads and forges no message in a post-quantum team. Recorded
 * traffic is the harvest-now risk, and that is confidentiality, which the
 * hybrid KEM covers. Keeping it means a relay from v0.1.0 serves v0.1.1 apps
 * unchanged, on Node 22, with 64-byte signatures on every long poll
 * rather than 3.3 KB ones.
 */
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from "node:crypto";

export const VERSION = "sochen-sync-v1";
export const HEADERS = { key: "x-sochen-key", time: "x-sochen-time", nonce: "x-sochen-nonce", sig: "x-sochen-sig" };
export const MAX_SKEW_MS = 5 * 60_000;

// The DER prefixes that wrap a raw 32-byte key as SPKI.
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const X25519_SPKI = Buffer.from("302a300506032b656e032100", "hex");

export const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export const b64u = (buf) => Buffer.from(buf).toString("base64url");
export const unb64u = (text) => Buffer.from(String(text ?? ""), "base64url");

/** A random id: 16 bytes, 22 characters. */
export const randomId = () => b64u(randomBytes(16));

export function bodyHash(body) {
  return createHash("sha256").update(body ?? Buffer.alloc(0)).digest("hex");
}

export function canonical({ method, path, time, nonce, body }) {
  return [VERSION, String(method).toUpperCase(), path, String(time), nonce, bodyHash(body)].join("\n");
}

/** An Ed25519 public KeyObject from its raw base64url form. */
export function signingKey(raw) {
  const bytes = unb64u(raw);
  if (bytes.length !== 32) throw new Error("a signing key is 32 bytes");
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI, bytes]), format: "der", type: "spki" });
}

/** An X25519 public KeyObject from its raw base64url form. */
export function boxKey(raw) {
  const bytes = unb64u(raw);
  if (bytes.length !== 32) throw new Error("a box key is 32 bytes");
  return createPublicKey({ key: Buffer.concat([X25519_SPKI, bytes]), format: "der", type: "spki" });
}

/** The raw base64url form of a public key (Ed25519 or X25519). */
export const rawPublic = (keyObject) => b64u(keyObject.export({ format: "der", type: "spki" }).subarray(12));

/** A private KeyObject from base64url PKCS#8. */
export const privateKey = (pkcs8) => createPrivateKey({ key: unb64u(pkcs8), format: "der", type: "pkcs8" });

/** The headers for one request, signed with the member's private key. */
export function signRequest({ method, path, body = null, key, privateKey: secret, now = Date.now() }) {
  const nonce = b64u(randomBytes(18));
  const time = String(Math.floor(now));
  const sig = sign(null, Buffer.from(canonical({ method, path, time, nonce, body })), secret);
  return { [HEADERS.key]: key, [HEADERS.time]: time, [HEADERS.nonce]: nonce, [HEADERS.sig]: b64u(sig) };
}

/**
 * Check a request's signature and freshness. `seen(key, nonce)` returns
 * true when the nonce was used before (and records it otherwise); it is
 * asked only once the signature holds, so junk cannot fill its table.
 * @returns {{ ok: true, key: string } | { ok: false, status: number, reason: string }}
 */
export function verifyRequest({ method, path, headers, body, now = Date.now(), seen }) {
  const key = headers[HEADERS.key];
  const time = headers[HEADERS.time];
  const nonce = headers[HEADERS.nonce];
  const sig = headers[HEADERS.sig];
  if (!key || !time || !nonce || !sig) return { ok: false, status: 401, reason: "unsigned request" };
  if (!KEY_PATTERN.test(key) || !NONCE_PATTERN.test(nonce) || !/^\d{1,16}$/.test(time)) return { ok: false, status: 401, reason: "malformed signature headers" };
  if (Math.abs(now - Number(time)) > MAX_SKEW_MS) return { ok: false, status: 401, reason: "request too old or from the future; check this computer's clock" };
  let good = false;
  try {
    good = verify(null, Buffer.from(canonical({ method, path, time, nonce, body })), signingKey(key), unb64u(sig));
  } catch {
    good = false;
  }
  if (!good) return { ok: false, status: 401, reason: "bad signature" };
  if (seen(key, nonce)) return { ok: false, status: 401, reason: "replayed request" };
  return { ok: true, key };
}

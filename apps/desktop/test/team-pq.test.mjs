/**
 * The hybrid post-quantum layer (v2): ML-KEM-768 with X25519 for every
 * wrap and direct message, ML-DSA-65 with Ed25519 for every signature.
 * Known answers for the KEM, round trips, every tamper that must fail
 * (either ciphertext, either signature, each input of the salt), no
 * downgrade once v2 is required, invites that carry the post-quantum
 * keys, and bounded parsing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, decapsulate, diffieHellman, hkdfSync, randomBytes } from "node:crypto";
import { b64u, unb64u } from "@sochen/sync/protocol.mjs";
import {
  DOWNGRADE, MAX_INVITE_BLOB, PQ_KEYS_MISSING, SIZES, blobVersion, combineHybrid, decodeInvite, deviceKeys, encodeInvite, hasPq, hybridDecapsulate, hybridEncapsulate, hybridSign, hybridVerify,
  fingerprint, inviteKeys, isBoxKey, isDsaKey, isKemKey, memberId, newDevice, newInvite, newTeamKey, open, openFrom, openInvite, pqFingerprint, randomId, seal, sealInvite, sealTo, unwrap, withPq, wrapFor,
} from "../main/team-crypto.mjs";

const alice = deviceKeys(newDevice());
const bob = deviceKeys(newDevice());
const carol = deviceKeys(newDevice());
const team = randomId();
const v2 = (k) => ({ signPrivate: k.signPrivate, dsaPrivate: k.dsaPrivate, v: 2 });
const forBob = { team, from: alice.key, me: bob.key, box: bob.box, boxPrivate: bob.boxPrivate, kem: bob.kem, kemPrivate: bob.kemPrivate, dsa: alice.dsa };

/** Flip one bit of one dot-separated part of a blob. */
function flipPart(blob, index, at = 3) {
  const p = blob.split(".");
  const bytes = unb64u(p[index]);
  bytes[at] ^= 1;
  p[index] = b64u(bytes);
  return p.join(".");
}

/** Open a team message's envelope with the key, let `change` edit it, and seal it again (what an insider could do). */
function reseal(teamKey, blob, { team: t, from }, change, as = null) {
  const [v, id, nonce, c] = blob.split(".");
  const n = v.slice(1);
  const d = createDecipheriv("aes-256-gcm", unb64u(teamKey.key), unb64u(nonce));
  const body = unb64u(c);
  d.setAAD(Buffer.from(`sochen-team-msg-v${n}|${t}|${id}|${from}`));
  d.setAuthTag(body.subarray(body.length - 16));
  const env = JSON.parse(Buffer.concat([d.update(body.subarray(0, body.length - 16)), d.final()]).toString("utf8"));
  change(env);
  const out = as ?? n;
  const iv = randomBytes(12);
  const e = createCipheriv("aes-256-gcm", unb64u(teamKey.key), iv);
  e.setAAD(Buffer.from(`sochen-team-msg-v${out}|${t}|${id}|${from}`));
  const sealed = Buffer.concat([e.update(Buffer.from(JSON.stringify(env))), e.final(), e.getAuthTag()]);
  return `m${out}.${id}.${b64u(iv)}.${b64u(sealed)}`;
}

test("a device has Ed25519, X25519, ML-KEM-768 and ML-DSA-65 keys; one saved by v0.1.0 gains the last two and stays itself", () => {
  const d = newDevice();
  assert.ok(hasPq(d));
  assert.equal(unb64u(d.kem.public).length, SIZES.kemPublic);
  assert.equal(unb64u(d.dsa.public).length, SIZES.dsaPublic);
  assert.ok(isKemKey(d.kem.public) && isDsaKey(d.dsa.public));
  const old = { sign: d.sign, box: d.box };
  assert.equal(hasPq(old), false);
  const up = withPq(old);
  assert.ok(hasPq(up));
  assert.deepEqual([up.sign, up.box], [d.sign, d.box], "the same Ed25519 and X25519 keys");
  assert.equal(withPq(up), up, "a device that has them is left alone");
  const k = deviceKeys(old);
  assert.deepEqual([k.kem, k.dsa, k.kemPrivate, k.dsaPrivate], [null, null, null, null]);
});

test("known answer: the combiner is HKDF-SHA256(ss1 ‖ ss2, SHA-256(eph ‖ ct ‖ box ‖ kem), info)", () => {
  const fill = (n, b) => Buffer.alloc(n, b);
  const inputs = { eph: fill(32, 0x33), ct: fill(1088, 0x44), box: fill(32, 0x55), kem: fill(1184, 0x66) };
  const key = combineHybrid(fill(32, 0x11), fill(32, 0x22), inputs, "sochen-team-wrap-v2");
  assert.equal(key.toString("hex"), "a02da1134d2bf62fcaa590df2f9a11e9543f869b1ab794c07a597f7a1825925b");
  // The same thing, written out from the formula with node:crypto alone.
  const salt = createHash("sha256").update(Buffer.concat([inputs.eph, inputs.ct, inputs.box, inputs.kem])).digest();
  const spec = Buffer.from(hkdfSync("sha256", Buffer.concat([fill(32, 0x11), fill(32, 0x22)]), salt, "sochen-team-wrap-v2", 32));
  assert.deepEqual(key, spec);
  // Each input counts: either secret, each public value, the label.
  const variants = [
    combineHybrid(fill(32, 0), fill(32, 0x22), inputs, "sochen-team-wrap-v2"),
    combineHybrid(fill(32, 0x11), fill(32, 0), inputs, "sochen-team-wrap-v2"),
    combineHybrid(fill(32, 0x11), fill(32, 0x22), inputs, "sochen-team-direct-v2"),
    ...["eph", "ct", "box", "kem"].map((part) => combineHybrid(fill(32, 0x11), fill(32, 0x22), { ...inputs, [part]: fill(inputs[part].length, 0x77) }, "sochen-team-wrap-v2")),
  ];
  assert.equal(new Set([key, ...variants].map((x) => x.toString("hex"))).size, variants.length + 1);
  // The secrets are zeroed once used.
  const ss1 = fill(32, 0x11);
  const ss2 = fill(32, 0x22);
  combineHybrid(ss1, ss2, inputs, "x");
  assert.ok(ss1.every((b) => b === 0) && ss2.every((b) => b === 0));
});

test("known answer: hybrid decapsulation from fixed seeds (the same under OpenSSL and BoringSSL)", () => {
  const fill = (n, b) => Buffer.alloc(n, b);
  // ML-KEM-768 from a 64-byte seed and X25519 from fixed private keys, in their PKCS#8 forms.
  const kemPrivate = createPrivateKey({ key: Buffer.concat([Buffer.from("3054020100300b060960864801650304040204428040", "hex"), fill(64, 7)]), format: "der", type: "pkcs8" });
  const x = (b) => createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), fill(32, b)]), format: "der", type: "pkcs8" });
  const boxPrivate = x(9);
  const eph = createPublicKey(x(5)).export({ format: "der", type: "spki" }).subarray(12);
  const box = createPublicKey(boxPrivate).export({ format: "der", type: "spki" }).subarray(12);
  const kem = createPublicKey(kemPrivate).export({ format: "der", type: "spki" }).subarray(22);
  assert.equal(createHash("sha256").update(kem).digest("hex"), "c12e9e39db6758fc2ba63a638785b04f8efe3d7df23ba09803b4e39ba2fbc707");
  // Any 1088 bytes decapsulate to a fixed secret (ML-KEM's implicit rejection is deterministic).
  const ct = Buffer.from(Array.from({ length: 1088 }, (_, i) => i % 251));
  const me = { box: b64u(box), boxPrivate, kem: b64u(kem), kemPrivate };
  const wrap = hybridDecapsulate({ eph: b64u(eph), ct: b64u(ct) }, me, "sochen-team-wrap-v2");
  const direct = hybridDecapsulate({ eph: b64u(eph), ct: b64u(ct) }, me, "sochen-team-direct-v2");
  assert.equal(wrap.toString("hex"), "454e5f9a54a0e1abbbe329edc76ea82f412538a65be2c3e7abedd05d932ba180");
  assert.equal(direct.toString("hex"), "78b53b192fa61f2b657fef526cb225050a15767d39b957e515562f040b1d28c3");
  // And by hand: X25519, ML-KEM decapsulation, then the formula.
  const ss1 = diffieHellman({ privateKey: boxPrivate, publicKey: createPublicKey(x(5)) });
  const ss2 = decapsulate(kemPrivate, ct);
  const salt = createHash("sha256").update(Buffer.concat([eph, ct, box, kem])).digest();
  assert.deepEqual(wrap, Buffer.from(hkdfSync("sha256", Buffer.concat([ss1, ss2]), salt, "sochen-team-wrap-v2", 32)));
});

test("the hybrid KEM round-trips; a changed ciphertext, ephemeral key or recipient key gives another key", () => {
  const { eph, ct, key } = hybridEncapsulate({ box: bob.box, kem: bob.kem }, "sochen-team-wrap-v2");
  assert.equal(unb64u(ct).length, SIZES.kemCiphertext);
  assert.equal(unb64u(eph).length, 32);
  const me = { box: bob.box, boxPrivate: bob.boxPrivate, kem: bob.kem, kemPrivate: bob.kemPrivate };
  assert.deepEqual(hybridDecapsulate({ eph, ct }, me, "sochen-team-wrap-v2"), key);
  const ctFlipped = b64u(Buffer.from(unb64u(ct)).map((b, i) => (i === 10 ? b ^ 1 : b)));
  assert.notDeepEqual(hybridDecapsulate({ eph, ct: ctFlipped }, me, "sochen-team-wrap-v2"), key);
  assert.notDeepEqual(hybridDecapsulate({ eph: carol.box, ct }, me, "sochen-team-wrap-v2"), key);
  // Salt inputs: the recipient's public keys as named (a relay claiming other keys) change the key.
  assert.notDeepEqual(hybridDecapsulate({ eph, ct }, { ...me, kem: carol.kem }, "sochen-team-wrap-v2"), key);
  assert.notDeepEqual(hybridDecapsulate({ eph, ct }, { ...me, box: carol.box }, "sochen-team-wrap-v2"), key);
  assert.notDeepEqual(hybridDecapsulate({ eph, ct }, me, "sochen-team-direct-v2"), key);
  assert.throws(() => hybridEncapsulate({ box: bob.box, kem: "short" }, "x"), /malformed ML-KEM key/);
  assert.throws(() => hybridDecapsulate({ eph, ct: ct.slice(0, -4) }, me, "x"), /malformed ML-KEM ciphertext/);
});

test("hybrid signatures: both over the same bytes, both required", () => {
  const bytes = Buffer.from("sochen-test\nsome bytes");
  const sig = hybridSign(bytes, alice);
  assert.equal(unb64u(sig.s).length, SIZES.edSignature);
  assert.equal(unb64u(sig.q).length, SIZES.dsaSignature);
  assert.equal(hybridVerify(bytes, sig, { from: alice.key, dsa: alice.dsa }), true);
  assert.equal(hybridVerify(Buffer.from("other bytes"), sig, { from: alice.key, dsa: alice.dsa }), false);
  const flip = (text) => b64u(Buffer.from(unb64u(text)).map((b, i) => (i === 5 ? b ^ 1 : b)));
  assert.equal(hybridVerify(bytes, { ...sig, s: flip(sig.s) }, { from: alice.key, dsa: alice.dsa }), false, "a broken Ed25519 signature");
  assert.equal(hybridVerify(bytes, { ...sig, q: flip(sig.q) }, { from: alice.key, dsa: alice.dsa }), false, "a broken ML-DSA signature");
  assert.equal(hybridVerify(bytes, { s: sig.s }, { from: alice.key, dsa: alice.dsa }), false, "Ed25519 alone");
  assert.equal(hybridVerify(bytes, { q: sig.q }, { from: alice.key, dsa: alice.dsa }), false, "ML-DSA alone");
  // Someone holding only one of alice's keys (here, bob's ML-DSA with her Ed25519) cannot pass.
  const mixed = { s: sig.s, q: hybridSign(bytes, bob).q };
  assert.equal(hybridVerify(bytes, mixed, { from: alice.key, dsa: alice.dsa }), false);
  assert.throws(() => hybridSign(bytes, { signPrivate: alice.signPrivate }), /no post-quantum keys/);
});

test("a v2 team message: opens with both signatures, fails on any changed byte, either signature, or a v1 copy", () => {
  const key = newTeamKey(0, null, 2);
  const blob = seal(key, { team, from: alice.key, body: { kind: "tasks", tasks: [] }, ...v2(alice) });
  assert.match(blob, /^m2\./);
  assert.deepEqual(blobVersion(blob), { kind: "m", v: 2 });
  const got = open([key], blob, { team, from: alice.key, dsa: alice.dsa, min: 2 });
  assert.deepEqual([got.body, got.v], [{ kind: "tasks", tasks: [] }, 2]);
  assert.throws(() => open([key], flipPart(blob, 3), { team, from: alice.key, dsa: alice.dsa }));
  assert.throws(() => open([key], blob, { team, from: alice.key, dsa: bob.dsa }), /signature/, "another ML-DSA key");
  assert.throws(() => open([key], blob, { team, from: bob.key, dsa: alice.dsa }), "another sender");
  assert.throws(() => open([key], blob, { team, from: alice.key }), new RegExp(PQ_KEYS_MISSING));
  const flip = (text) => b64u(Buffer.from(unb64u(text)).map((b, i) => (i === 9 ? b ^ 1 : b)));
  // A member holds the team key, so these are what one could build; each still fails.
  for (const change of [(e) => (e.s = flip(e.s)), (e) => (e.q = flip(e.q)), (e) => delete e.q, (e) => delete e.s, (e) => (e.t += 1)]) {
    assert.throws(() => open([key], reseal(key, blob, { team, from: alice.key }, change), { team, from: alice.key, dsa: alice.dsa }), /signature/);
  }
  // The same envelope re-labelled v1 (its Ed25519 signature named v2): refused as v1, and its signature does not hold anyway.
  const asV1 = reseal(key, blob, { team, from: alice.key }, () => {}, "1");
  assert.throws(() => open([key], asV1, { team, from: alice.key, dsa: alice.dsa, min: 2 }), new RegExp(DOWNGRADE));
  assert.throws(() => open([key], asV1, { team, from: alice.key }), /signature/);
});

test("once v2 is required, nothing v1 opens: not a v1 message, wrap or direct message, nor v2 under a v1 key", () => {
  const k1 = newTeamKey(0, null, 1);
  const k2 = newTeamKey(1, null, 2);
  const m1 = seal(k2, { team, from: alice.key, body: { x: 1 }, signPrivate: alice.signPrivate });
  assert.throws(() => open([k2], m1, { team, from: alice.key, min: 2 }), new RegExp(DOWNGRADE));
  assert.equal(open([k2], m1, { team, from: alice.key }).body.x, 1, "still read in a v1 team");
  const underV1 = seal(k1, { team, from: alice.key, body: { x: 2 }, ...v2(alice) });
  assert.throws(() => open([k1], underV1, { team, from: alice.key, dsa: alice.dsa, min: 2 }), new RegExp(DOWNGRADE));
  const w1 = wrapFor(bob.box, { kind: "key", key: k2 }, { team, from: alice.key, signPrivate: alice.signPrivate });
  assert.throws(() => unwrap(w1, { team, from: alice.key, box: bob.box, boxPrivate: bob.boxPrivate, min: 2 }), new RegExp(DOWNGRADE));
  const d1 = sealTo({ to: bob.key, toBox: bob.box }, { x: 3 }, { team, from: alice.key, signPrivate: alice.signPrivate });
  assert.throws(() => openFrom(d1, { ...forBob, min: 2 }), new RegExp(DOWNGRADE));
  assert.equal(openFrom(d1, forBob).body.x, 3);
});

test("a v2 key wrap opens only for its member, from its sender; flipping the ML-KEM ciphertext, the ephemeral key or the body fails", () => {
  const next = newTeamKey(1, null, 2);
  const blob = wrapFor({ box: bob.box, kem: bob.kem }, { kind: "key", key: next }, { team, from: alice.key, ...v2(alice) });
  const p = blob.split(".");
  assert.equal(p[0], "w2");
  assert.equal(p.length, 5);
  assert.equal(unb64u(p[2]).length, SIZES.kemCiphertext);
  assert.ok(!blob.includes(next.key));
  const me = { team, from: alice.key, box: bob.box, boxPrivate: bob.boxPrivate, kem: bob.kem, kemPrivate: bob.kemPrivate, dsa: alice.dsa, min: 2 };
  const got = unwrap(blob, me);
  assert.deepEqual([got.payload, got.v], [{ kind: "key", key: next }, 2]);
  for (const part of [1, 2, 4]) assert.throws(() => unwrap(flipPart(blob, part), me), `part ${part}`);
  assert.throws(() => unwrap(blob, { ...me, box: carol.box, boxPrivate: carol.boxPrivate }));
  assert.throws(() => unwrap(blob, { ...me, kem: carol.kem, kemPrivate: carol.kemPrivate }));
  assert.throws(() => unwrap(blob, { ...me, from: carol.key }));
  assert.throws(() => unwrap(blob, { ...me, dsa: carol.dsa }), /signature/);
  assert.throws(() => unwrap(blob, { ...me, team: randomId() }));
  // Only the ML-KEM half right, or only the X25519 half: no key.
  assert.throws(() => unwrap(blob, { ...me, boxPrivate: carol.boxPrivate }));
  assert.throws(() => unwrap(blob, { ...me, kemPrivate: carol.kemPrivate }));
});

test("a v2 direct message opens only for the member named in it; every input of the salt counts", () => {
  const body = { kind: "review-request", id: "r1", patch: "+PQ-DIRECT-LINE" };
  const blob = sealTo({ to: bob.key, toBox: bob.box, toKem: bob.kem }, body, { team, from: alice.key, ...v2(alice) });
  assert.match(blob, /^d2\./);
  assert.ok(!blob.includes("PQ-DIRECT-LINE"));
  assert.deepEqual(openFrom(blob, { ...forBob, min: 2 }).body, body);
  for (const part of [1, 2, 3, 4]) assert.throws(() => openFrom(flipPart(blob, part), forBob), `part ${part}`);
  assert.throws(() => openFrom(blob, { ...forBob, me: carol.key }));
  assert.throws(() => openFrom(blob, { ...forBob, kem: carol.kem }), "another ML-KEM key named as the recipient's");
  assert.throws(() => openFrom(blob, { ...forBob, box: carol.box }), "another X25519 key named as the recipient's");
  assert.throws(() => openFrom(blob, { team, from: alice.key, me: carol.key, box: carol.box, boxPrivate: carol.boxPrivate, kem: carol.kem, kemPrivate: carol.kemPrivate, dsa: alice.dsa }));
  // Sealed for carol's name but bob's keys: the signature names someone else.
  const misnamed = sealTo({ to: carol.key, toBox: bob.box, toKem: bob.kem }, body, { team, from: alice.key, ...v2(alice) });
  assert.throws(() => openFrom(misnamed, forBob));
});

test("a v2 signature names the ML-DSA key it was made with; only an envelope sealed withKey carries that key, and only a caller that asks for it uses it", () => {
  const key = newTeamKey(0, null, 2);
  const body = { kind: "join", name: "Carol", box: carol.box, kem: carol.kem, dsa: carol.dsa };
  const hello = seal(key, { team, from: carol.key, body, ...v2(carol), withKey: true });
  const opened = open([key], hello, { team, from: carol.key, dsa: (k) => k, min: 2 });
  assert.deepEqual([opened.body.name, opened.dsa], ["Carol", carol.dsa], "it says which key verified it");
  // Without withKey there is nothing to take: the caller's own key for the sender is the only one.
  const plain = seal(key, { team, from: carol.key, body, ...v2(carol) });
  assert.throws(() => open([key], plain, { team, from: carol.key, dsa: (k) => k }), new RegExp(PQ_KEYS_MISSING));
  // A body naming carol's key, signed with bob's ML-DSA key (which it carries): verifies, but as bob's key, which the caller sees.
  const fake = seal(key, { team, from: carol.key, body, signPrivate: carol.signPrivate, dsaPrivate: bob.dsaPrivate, v: 2, withKey: true });
  assert.equal(open([key], fake, { team, from: carol.key, dsa: (k) => k }).dsa, bob.dsa);
  assert.throws(() => open([key], fake, { team, from: carol.key, dsa: carol.dsa }), /signature/, "against the key pinned for carol");
  // The signed bytes name the key: the same signatures, checked as if made with another key, fail.
  assert.throws(() => open([key], plain, { team, from: carol.key, dsa: bob.dsa }), /signature/);
});

test("the v2 fingerprint covers all four public keys, in 128 bits; base64url is canonical only", () => {
  const d = newDevice();
  const m = { key: d.sign.public, box: d.box.public, kem: d.kem.public, dsa: d.dsa.public };
  const fp = pqFingerprint(m);
  assert.match(fp, /^([0-9A-F]{4} ){7}[0-9A-F]{4}$/);
  const other = deviceKeys(newDevice());
  for (const [part, value] of [["key", other.key], ["box", other.box], ["kem", other.kem], ["dsa", other.dsa]]) {
    assert.notEqual(pqFingerprint({ ...m, [part]: value }), fp, part);
    assert.notEqual(memberId({ ...m, [part]: value }), memberId(m), part);
  }
  assert.notEqual(fp.replace(/ /g, "").slice(0, 16), fingerprint(m.key).replace(/ /g, ""));
  // A 32-byte key's last base64url character carries two spare bits; set, they decode to the same bytes.
  const last = m.box.at(-1);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const odd = m.box.slice(0, -1) + alphabet[alphabet.indexOf(last) + 1];
  assert.deepEqual(unb64u(odd), unb64u(m.box));
  assert.equal(isBoxKey(odd), false);
  assert.throws(() => hybridEncapsulate({ box: odd, kem: m.kem }, "x"), /malformed X25519 key/);
  assert.equal(isBoxKey(m.box), true);
});

test("a v2 invite carries the inviter's post-quantum keys, fits a v0.1.0 relay, and its code names its version", () => {
  const { invite, secret } = newInvite();
  const code = encodeInvite({ server: "https://relay.example.org", team, invite, secret, v: 2 });
  assert.match(code, /^sochen-team-2\./);
  assert.deepEqual(decodeInvite(code), { server: "https://relay.example.org", team, invite, secret, v: 2 });
  assert.throws(() => decodeInvite(code.replace("sochen-team-2.", "sochen-team-3.")), /newer Sochen Board/);
  assert.throws(() => decodeInvite(`sochen-team-2.${"A".repeat(5000)}`), /damaged/);
  // As big as it gets: the longest names, in four-byte characters.
  const payload = { name: "𝔸".repeat(60), once: { id: "a".repeat(12), key: b64u(randomBytes(32)) }, from: alice.key, fromName: "𝔹".repeat(60), fromBox: alice.box, fromKem: alice.kem, fromDsa: alice.dsa, v: 2 };
  const blob = sealInvite(secret, payload, { team, invite, v: 2 });
  assert.match(blob, /^i2\./);
  assert.ok(blob.length <= MAX_INVITE_BLOB, `${blob.length} bytes`);
  assert.deepEqual(openInvite(secret, blob, { team, invite, v: 2 }), payload);
  assert.throws(() => openInvite(secret, blob, { team, invite, v: 1 }), /not a sealed invite/, "a v1 code cannot open a v2 invite");
  const asV1 = `i1.${blob.slice(3)}`;
  assert.throws(() => openInvite(secret, asV1, { team, invite, v: 1 }), "nor one relabelled: the AAD names the version");
  assert.throws(() => openInvite(newInvite().secret, blob, { team, invite, v: 2 }));
  // The relay's half is the same derivation as before: a v0.1.0 relay checks it the same way.
  assert.equal(inviteKeys(secret).authHash, createHash("sha256").update(unb64u(inviteKeys(secret).auth)).digest("hex"));
});

test("parsing is bounded: oversized blobs, extra parts and wrong-size fields are refused before any work", () => {
  const key = newTeamKey(0, null, 2);
  const blob = seal(key, { team, from: alice.key, body: {}, ...v2(alice) });
  assert.throws(() => open([key], `${blob}${"A".repeat(330 * 1024)}`, { team, from: alice.key, dsa: alice.dsa }), /too large/);
  assert.throws(() => open([key], `${blob}.extra`, { team, from: alice.key, dsa: alice.dsa }), /not a sealed message/);
  const w = wrapFor({ box: bob.box, kem: bob.kem }, { kind: "key", key }, { team, from: alice.key, ...v2(alice) });
  const p = w.split(".");
  const me = { team, from: alice.key, box: bob.box, boxPrivate: bob.boxPrivate, kem: bob.kem, kemPrivate: bob.kemPrivate, dsa: alice.dsa };
  assert.throws(() => unwrap([p[0], p[1], p[2].slice(0, -1), p[3], p[4]].join("."), me), /malformed ML-KEM ciphertext/);
  assert.throws(() => unwrap([p[0], `${p[1]}A`, p[2], p[3], p[4]].join("."), me), /malformed ephemeral key/);
  assert.throws(() => unwrap([p[0], p[1], p[2], `${p[3]}AA`, p[4]].join("."), me), /malformed nonce/);
  assert.throws(() => unwrap(p.slice(0, 4).join("."), me), /not a wrapped key/);
  assert.equal(blobVersion("m3.x.y.z"), null);
  assert.equal(blobVersion(null), null);
});

test("wire sizes: what a v2 wrap and an empty v2 direct message cost", () => {
  const w = wrapFor({ box: bob.box, kem: bob.kem }, { kind: "key", key: newTeamKey(0, null, 2) }, { team, from: alice.key, ...v2(alice) });
  const d = sealTo({ to: bob.key, toBox: bob.box, toKem: bob.kem }, {}, { team, from: alice.key, ...v2(alice) });
  // Each carries an X25519 key (43), an ML-KEM ciphertext (1451) and both signatures (86 + 4412) inside, in base64url.
  for (const blob of [w, d]) assert.ok(blob.length > 43 + 1451 + Math.ceil(((86 + 4412) * 4) / 3) && blob.length < 9_000, `${blob.length}`);
});

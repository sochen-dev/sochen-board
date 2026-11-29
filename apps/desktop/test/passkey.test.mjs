/**
 * Passkey confirmation, checked in the main process with node:crypto: a
 * test key pair stands in for Windows Hello or a security key.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { openStore } from "@sochen/store";
import { Passkeys, b64url, decodeCbor, encodeCbor, parseAuthData } from "../main/passkey.mjs";

const ORIGIN = "http://localhost:43123";
const sha256 = (d) => createHash("sha256").update(d).digest();

function authenticator({ alg = -7, rpId = "localhost", flags = 0x05, name = "credential-0001" } = {}) {
  const pair = alg === -8 ? generateKeyPairSync("ed25519") : alg === -257 ? generateKeyPairSync("rsa", { modulusLength: 2048 }) : generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = pair.publicKey.export({ format: "jwk" });
  const raw = (s) => Buffer.from(s, "base64url");
  const cose =
    alg === -7
      ? new Map([[1, 2], [3, -7], [-1, 1], [-2, raw(jwk.x)], [-3, raw(jwk.y)]])
      : alg === -8
        ? new Map([[1, 1], [3, -8], [-1, 6], [-2, raw(jwk.x)]])
        : new Map([[1, 3], [3, -257], [-1, raw(jwk.n)], [-2, raw(jwk.e)]]);
  const id = Buffer.from(name);
  let counter = 0;
  const authData = (attested, f = flags) => {
    const head = Buffer.alloc(37);
    sha256(rpId).copy(head, 0);
    head[32] = f | (attested ? 0x40 : 0);
    head.writeUInt32BE(counter, 33);
    if (!attested) return head;
    const len = Buffer.alloc(2);
    len.writeUInt16BE(id.length);
    return Buffer.concat([head, Buffer.alloc(16), len, id, encodeCbor(cose)]);
  };
  const clientData = (type, challenge, origin = ORIGIN) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  return {
    id: b64url(id),
    create(challenge, opts = {}) {
      const cdj = clientData("webauthn.create", challenge, opts.origin);
      const attestationObject = encodeCbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", authData(true, opts.flags)]]));
      return { kind: "register", challenge, clientDataJSON: b64url(cdj), attestationObject: b64url(attestationObject) };
    },
    get(challenge, opts = {}) {
      counter = opts.counter ?? counter + 1;
      const cdj = clientData("webauthn.get", challenge, opts.origin);
      const ad = authData(false, opts.flags);
      const data = Buffer.concat([ad, sha256(cdj)]);
      const signature = alg === -8 ? sign(null, data, pair.privateKey) : sign("sha256", data, pair.privateKey);
      return { kind: "assert", challenge, credentialId: b64url(id), clientDataJSON: b64url(cdj), authenticatorData: b64url(ad), signature: b64url(opts.tamper ? Buffer.concat([signature.subarray(0, -1), Buffer.from([signature.at(-1) ^ 1])]) : signature) };
    },
  };
}

function setup({ answer = true } = {}) {
  const store = openStore(":memory:");
  const asked = [];
  // Stands in for the main process's native question; the page cannot answer it.
  const askAdd = async () => {
    asked.push(true);
    return typeof answer === "function" ? answer() : answer;
  };
  const keys = new Passkeys({ store, originOk: (o) => o === ORIGIN, user: "ada", askAdd });
  return { store, keys, asked };
}

test("CBOR round-trips the shapes WebAuthn uses", () => {
  const value = new Map([["fmt", "none"], [1, 2], [-2, Buffer.from([1, 2, 3])], ["list", [true, false, null, 300, 70000]]]);
  const { value: back } = decodeCbor(encodeCbor(value));
  assert.deepEqual([...back.entries()], [...value.entries()]);
  assert.throws(() => decodeCbor(Buffer.from([0x5f])), /indefinite/);
  assert.throws(() => decodeCbor(Buffer.from([0x45, 1])), /truncated/);
});

test("the first confirmation registers the key, keeping only its public key", () => {
  const { store, keys } = setup();
  const device = authenticator();
  const start = keys.begin("merge:t1");
  assert.equal(start.mode, "register");
  assert.equal(start.typedAllowed, true);
  assert.equal(start.user, "ada");
  keys.confirm(device.create(start.challenge), "merge:t1");
  const [saved] = store.passkeys();
  assert.equal(saved.credentialId, device.id);
  assert.equal(saved.alg, -7);
  assert.match(saved.publicKey, /^[\w-]+$/);
  assert.equal(saved.user, "ada");
  const next = keys.begin("merge:t2");
  assert.equal(next.mode, "assert");
  assert.deepEqual(next.credentials, [device.id]);
  assert.equal(next.typedAllowed, false);
});

for (const alg of [-7, -8, -257]) {
  test(`an assertion signed with the registered key (alg ${alg}) confirms the action it was asked for`, () => {
    const { store, keys } = setup();
    const device = authenticator({ alg });
    keys.confirm(device.create(keys.begin("merge:t1").challenge), "merge:t1");
    const { challenge } = keys.begin("merge:t1");
    assert.deepEqual(keys.confirm(device.get(challenge), "merge:t1"), { credentialId: device.id });
    assert.equal(store.passkeys()[0].signCount, 1);
  });
}

test("a confirmation is refused when anything about it is off", () => {
  const { keys } = setup();
  const device = authenticator();
  keys.confirm(device.create(keys.begin("merge:t1").challenge), "merge:t1");
  const attempt = (purpose, makeProof) => {
    const { challenge } = keys.begin(purpose);
    return () => keys.confirm(makeProof(challenge), "merge:t1");
  };
  assert.throws(attempt("merge:t1", (c) => device.get(c, { tamper: true })), /signature does not verify/);
  assert.throws(attempt("merge:other", (c) => device.get(c)), /for something else/);
  assert.throws(attempt("merge:t1", (c) => device.get(c, { origin: "https://elsewhere.example" })), /this app's own page/);
  assert.throws(attempt("merge:t1", (c) => device.get(c, { flags: 0x01 })), /did not verify you/);
  assert.throws(attempt("merge:t1", (c) => device.get(c, { flags: 0x04 })), /see you present/);
  // Once the stored counter has moved, an older count is a copied key.
  keys.confirm(device.get(keys.begin("merge:t1").challenge, { counter: 10 }), "merge:t1");
  assert.throws(attempt("merge:t1", (c) => device.get(c, { counter: 10 })), /counter went backwards/);
  assert.throws(() => keys.confirm(device.get("made-up"), "merge:t1"), /not one this app asked for/);
  // A good answer counts once.
  const { challenge } = keys.begin("merge:t1");
  const proof = device.get(challenge, { counter: 50 });
  keys.confirm(proof, "merge:t1");
  assert.throws(() => keys.confirm(proof, "merge:t1"), /already used/);
  assert.throws(() => keys.confirm(null, "merge:t1"), /needs your confirmation/);
});

test("a key that answers for another site is refused", () => {
  const { keys } = setup();
  const device = authenticator({ rpId: "example.com" });
  assert.throws(() => keys.confirm(device.create(keys.begin("merge:t1").challenge), "merge:t1"), /another site/);
});

test("an expired challenge is refused", () => {
  const store = openStore(":memory:");
  let now = 1_000_000;
  const keys = new Passkeys({ store, originOk: () => true, now: () => now });
  const device = authenticator();
  const { challenge } = keys.begin("merge:t1");
  now += 10 * 60_000;
  assert.throws(() => keys.confirm(device.create(challenge), "merge:t1"), /took too long/);
});

test("typing the name confirms only while no key is registered", () => {
  const { keys } = setup();
  let { challenge } = keys.begin("merge:t1");
  assert.throws(() => keys.confirm({ kind: "typed", challenge, text: "nope" }, "merge:t1", { expected: "Fix add" }), /type "Fix add"/);
  ({ challenge } = keys.begin("merge:t1"));
  assert.deepEqual(keys.confirm({ kind: "typed", challenge, text: " fix ADD " }, "merge:t1", { expected: "Fix add" }), { typed: true });
  const device = authenticator();
  keys.confirm(device.create(keys.begin("merge:t1").challenge), "merge:t1");
  ({ challenge } = keys.begin("merge:t1"));
  assert.throws(() => keys.confirm({ kind: "typed", challenge, text: "Fix add" }, "merge:t1", { expected: "Fix add" }), /a passkey is registered/);
});

test("authenticator data reads its flags and counter", () => {
  const buf = Buffer.alloc(37);
  buf[32] = 0x45;
  buf.writeUInt32BE(9, 33);
  assert.throws(() => parseAuthData(buf), /too short for a credential/);
  buf[32] = 0x05;
  const parsed = parseAuthData(buf);
  assert.equal(parsed.up && parsed.uv, true);
  assert.equal(parsed.signCount, 9);
  assert.throws(() => parseAuthData(Buffer.alloc(10)), /too short/);
});

test("a registration never confirms anything once a key is registered", () => {
  // A page that builds its own key pair can always make a valid-looking
  // registration; with a key already here it must prove it holds that key.
  const { store, keys } = setup();
  const device = authenticator();
  keys.confirm(device.create(keys.begin("merge:t1").challenge), "merge:t1");
  const forged = authenticator({ name: "page-made-0002" });
  const start = keys.begin("merge:t2");
  assert.equal(start.mode, "assert");
  assert.throws(() => keys.confirm(forged.create(start.challenge), "merge:t2"), /confirm with it/);
  assert.equal(store.passkeys().length, 1);
  // Only an assertion is a proof while keys exist; typed and register are not.
  for (const kind of ["typed", "register", "other"]) {
    const { challenge } = keys.begin("merge:t2");
    assert.throws(() => keys.confirm({ kind, challenge, text: "x" }, "merge:t2", { expected: "x" }));
  }
  assert.equal(store.passkeys().length, 1);
});

test("with no key yet, an assertion is not a proof", () => {
  const { keys } = setup();
  const device = authenticator();
  const { challenge } = keys.begin("merge:t1");
  assert.throws(() => keys.confirm(device.get(challenge), "merge:t1"), /needs your confirmation|not registered/);
});

test("adding a passkey takes an assertion from a key already registered", async () => {
  const { store, keys } = setup();
  const device = authenticator();
  keys.confirm(device.create(keys.begin("merge:t1").challenge), "merge:t1");
  const second = authenticator({ name: "credential-0002" });

  // The first step asks the registered key.
  const ask = keys.beginAdd();
  assert.equal(ask.mode, "assert");
  assert.deepEqual(ask.credentials, [device.id]);
  // A registration in place of that assertion adds nothing.
  await assert.rejects(keys.add(second.create(ask.challenge)), /registered key first/);
  assert.equal(store.passkeys().length, 1);

  // An assertion opens one registration, for adding a key only.
  const again = keys.beginAdd();
  const { next } = await keys.add(device.get(again.challenge));
  assert.equal(next.mode, "register");
  assert.deepEqual(next.credentials, [device.id]);
  assert.throws(() => keys.confirm(second.create(next.challenge), "merge:t1"), /confirm with it|something else/);

  const third = keys.beginAdd();
  const opened = (await keys.add(device.get(third.challenge))).next;
  assert.deepEqual(await keys.add(second.create(opened.challenge)), { added: second.id });
  assert.deepEqual(store.passkeys().map((k) => k.credentialId).sort(), [device.id, second.id].sort());
  // Each step counts once.
  await assert.rejects(keys.add(second.create(opened.challenge)), /already used/);
  // The new key confirms risky actions like the first one.
  assert.deepEqual(keys.confirm(second.get(keys.begin("merge:t3").challenge), "merge:t3"), { credentialId: second.id });
});

test("adding a passkey waits for the app's own question, and Cancel adds nothing", async () => {
  // A touch the person meant for a merge must not quietly become a new key:
  // the main process asks before the registration step exists at all.
  let answer = false;
  const { store, keys, asked } = setup({ answer: () => answer });
  const device = authenticator();
  keys.confirm(device.create(keys.begin("merge:t1").challenge), "merge:t1");
  assert.equal(asked.length, 0);
  const page = authenticator({ name: "page-made-0002" });

  const ask = keys.beginAdd();
  const result = await keys.add(device.get(ask.challenge));
  assert.deepEqual(result, { cancelled: true });
  assert.equal(asked.length, 1);
  // No registration challenge was handed out, and the assertion is spent.
  await assert.rejects(keys.add(device.get(ask.challenge)), /already used/);
  assert.equal(store.passkeys().length, 1);

  answer = true;
  const yes = await keys.add(device.get(keys.beginAdd().challenge));
  assert.equal(yes.next.mode, "register");
  assert.equal(asked.length, 2);
  assert.deepEqual(await keys.add(page.create(yes.next.challenge)), { added: page.id });

  // Without an injected question, no key is ever added past the first.
  const store2 = openStore(":memory:");
  const bare = new Passkeys({ store: store2, originOk: (o) => o === ORIGIN, user: "ada" });
  const other = authenticator({ name: "credential-0003" });
  bare.confirm(other.create(bare.begin("merge:t1").challenge), "merge:t1");
  assert.deepEqual(await bare.add(other.get(bare.beginAdd().challenge)), { cancelled: true });
});

test("a credential that is already registered is not enrolled twice", async () => {
  const { store, keys } = setup();
  const device = authenticator();
  keys.confirm(device.create(keys.begin("merge:t1").challenge), "merge:t1");
  // Same credential id, new key pair: it would sit beside the real one.
  const twin = authenticator({ name: "credential-0001" });
  const { next } = await keys.add(device.get(keys.beginAdd().challenge));
  await assert.rejects(keys.add(twin.create(next.challenge)), /already registered/);
  assert.equal(store.passkeys().length, 1);
});

test("with no key yet, adding one is a plain registration", async () => {
  const { store, keys } = setup();
  const device = authenticator();
  const ask = keys.beginAdd();
  assert.equal(ask.mode, "register");
  assert.equal(ask.typedAllowed, false);
  await assert.rejects(keys.add({ kind: "typed", challenge: ask.challenge, text: "x" }), /needs a passkey/);
  const fresh = keys.beginAdd();
  assert.deepEqual(await keys.add(device.create(fresh.challenge)), { added: device.id });
  assert.equal(store.passkeys().length, 1);
});

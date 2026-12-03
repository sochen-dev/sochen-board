/**
 * The relay against real HTTP requests on 127.0.0.1: signatures, replays,
 * old timestamps, membership, one-time invites, the mailbox and its
 * cursors, long polls, limits, and deleting a member's data.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { HEADERS, b64u, randomId, rawPublic, signRequest } from "../src/protocol.mjs";
import { clientAddress, startSync } from "../src/server.mjs";

function newMember() {
  const sign = generateKeyPairSync("ed25519");
  const box = generateKeyPairSync("x25519");
  return { key: rawPublic(sign.publicKey), privateKey: sign.privateKey, box: rawPublic(box.publicKey) };
}

function relay(options = {}) {
  return startSync({ port: 0, ...options });
}

/** One signed request. `sendBody` lets a test send something other than what it signed. */
async function call(base, who, method, path, body = null, { now = Date.now(), sendBody, headers: forced } = {}) {
  const text = body === null ? null : JSON.stringify(body);
  const headers = forced ?? signRequest({ method, path, body: text === null ? null : Buffer.from(text), key: who.key, privateKey: who.privateKey, now });
  const res = await fetch(base + path, {
    method,
    headers: { ...headers, ...(text !== null ? { "content-type": "application/json" } : {}) },
    body: sendBody !== undefined ? sendBody : text ?? undefined,
  });
  return { status: res.status, body: await res.json(), headers };
}

async function teamWithTwo(base) {
  const alice = newMember();
  const bob = newMember();
  const team = randomId();
  assert.equal((await call(base, alice, "POST", "/v1/teams", { team, box: alice.box })).status, 201);
  const secret = randomBytes(32);
  const invite = randomId();
  const auth = createHash("sha256").update(secret).digest("hex");
  assert.equal((await call(base, alice, "POST", `/v1/teams/${team}/invites`, { id: invite, auth, blob: "sealed-invite" })).status, 201);
  const joined = await call(base, bob, "POST", `/v1/teams/${team}/join`, { invite, auth: b64u(secret), box: bob.box });
  assert.equal(joined.status, 201);
  return { alice, bob, team, joined };
}

test("health answers unsigned; everything else needs a signature", async () => {
  const r = await relay();
  const health = await fetch(`${r.url}/v1/health`);
  assert.deepEqual(await health.json(), { ok: true, service: "sochen-sync", version: 1 });
  const res = await fetch(`${r.url}/v1/teams`, { method: "POST", body: "{}" });
  assert.equal(res.status, 401);
  await r.close();
});

test("a bad signature, a changed body, an old time and a replay are all refused", async () => {
  const r = await relay();
  const alice = newMember();
  const mallory = newMember();
  const team = randomId();
  const body = { team, box: alice.box };

  // Signed by someone else, claiming to be alice.
  const forged = signRequest({ method: "POST", path: "/v1/teams", body: Buffer.from(JSON.stringify(body)), key: mallory.key, privateKey: mallory.privateKey });
  forged[HEADERS.key] = alice.key;
  assert.deepEqual((await call(r.url, alice, "POST", "/v1/teams", body, { headers: forged })).body, { error: "bad signature" });

  // Signed for one body, sent with another.
  const changed = await call(r.url, alice, "POST", "/v1/teams", body, { sendBody: JSON.stringify({ team: randomId(), box: alice.box }) });
  assert.equal(changed.status, 401);
  assert.equal(changed.body.error, "bad signature");

  // Ten minutes old.
  const old = await call(r.url, alice, "POST", "/v1/teams", body, { now: Date.now() - 10 * 60_000 });
  assert.equal(old.status, 401);
  assert.match(old.body.error, /too old/);

  // The same request twice.
  const first = await call(r.url, alice, "POST", "/v1/teams", body);
  assert.equal(first.status, 201);
  const again = await call(r.url, alice, "POST", "/v1/teams", body, { headers: first.headers });
  assert.equal(again.status, 401);
  assert.equal(again.body.error, "replayed request");
  await r.close();
});

test("only members read a team; an invite works once and only with its secret", async () => {
  const r = await relay();
  const { alice, bob, team, joined } = await teamWithTwo(r.url);
  assert.equal(joined.body.blob, "sealed-invite");
  assert.deepEqual(joined.body.members.map((m) => m.key).sort(), [alice.key, bob.key].sort());
  assert.equal(joined.body.members.find((m) => m.key === alice.key).owner, true);

  const eve = newMember();
  assert.equal((await call(r.url, eve, "GET", `/v1/teams/${team}/members`)).status, 403);
  assert.equal((await call(r.url, eve, "GET", `/v1/teams/${team}/messages?after=0`)).status, 403);

  // A second invite: the wrong secret, then the right one twice.
  const secret = randomBytes(32);
  const invite = randomId();
  await call(r.url, alice, "POST", `/v1/teams/${team}/invites`, { id: invite, auth: createHash("sha256").update(secret).digest("hex"), blob: "x" });
  const wrong = await call(r.url, eve, "POST", `/v1/teams/${team}/join`, { invite, auth: b64u(randomBytes(32)), box: eve.box });
  assert.equal(wrong.status, 403);
  assert.equal((await call(r.url, eve, "POST", `/v1/teams/${team}/join`, { invite, auth: b64u(secret), box: eve.box })).status, 201);
  const carol = newMember();
  const twice = await call(r.url, carol, "POST", `/v1/teams/${team}/join`, { invite, auth: b64u(secret), box: carol.box });
  assert.equal(twice.status, 403);
  assert.equal(twice.body.error, wrong.body.error, "a used invite and a wrong secret look the same");
  assert.deepEqual((await call(r.url, alice, "GET", `/v1/teams/${team}/invites`)).body.invites, [], "a used invite is gone");
  assert.equal((await call(r.url, carol, "GET", `/v1/teams/${team}/invites`)).status, 403);
  await r.close();
});

test("an invite past its time is refused", async () => {
  let clock = Date.now();
  const r = await relay({ now: () => clock });
  const alice = newMember();
  const team = randomId();
  await call(r.url, alice, "POST", "/v1/teams", { team, box: alice.box }, { now: clock });
  const secret = randomBytes(32);
  const invite = randomId();
  await call(r.url, alice, "POST", `/v1/teams/${team}/invites`, { id: invite, auth: createHash("sha256").update(secret).digest("hex"), blob: "x", ttlMs: 60_000 }, { now: clock });
  clock += 2 * 60_000;
  const bob = newMember();
  const late = await call(r.url, bob, "POST", `/v1/teams/${team}/join`, { invite, auth: b64u(secret), box: bob.box }, { now: clock });
  assert.equal(late.status, 403);
  await r.close();
});

test("the mailbox: broadcasts reach everyone, a direct message only its recipient, in order", async () => {
  const r = await relay();
  const { alice, bob, team } = await teamWithTwo(r.url);
  const one = await call(r.url, alice, "POST", `/v1/teams/${team}/messages`, { blob: "c1" });
  const two = await call(r.url, alice, "POST", `/v1/teams/${team}/messages`, { to: bob.key, blob: "c2-for-bob" });
  const three = await call(r.url, bob, "POST", `/v1/teams/${team}/messages`, { to: bob.key, blob: "c3-bob-to-self" });
  assert.ok(one.body.seq < two.body.seq && two.body.seq < three.body.seq);

  const forBob = await call(r.url, bob, "GET", `/v1/teams/${team}/messages?after=0`);
  assert.deepEqual(forBob.body.messages.map((m) => m.blob), ["c1", "c2-for-bob", "c3-bob-to-self"]);
  assert.equal(forBob.body.messages[0].from, alice.key);
  const forAlice = await call(r.url, alice, "GET", `/v1/teams/${team}/messages?after=0`);
  assert.deepEqual(forAlice.body.messages.map((m) => m.blob), ["c1"]);
  const later = await call(r.url, bob, "GET", `/v1/teams/${team}/messages?after=${two.body.seq}`);
  assert.deepEqual(later.body.messages.map((m) => m.blob), ["c3-bob-to-self"]);

  // A recipient who is not in the team is refused.
  assert.equal((await call(r.url, alice, "POST", `/v1/teams/${team}/messages`, { to: newMember().key, blob: "x" })).status, 404);
  await r.close();
});

test("a long poll returns as soon as a message arrives", async () => {
  const r = await relay();
  const { alice, bob, team } = await teamWithTwo(r.url);
  const started = Date.now();
  const waiting = call(r.url, bob, "GET", `/v1/teams/${team}/messages?after=0&wait=20`);
  await new Promise((done) => setTimeout(done, 150));
  await call(r.url, alice, "POST", `/v1/teams/${team}/messages`, { blob: "wake" });
  const got = await waiting;
  assert.deepEqual(got.body.messages.map((m) => m.blob), ["wake"]);
  assert.ok(Date.now() - started < 5_000);
  await r.close();
});

test("read messages are dropped once every member is past them", async () => {
  const r = await relay();
  const { alice, bob, team } = await teamWithTwo(r.url);
  const { body } = await call(r.url, alice, "POST", `/v1/teams/${team}/messages`, { blob: "read-by-all" });
  await call(r.url, alice, "GET", `/v1/teams/${team}/messages?after=${body.seq}`);
  r.sync.prune();
  assert.equal(r.sync.db.prepare("SELECT count(*) AS n FROM messages").get().n, 1, "bob has not read it yet");
  await call(r.url, bob, "GET", `/v1/teams/${team}/messages?after=${body.seq}`);
  r.sync.prune();
  assert.equal(r.sync.db.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
  await r.close();
});

test("size and rate limits", async () => {
  const r = await relay({ limits: { maxBlob: 1000, maxBody: 4000, teamBytes: 2500, keyRate: { burst: 12, perSecond: 0.01 } } });
  const { alice, team } = await teamWithTwo(r.url);
  assert.equal((await call(r.url, alice, "POST", `/v1/teams/${team}/messages`, { blob: "x".repeat(1001) })).status, 413);
  assert.equal((await call(r.url, alice, "POST", `/v1/teams/${team}/messages`, { blob: "y".repeat(5000) })).status, 413);
  assert.equal((await call(r.url, alice, "POST", `/v1/teams/${team}/messages`, { blob: "z".repeat(1000) })).status, 201);
  assert.equal((await call(r.url, alice, "POST", `/v1/teams/${team}/messages`, { blob: "z".repeat(1000) })).status, 201);
  const full = await call(r.url, alice, "POST", `/v1/teams/${team}/messages`, { blob: "z".repeat(1000) });
  assert.equal(full.status, 413);
  assert.match(full.body.error, /mailbox is full/);
  let limited = null;
  for (let i = 0; i < 20 && !limited; i++) {
    const res = await call(r.url, alice, "GET", `/v1/teams/${team}/members`);
    if (res.status === 429) limited = res;
  }
  assert.ok(limited, "a key that keeps asking is slowed down");
  await r.close();
});

test("the default limits fit post-quantum traffic: a hybrid invite, key wraps and a full-size handoff", async () => {
  const r = await relay();
  const { alice, bob, team } = await teamWithTwo(r.url);
  const invite = (size) => call(r.url, alice, "POST", `/v1/teams/${team}/invites`, { id: randomId(), auth: createHash("sha256").update(randomBytes(32)).digest("hex"), blob: "i".repeat(size) });
  // A v2 invite is about 6 KiB sealed; 16 KiB is the most a relay takes.
  assert.equal((await invite(7 * 1024)).status, 201);
  assert.equal((await invite(16 * 1024)).status, 201);
  assert.equal((await invite(16 * 1024 + 1)).status, 413);
  // A v2 wrap (ML-KEM ciphertext and both signatures) is about 7.6 KiB, a v2 hello about 12 KiB;
  // a handoff is at most 290 KiB sealed.
  for (const size of [8 * 1024, 12 * 1024, 290 * 1024, 300 * 1024]) {
    assert.equal((await call(r.url, alice, "POST", `/v1/teams/${team}/messages`, { to: bob.key, blob: "w".repeat(size) })).status, 201, `${size}`);
  }
  assert.equal((await call(r.url, alice, "POST", `/v1/teams/${team}/messages`, { to: bob.key, blob: "w".repeat(300 * 1024 + 1) })).status, 413);
  await r.close();
});

test("removing a member deletes what they sent and what was for them; only the owner removes others", async () => {
  const r = await relay();
  const { alice, bob, team } = await teamWithTwo(r.url);
  await call(r.url, bob, "POST", `/v1/teams/${team}/messages`, { blob: "from-bob" });
  await call(r.url, alice, "POST", `/v1/teams/${team}/messages`, { to: bob.key, blob: "to-bob" });
  await call(r.url, alice, "POST", `/v1/teams/${team}/messages`, { blob: "from-alice" });
  assert.equal((await call(r.url, bob, "DELETE", `/v1/teams/${team}/members/${alice.key}`)).status, 403);

  const waiting = call(r.url, bob, "GET", `/v1/teams/${team}/messages?after=999&wait=20`);
  await new Promise((done) => setTimeout(done, 100));
  const removed = await call(r.url, alice, "DELETE", `/v1/teams/${team}/members/${bob.key}`);
  assert.equal(removed.status, 200);
  assert.equal((await waiting).status, 403, "a removed member's open poll ends");
  const left = r.sync.db.prepare("SELECT blob FROM messages").all().map((m) => m.blob);
  assert.deepEqual(left, ["from-alice"]);
  assert.equal(r.sync.db.prepare("SELECT count(*) AS n FROM members WHERE key = ?").get(bob.key).n, 0);
  assert.equal((await call(r.url, bob, "GET", `/v1/teams/${team}/messages?after=0`)).status, 403);

  // The last one out takes the team with them.
  const gone = await call(r.url, alice, "DELETE", `/v1/teams/${team}/members/${alice.key}`);
  assert.equal(gone.body.teamDeleted, true);
  for (const table of ["teams", "members", "invites", "messages"]) {
    assert.equal(r.sync.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, table);
  }
  await r.close();
});

test("when the owner leaves, the longest-standing member becomes owner", async () => {
  const r = await relay();
  const { alice, bob, team } = await teamWithTwo(r.url);
  await call(r.url, alice, "DELETE", `/v1/teams/${team}/members/${alice.key}`);
  const { body } = await call(r.url, bob, "GET", `/v1/teams/${team}/members`);
  assert.deepEqual(body.members.map((m) => [m.key, m.owner]), [[bob.key, true]]);
  await r.close();
});

test("only whoever made an invite, or the owner, revokes it", async () => {
  const r = await relay();
  const { alice, bob, team } = await teamWithTwo(r.url);
  const carol = newMember();
  const make = async (who) => {
    const id = randomId();
    const secret = randomBytes(32);
    assert.equal((await call(r.url, who, "POST", `/v1/teams/${team}/invites`, { id, auth: createHash("sha256").update(secret).digest("hex"), blob: "sealed" })).status, 201);
    return { id, secret };
  };
  const alices = await make(alice);
  const bobs = await make(bob);
  const another = await make(bob);
  // Bob is a member but not the owner: alice's invite is not his to revoke.
  assert.equal((await call(r.url, bob, "DELETE", `/v1/teams/${team}/invites/${alices.id}`)).status, 403);
  const open = (await call(r.url, alice, "GET", `/v1/teams/${team}/invites`)).body.invites.map((i) => i.id);
  assert.ok(open.includes(alices.id), "alice's invite still works");
  // His own, yes; the owner's, any.
  assert.equal((await call(r.url, bob, "DELETE", `/v1/teams/${team}/invites/${bobs.id}`)).status, 200);
  assert.equal((await call(r.url, alice, "DELETE", `/v1/teams/${team}/invites/${another.id}`)).status, 200);
  const joined = await call(r.url, carol, "POST", `/v1/teams/${team}/join`, { invite: alices.id, auth: b64u(alices.secret), box: carol.box });
  assert.equal(joined.status, 201);
  await r.close();
});

test("rate limits key on the socket, or behind a trusted proxy on the hop it appended", async () => {
  const req = (xff, remoteAddress = "10.0.0.9") => ({ headers: xff === null ? {} : { "x-forwarded-for": xff }, socket: { remoteAddress } });
  assert.equal(clientAddress(req("1.2.3.4"), false), "10.0.0.9", "without a trusted proxy the header is ignored");
  assert.equal(clientAddress(req("6.6.6.6, 203.0.113.7"), true), "203.0.113.7", "the proxy's own entry, not what the client put first");
  assert.equal(clientAddress(req(" , "), true), "10.0.0.9");
  assert.equal(clientAddress(req(null), true), "10.0.0.9");

  // One client making up a new first hop for every request is still one client.
  const r = await relay({ trustProxy: true, limits: { ipRate: { burst: 5, perSecond: 0.01 } } });
  let limited = false;
  for (let i = 0; i < 12 && !limited; i++) {
    const res = await fetch(`${r.url}/v1/teams/x/members`, { headers: { "x-forwarded-for": `198.51.100.${i}, 203.0.113.7` } });
    if (res.status === 429) limited = true;
  }
  assert.ok(limited, "a spoofed first hop got a fresh bucket each time");
  await r.close();
});

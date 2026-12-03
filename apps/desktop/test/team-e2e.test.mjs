/**
 * Two (then three) simulated desktops against a real relay on 127.0.0.1:
 * create, invite, join, share tasks, ask for a review and get it back,
 * remove someone and rotate the key. Along the way, the relay's own
 * database is searched for anything readable, and a member the relay
 * makes up is never trusted.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { startSync } from "@sochen/sync";
import { b64u } from "@sochen/sync/protocol.mjs";
import { MISSED_KEY, Team } from "../main/team.mjs";
import { relayClient } from "../main/team-client.mjs";
import { currentKey, decodeInvite, newTeamKey, open, openFrom, openInvite, seal, wrapFor } from "../main/team-crypto.mjs";
import { shareTask } from "../main/team-share.mjs";
import { buildHandoff } from "../main/handoff.mjs";
import { SECRET, secretSession } from "./team-fixtures.mjs";

function memoryVault() {
  let saved = null;
  return {
    available: () => ({ ok: true, weak: false, reason: null }),
    load: async () => (saved ? JSON.parse(saved) : null),
    save: async (v) => {
      saved = JSON.stringify(v);
    },
  };
}

// What a test needs to seal something by hand the way v0.1.1 does in a post-quantum team.
const signer = (t) => ({ signPrivate: t.keys.signPrivate, dsaPrivate: t.keys.dsaPrivate, v: 2 });
const both = (t) => ({ box: t.keys.box, kem: t.keys.kem });

const member = (over = {}) =>new Team({ vault: memoryVault(), log: (l) => process.env.TEAM_DEBUG && console.log(l), pollWait: 1, membersMs: 150, publishDelayMs: 10, heartbeatMs: 60_000, rotateDelayMs: 300, ...over });

async function until(what, check, ms = 8_000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

const trusted = (team, key) => team.view().team?.members.some((m) => m.key === key && m.trusted);

/** Every byte the relay keeps, as text, to search for anything that should not be there. */
async function relayBytes(dir, relay) {
  relay.sync.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  let all = "";
  for (const f of await readdir(dir)) all += (await readFile(join(dir, f))).toString("latin1");
  return all;
}

test("two desktops share tasks and a review through the relay, which only ever holds ciphertext", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const alice = member();
  const bob = member();
  try {
    await alice.create({ server: relay.url, teamName: "Acme payments", name: "Alice Example" });
    const { code } = await alice.invite();
    assert.match(code, /^sochen-team-2\./);
    await bob.join({ code, name: "Bob Example" });
    await until("both to trust each other", () => trusted(alice, bob.me) && trusted(bob, alice.me));
    await until("the used code to drop off alice's open invites", () => alice.view().team.invites.length === 0);
    assert.equal(bob.view().team.name, "Acme payments");
    assert.equal(alice.view().team.members.find((m) => m.key === bob.me).name, "Bob Example");

    // Alice shares one task from a shared repo; Bob sees it, with only the shared fields.
    alice.publish([shareTask(secretSession({ named: true }), { owner: "Alice Example", tag: "TAG-API" })]);
    const seen = await until("bob to see alice's task", () => bob.view().teammates.find((t) => t.key === alice.me)?.tasks[0]);
    assert.equal(seen.title, "Retry with backoff");
    assert.deepEqual(seen.paths, ["src/retry.mjs", "test/retry.test.mjs"]);
    assert.ok(!JSON.stringify(bob.view()).includes(SECRET), "nothing private reached bob");

    // A review request: the diff is the one item shared, and only with bob.
    const asked = new Promise((done) => bob.once("request", done));
    const out = await alice.requestReview({ to: bob.me, task: seen, patch: "diff --git a/src/retry.mjs b/src/retry.mjs\n+REVIEW-PATCH-LINE\n", note: "Is the jitter right?" });
    const incoming = await asked;
    assert.equal(incoming.kind, "review");
    assert.equal(incoming.state, "waiting", "nothing runs until bob says so");
    assert.match(incoming.patch, /REVIEW-PATCH-LINE/);
    await bob.answer(incoming.id, true);
    await until("alice to see it accepted", () => alice.request(out.id).state === "accepted");
    await bob.sendResult(incoming.id, { text: "Looks right. Cap the delay at 30 s." });
    const back = await until("the review to come back", () => alice.request(out.id).result);
    assert.equal(back.text, "Looks right. Cap the delay at 30 s.");
    assert.equal(alice.request(out.id).state, "done");

    // A new team is post-quantum: the invite brought each side the other's ML-KEM and
    // ML-DSA keys, and every wrap, broadcast and direct message went the v2 way.
    assert.deepEqual([alice.view().team.version, bob.view().team.version], [2, 2]);
    assert.deepEqual([bob.data.team.roster[alice.me].kem, bob.data.team.roster[alice.me].dsa], [alice.keys.kem, alice.keys.dsa]);
    assert.deepEqual([alice.data.team.roster[bob.me].kem, alice.data.team.roster[bob.me].dsa], [bob.keys.kem, bob.keys.dsa]);
    const kinds = relay.sync.db.prepare("SELECT substr(blob, 1, 2) AS k, count(*) AS n FROM messages GROUP BY k").all();
    assert.ok(kinds.length && kinds.every((r) => /^[mwd]2$/.test(r.k)), JSON.stringify(kinds));
    assert.ok(kinds.some((r) => r.k === "w2") && kinds.some((r) => r.k === "d2") && kinds.some((r) => r.k === "m2"));
    assert.match(relay.sync.db.prepare("SELECT blob FROM invites").get()?.blob ?? "i2.", /^i2\./);

    // The relay never held a readable name, title, path, patch, note or review.
    const bytes = await relayBytes(dir, relay);
    for (const plain of ["Alice Example", "Bob Example", "Acme payments", "Retry with backoff", "src/retry.mjs", "REVIEW-PATCH-LINE", "jitter", "Cap the delay"]) {
      assert.ok(!bytes.includes(plain), `the relay's files contain "${plain}"`);
    }
  } finally {
    alice.stop();
    bob.stop();
    await relay.close();
  }
});

test("removing a member rotates the key: the others read on, the removed one cannot; a made-up member is never trusted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const alice = member();
  const bob = member();
  const carol = member();
  try {
    await alice.create({ server: relay.url, teamName: "Acme", name: "Alice" });
    await bob.join({ code: (await alice.invite()).code, name: "Bob" });
    await carol.join({ code: (await alice.invite()).code, name: "Carol" });
    await until("everyone to trust everyone", () =>
      trusted(alice, bob.me) && trusted(alice, carol.me) && trusted(bob, carol.me) && trusted(carol, bob.me) && trusted(bob, alice.me) && trusted(carol, alice.me));

    // The relay (here, a direct write to its database) adds a member nobody invited.
    const ghost = b64u(randomBytes(32));
    const teamId = alice.view().team.id;
    relay.sync.db.prepare("INSERT INTO members (team, key, box, joined_at) VALUES (?, ?, ?, ?)").run(teamId, ghost, b64u(randomBytes(32)), Date.now());

    const bobsOldKeys = structuredClone(bob.data.team.keys);
    const removed = new Promise((done) => bob.once("removed", done));
    await alice.remove(bob.me);
    await removed;
    assert.equal(bob.view().team, null);
    assert.match(bob.view().notice, /no longer in Acme/);

    const sameKey = () => currentKey(carol.data.team.keys).id === currentKey(alice.data.team.keys).id;
    await until("carol and alice to hold the same new key", () => carol.view().team.generation >= 2 && sameKey());
    const ghostView = alice.view().team.members.find((m) => m.key === ghost);
    assert.equal(ghostView?.trusted, false, "a key the relay lists but nobody heard from is not a teammate");
    const wrappedToGhost = relay.sync.db.prepare("SELECT count(*) AS n FROM messages WHERE recipient = ?").get(ghost).n;
    assert.equal(wrappedToGhost, 0, "the new key is never wrapped to it");

    // Alice's next update: carol reads it; bob's old keys cannot.
    alice.publish([shareTask(secretSession({ id: "after", name: "After the rotation", named: true }), { owner: "Alice", tag: "T" })]);
    await until("carol to see the update", () => carol.view().teammates.find((t) => t.key === alice.me)?.tasks.some((x) => x.title === "After the rotation"));
    const latest = relay.sync.db.prepare("SELECT sender, blob FROM messages WHERE sender = ? AND recipient IS NULL ORDER BY seq DESC LIMIT 1").get(alice.me);
    assert.throws(() => open(bobsOldKeys, latest.blob, { team: teamId, from: alice.me }), /does not hold/);
    assert.equal(relay.sync.db.prepare("SELECT count(*) AS n FROM messages WHERE sender = ? OR recipient = ?").get(bob.me, bob.me).n, 0, "bob's data is gone from the relay");
  } finally {
    for (const t of [alice, bob, carol]) t.stop();
    await relay.close();
  }
});

test("leaving on your own: the remaining teammates still make a new key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const alice = member();
  const bob = member();
  try {
    await alice.create({ server: relay.url, teamName: "Acme", name: "Alice" });
    await bob.join({ code: (await alice.invite()).code, name: "Bob" });
    await until("trust", () => trusted(alice, bob.me) && trusted(bob, alice.me));
    await bob.leave();
    assert.equal(bob.view().team, null);
    await until("alice to notice and rotate", () => alice.view().team.generation >= 2 && !alice.view().team.members.some((m) => m.key === bob.me));
    await assert.rejects(() => bob.invite(), /not in a team/);
  } finally {
    alice.stop();
    bob.stop();
    await relay.close();
  }
});

test("a used invite cannot be used again", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const alice = member();
  const bob = member();
  const eve = member();
  try {
    await alice.create({ server: relay.url, teamName: "Acme", name: "Alice" });
    const { code } = await alice.invite();
    await bob.join({ code, name: "Bob" });
    await assert.rejects(() => eve.join({ code, name: "Eve" }), /not valid/);
    assert.equal(eve.view().team, null);
  } finally {
    for (const t of [alice, bob, eve]) t.stop();
    await relay.close();
  }
});

test("a review's diff reaches only the teammate it was for: other members and a relay re-delivery get nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const alice = member();
  const bob = member();
  const carol = member();
  try {
    await alice.create({ server: relay.url, teamName: "Acme", name: "Alice" });
    await bob.join({ code: (await alice.invite()).code, name: "Bob" });
    await carol.join({ code: (await alice.invite()).code, name: "Carol" });
    await until("everyone to trust everyone", () =>
      trusted(alice, bob.me) && trusted(alice, carol.me) && trusted(bob, carol.me) && trusted(carol, bob.me) && trusted(bob, alice.me) && trusted(carol, alice.me));
    const teamId = alice.view().team.id;
    const asked = new Promise((done) => bob.once("request", done));
    await alice.requestReview({ to: bob.me, task: { id: "t1", title: "Fix it" }, patch: "+ONLY-FOR-BOB\n" });
    assert.match((await asked).patch, /ONLY-FOR-BOB/);

    const row = relay.sync.db.prepare("SELECT sender, recipient, blob FROM messages WHERE sender = ? AND recipient = ? ORDER BY seq DESC LIMIT 1").get(alice.me, bob.me);
    // Carol holds every team key, and still cannot read it.
    assert.throws(() => open(carol.data.team.keys, row.blob, { team: teamId, from: alice.me }));
    assert.throws(() => openFrom(row.blob, { team: teamId, from: alice.me, me: carol.me, box: carol.keys.box, boxPrivate: carol.keys.boxPrivate }));
    // A relay that hands it to carol instead gets it ignored.
    await assert.rejects(() => carol.receive({ seq: 9_999, from: alice.me, to: carol.me, blob: row.blob }));
    assert.equal(carol.view().requests.length, 0);
    // A request sealed under the team key (readable by everyone) is not taken as one for bob.
    const broad = seal(currentKey(alice.data.team.keys), { team: teamId, from: alice.me, body: { kind: "run-request", id: "x1", prompt: "do it", title: "t" }, ...signer(alice) });
    await bob.receive({ seq: 10_000, from: alice.me, to: bob.me, blob: broad });
    assert.equal(bob.view().requests.filter((r) => r.id === "x1").length, 0);
  } finally {
    for (const t of [alice, bob, carol]) t.stop();
    await relay.close();
  }
});

test("a key a teammate planted far ahead is refused, and one they made is dropped with them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const alice = member();
  const victim = member();
  const mallory = member();
  try {
    await alice.create({ server: relay.url, teamName: "Acme", name: "Alice" });
    await victim.join({ code: (await alice.invite()).code, name: "Victor" });
    await mallory.join({ code: (await alice.invite()).code, name: "Mallory" });
    await until("everyone to trust everyone", () =>
      trusted(alice, victim.me) && trusted(alice, mallory.me) && trusted(victim, mallory.me) && trusted(mallory, victim.me) && trusted(victim, alice.me) && trusted(mallory, alice.me));
    const teamId = alice.view().team.id;
    const plant = async (n) => {
      const key = newTeamKey(n - 1, null, 2);
      const blob = wrapFor(both(victim), { kind: "key", key }, { team: teamId, from: mallory.me, ...signer(mallory) });
      await mallory.relay().call("POST", `/v1/teams/${teamId}/messages`, { to: victim.me, blob });
      return key;
    };
    const base = currentKey(victim.data.team.keys).n;

    // Far ahead: refused.
    const far = await plant(base + 1000);
    await alice.send({ kind: "hello", name: "Alice", box: alice.keys.box });
    await until("the victim to read past it", () => victim.data.team.cursor >= relay.sync.db.prepare("SELECT max(seq) AS s FROM messages").get().s);
    assert.ok(!victim.data.team.keys.some((k) => k.id === far.id), "a key 1000 generations ahead was taken");

    // One ahead: a member may rotate, and the key remembers who wrapped it.
    const near = await plant(base + 1);
    await until("the victim to take the next key", () => victim.data.team.keys.some((k) => k.id === near.id));
    assert.equal(victim.data.team.keys.find((k) => k.id === near.id).by, mallory.me);

    // Mallory is removed: her key goes, and everyone ends on a key she never held.
    await alice.remove(mallory.me);
    await until("alice and the victim to agree on a key mallory did not make", () => {
      const a = currentKey(alice.data.team.keys);
      const v = currentKey(victim.data.team.keys);
      return a && v && a.id === v.id && !victim.data.team.keys.some((k) => k.by === mallory.me) && !victim.data.team.removed.includes(victim.me) && victim.data.team.removed.includes(mallory.me);
    });
    assert.ok(!victim.data.team.keys.some((k) => k.id === near.id));
    assert.notEqual(currentKey(victim.data.team.keys).id, near.id);
  } finally {
    for (const t of [alice, victim, mallory]) t.stop();
    await relay.close();
  }
});

test("a same-generation key a removed member planted earlier is dropped before anything is sealed with it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const alice = member();
  const victim = member();
  const mallory = member();
  try {
    await alice.create({ server: relay.url, teamName: "Acme", name: "Alice" });
    await victim.join({ code: (await alice.invite()).code, name: "Victor" });
    await mallory.join({ code: (await alice.invite()).code, name: "Mallory" });
    await until("everyone to trust everyone", () =>
      trusted(alice, victim.me) && trusted(alice, mallory.me) && trusted(victim, mallory.me) && trusted(mallory, victim.me) && trusted(victim, alice.me) && trusted(mallory, alice.me));
    const teamId = alice.view().team.id;
    const base = currentKey(victim.data.team.keys).n;

    // While still a member, mallory wraps the victim a key one generation
    // ahead, with an id that wins any tie at that generation.
    const planted = { ...newTeamKey(base, null, 2), id: "zzzzzzzzzzzz" };
    const blob = wrapFor(both(victim), { kind: "key", key: planted }, { team: teamId, from: mallory.me, ...signer(mallory) });
    await mallory.relay().call("POST", `/v1/teams/${teamId}/messages`, { to: victim.me, blob });
    await until("the victim to take it", () => victim.data.team.keys.some((k) => k.id === planted.id));

    // The victim's loop is paused so its routine look at the members cannot
    // hide the window: only what receiving the owner's new key does counts.
    victim.stop();
    await new Promise((done) => setTimeout(done, 50));
    const mark = relay.sync.db.prepare("SELECT max(seq) AS s FROM messages").get().s;
    await alice.remove(mallory.me);
    assert.equal(currentKey(alice.data.team.keys).n, base + 1, "the owner's rotation is at the same generation as the planted key");
    const { messages } = await victim.relay().call("GET", `/v1/teams/${teamId}/messages?after=${victim.data.team.cursor}&wait=0`);
    for (const m of messages) await victim.receive(m).catch(() => {});

    assert.ok(!victim.data.team.keys.some((k) => k.id === planted.id), "the planted key is still held");
    assert.equal(currentKey(victim.data.team.keys).id, currentKey(alice.data.team.keys).id);
    const since = relay.sync.db.prepare("SELECT blob FROM messages WHERE sender = ? AND seq > ?").all(victim.me, mark);
    assert.ok(since.length > 0, "the victim announced after the new key");
    assert.equal(since.filter((r) => r.blob.startsWith(`m1.${planted.id}.`)).length, 0, "something was sealed under the planted key");
  } finally {
    for (const t of [alice, victim, mallory]) t.stop();
    await relay.close();
  }
});

test("a teammate's key more than one generation ahead is refused with a notice on the Team page", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const alice = member();
  const bob = member();
  try {
    await alice.create({ server: relay.url, teamName: "Acme", name: "Alice" });
    await bob.join({ code: (await alice.invite()).code, name: "Bob" });
    await until("trust", () => trusted(alice, bob.me) && trusted(bob, alice.me) && currentKey(bob.data.team.keys));
    const teamId = alice.view().team.id;
    const base = currentKey(bob.data.team.keys).n;
    const wrap = async (key) => {
      const blob = wrapFor(both(bob), { kind: "key", key }, { team: teamId, from: alice.me, ...signer(alice) });
      await alice.relay().call("POST", `/v1/teams/${teamId}/messages`, { to: bob.me, blob });
    };
    assert.equal(bob.view().notice, null);

    // Bob missed generation base+1: base+2 is refused, and he is told why.
    const skipped = newTeamKey(base + 1, null, 2);
    await wrap(skipped);
    await until("bob to see the notice", () => bob.view().notice === MISSED_KEY);
    assert.ok(!bob.data.team.keys.some((k) => k.id === skipped.id));
    assert.match(bob.view().notice, /missed a key change.*new invite code/);

    // A key he can follow clears it.
    const next = newTeamKey(base, null, 2);
    await wrap(next);
    await until("bob to take the next key", () => bob.data.team.keys.some((k) => k.id === next.id));
    assert.equal(bob.view().notice, null);
  } finally {
    alice.stop();
    bob.stop();
    await relay.close();
  }
});

test("a joiner whose inviter inflated the key generation follows the next rotation from someone else", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const alice = member();
  const mallory = member();
  const joiner = member();
  try {
    await alice.create({ server: relay.url, teamName: "Acme", name: "Alice" });
    await mallory.join({ code: (await alice.invite()).code, name: "Mallory" });
    await until("trust", () => trusted(alice, mallory.me) && trusted(mallory, alice.me) && currentKey(mallory.data.team.keys));
    const real = currentKey(alice.data.team.keys);

    // Mallory hands her invitee the real key under a made-up generation.
    mallory.data.team.keys = mallory.data.team.keys.map((k) => (k.id === real.id ? { ...k, n: real.n + 1000 } : k));
    await joiner.join({ code: (await mallory.invite()).code, name: "Jo" });
    await until("the joiner to hold the inflated key and be trusted", () =>
      currentKey(joiner.data.team.keys)?.n === real.n + 1000 && trusted(alice, joiner.me) && trusted(joiner, alice.me));

    // Mallory is removed; alice's honest rotation is far below what the joiner was told.
    await alice.remove(mallory.me);
    await until("the joiner to hold alice's new key", () => currentKey(joiner.data.team.keys)?.id === currentKey(alice.data.team.keys).id);
    assert.equal(currentKey(joiner.data.team.keys).n, real.n + 1);
    assert.ok((joiner.data.team.keyFloor ?? 0) <= real.n + 1, "the inflated generation became the floor");
    assert.notEqual(joiner.view().notice, MISSED_KEY);

    // And the rotation after that is followed as usual.
    await alice.rotate();
    await until("the joiner to follow the next rotation", () => currentKey(joiner.data.team.keys)?.id === currentKey(alice.data.team.keys).id);
    assert.equal(currentKey(joiner.data.team.keys).n, real.n + 2);
  } finally {
    for (const t of [alice, mallory, joiner]) t.stop();
    await relay.close();
  }
});

test("a used code and its invite, leaked later, give neither the team key nor a place in the team", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const alice = member();
  const bob = member();
  const eve = member();
  try {
    await alice.create({ server: relay.url, teamName: "Acme", name: "Alice" });
    const teamId = alice.view().team.id;
    const { code } = await alice.invite();
    const { invite, secret } = decodeInvite(code);
    // The relay keeps the sealed invite; whoever runs it can copy it.
    const kept = relay.sync.db.prepare("SELECT blob FROM invites WHERE id = ?").get(invite).blob;
    const teamKey = currentKey(alice.data.team.keys).key;
    assert.ok(!JSON.stringify(openInvite(secret, kept, { team: teamId, invite, v: 2 })).includes(teamKey), "the invite carries the team key");

    await bob.join({ code, name: "Bob" });
    await until("bob to be welcomed with the team key", () => trusted(alice, bob.me) && trusted(bob, alice.me) && currentKey(bob.data.team.keys)?.key === teamKey);

    // Later, the code leaks too. The relay lists eve as a member and she says hello under the invite's key.
    const once = openInvite(secret, kept, { team: teamId, invite, v: 2 }).once;
    relay.sync.db.prepare("INSERT INTO members (team, key, box, joined_at) VALUES (?, ?, ?, ?)").run(teamId, eve.me, eve.keys.box, Date.now());
    const hello = seal({ ...once, n: 0 }, { team: teamId, from: eve.me, body: { kind: "join", name: "Eve", box: eve.keys.box, kem: eve.keys.kem, dsa: eve.keys.dsa }, ...signer(eve), withKey: true });
    const { seq } = await eve.relay(relay.url).call("POST", `/v1/teams/${teamId}/messages`, { to: alice.me, blob: hello });
    await until("alice to read past eve's hello", () => alice.data.team.cursor >= seq);
    await new Promise((done) => setTimeout(done, 200));
    assert.equal(trusted(alice, eve.me), false);
    assert.equal(relay.sync.db.prepare("SELECT count(*) AS n FROM messages WHERE recipient = ?").get(eve.me).n, 0, "no key was wrapped to eve");
  } finally {
    for (const t of [alice, bob, eve]) t.stop();
    await relay.close();
  }
});

test("an invite revoked here, or past its expiry, gets no team key even through a relay that kept it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  let shift = 0;
  let relayDown = false;
  // Alice's clock can be moved on, and her relay made unreachable for one call.
  const client = (o) => {
    const real = relayClient(o);
    return { call: (method, path, ...rest) => (relayDown && method === "DELETE" ? Promise.reject(new Error("the relay did not answer")) : real.call(method, path, ...rest)) };
  };
  const alice = member({ now: () => Date.now() + shift, client });
  const others = [];
  try {
    await alice.create({ server: relay.url, teamName: "Acme", name: "Alice" });
    // Alice's loop is paused: each hello is handed to her directly, as a relay that kept the invite would.
    alice.stop();
    const teamId = alice.view().team.id;
    let seq = 100_000;
    const helloFor = async (code, at = Date.now()) => {
      const { invite, secret } = decodeInvite(code);
      const kept = relay.sync.db.prepare("SELECT blob FROM invites WHERE id = ?").get(invite).blob;
      const once = openInvite(secret, kept, { team: teamId, invite, v: 2 }).once;
      const who = member();
      others.push(who);
      relay.sync.db.prepare("INSERT INTO members (team, key, box, joined_at) VALUES (?, ?, ?, ?)").run(teamId, who.me, who.keys.box, Date.now());
      const blob = seal({ ...once, n: 0 }, { team: teamId, from: who.me, body: { kind: "join", name: "Joiner", box: who.keys.box, kem: who.keys.kem, dsa: who.keys.dsa }, ...signer(who), withKey: true, at });
      return { who, m: { seq: ++seq, from: who.me, to: alice.me, blob } };
    };
    const wrappedTo = (who) => relay.sync.db.prepare("SELECT count(*) AS n FROM messages WHERE recipient = ?").get(who.me).n;

    // Revoked here while the relay was unreachable: dead on this computer all the same.
    const revoked = await alice.invite();
    const r = await helloFor(revoked.code);
    relayDown = true;
    await assert.rejects(alice.revokeInvite(decodeInvite(revoked.code).invite), /did not answer/);
    relayDown = false;
    await alice.receive(r.m).catch(() => {});
    assert.equal(trusted(alice, r.who.me), false);
    assert.equal(wrappedTo(r.who), 0);

    // A hello signed after the invite expired is not a join, within the grace or not.
    const late = await alice.invite({ ttlMs: 60_000 });
    const l = await helloFor(late.code, Date.parse(late.expiresAt) + 3_600_000);
    shift = 2 * 3_600_000;
    await alice.receive(l.m).catch(() => {});
    assert.equal(trusted(alice, l.who.me), false);
    assert.equal(wrappedTo(l.who), 0);

    // Seen more than a day after expiry: dead, even when signed in time.
    shift = 0;
    const old = await alice.invite({ ttlMs: 60_000 });
    const o = await helloFor(old.code);
    shift = 26 * 3_600_000;
    await alice.receive(o.m).catch(() => {});
    assert.equal(trusted(alice, o.who.me), false);
    assert.equal(wrappedTo(o.who), 0);
    assert.ok(!alice.data.team.pending.some((p) => p.invite === decodeInvite(old.code).invite), "its one-time key was kept");

    // Signed in time and seen within the grace (this computer was off): welcomed.
    shift = 0;
    const ok = await alice.invite({ ttlMs: 60_000 });
    const k = await helloFor(ok.code);
    shift = 2 * 3_600_000;
    await alice.receive(k.m);
    assert.equal(trusted(alice, k.who.me), true);
    assert.equal(wrappedTo(k.who), 1);
  } finally {
    for (const t of [alice, ...others]) t.stop();
    await relay.close();
  }
});

test("only a message under a key not held yet waits for it; a forged one is dropped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const alice = member();
  const bob = member();
  const eve = member();
  try {
    await alice.create({ server: relay.url, teamName: "Acme", name: "Alice" });
    await bob.join({ code: (await alice.invite()).code, name: "Bob" });
    await until("trust", () => trusted(alice, bob.me) && trusted(bob, alice.me) && currentKey(bob.data.team.keys));
    bob.stop();
    const teamId = alice.view().team.id;
    const key = currentKey(bob.data.team.keys);
    const body = { kind: "hello", name: "Alice", box: alice.keys.box };
    bob.unopened = [];

    // Under the team key, claiming to be alice, signed by someone else: never opens, so never kept.
    const forged = seal(key, { team: teamId, from: alice.me, body, ...signer(eve) });
    await assert.rejects(bob.receive({ seq: 1, from: alice.me, to: null, blob: forged }), /signature does not hold/);
    assert.equal(bob.unopened.length, 0);

    // Under a key whose wrap has not arrived yet: kept for when it does.
    const ahead = seal(newTeamKey(key.n, null, 2), { team: teamId, from: alice.me, body, ...signer(alice) });
    await assert.rejects(bob.receive({ seq: 2, from: alice.me, to: null, blob: ahead }), /key this device does not hold/);
    assert.equal(bob.unopened.length, 1);
  } finally {
    for (const t of [alice, bob, eve]) t.stop();
    await relay.close();
  }
});

test("the relay cannot turn back a teammate's shared state, or bring back a request once seen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const vault = memoryVault();
  const alice = member();
  let bob = new Team({ vault, pollWait: 1, membersMs: 150, publishDelayMs: 10, heartbeatMs: 60_000, rotateDelayMs: 300 });
  try {
    await alice.create({ server: relay.url, teamName: "Acme", name: "Alice" });
    await bob.join({ code: (await alice.invite()).code, name: "Bob" });
    await until("trust", () => trusted(alice, bob.me) && trusted(bob, alice.me));
    const teamId = alice.view().team.id;
    const titles = () => bob.view().teammates.find((t) => t.key === alice.me)?.tasks.map((x) => x.title) ?? [];

    alice.publish([shareTask(secretSession({ id: "a", name: "Older", named: true }), { owner: "Alice", tag: "T" })]);
    await until("bob to see the first list", () => titles().includes("Older"));
    const older = relay.sync.db.prepare("SELECT blob FROM messages WHERE sender = ? AND recipient IS NULL ORDER BY seq DESC LIMIT 1").get(alice.me).blob;
    await new Promise((done) => setTimeout(done, 5));
    alice.publish([shareTask(secretSession({ id: "b", name: "Newer", named: true }), { owner: "Alice", tag: "T" })]);
    await until("bob to see the second list", () => titles().includes("Newer"));
    await bob.receive({ seq: 1e9, from: alice.me, to: null, blob: older });
    assert.deepEqual(titles(), ["Newer"], "an older list sent again does not replace the newer one");

    // A request bob dismissed, sent again, stays gone; also after a restart, and beyond the 60 requests kept.
    const asked = new Promise((done) => bob.once("request", done));
    const out = await alice.requestRun({ to: bob.me, title: "Try it", prompt: "Run the linter." });
    const incoming = await asked;
    const blob = relay.sync.db.prepare("SELECT blob FROM messages WHERE sender = ? AND recipient = ? ORDER BY seq DESC LIMIT 1").get(alice.me, bob.me).blob;
    bob.dismiss(incoming.id);
    await bob.receive({ seq: 1e9 + 1, from: alice.me, to: bob.me, blob });
    assert.equal(bob.request(out.id), null);
    for (let i = 0; i < 70; i++) bob.addRequest({ id: `filler-${i}`, kind: "run", direction: "in", peer: alice.me, state: "waiting", at: new Date().toISOString() });
    bob.stop();
    await bob.flush();
    bob = await new Team({ vault, pollWait: 1, membersMs: 150, publishDelayMs: 10, heartbeatMs: 60_000, rotateDelayMs: 300 }).load();
    await bob.receive({ seq: 1e9 + 2, from: alice.me, to: bob.me, blob });
    assert.equal(bob.request(out.id), null, "the replayed request came back");
    assert.equal(teamId, bob.view().team.id);
  } finally {
    alice.stop();
    bob.stop();
    await relay.close();
  }
});

test("a handoff and inbox messages are sealed to one teammate: the relay and the others read none of it; decline is heard", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const alice = member();
  const bob = member();
  const carol = member();
  try {
    await alice.create({ server: relay.url, teamName: "Acme", name: "Alice" });
    await bob.join({ code: (await alice.invite()).code, name: "Bob" });
    await carol.join({ code: (await alice.invite()).code, name: "Carol" });
    await until("everyone to trust everyone", () =>
      trusted(alice, bob.me) && trusted(alice, carol.me) && trusted(bob, carol.me) && trusted(carol, bob.me) && trusted(bob, alice.me) && trusted(carol, alice.me));
    const teamId = alice.view().team.id;
    const base = "0123456789abcdef0123456789abcdef01234567";
    const body = buildHandoff({ id: "hand-1", title: "Add mul", summary: "HANDOFF-SUMMARY", note: "HANDOFF-NOTE", patch: "diff --git a/m b/m\n+HANDOFF-PATCH\n", repo: { name: "calc", tag: "TAG", base }, prompt: null, parts: { summary: true, note: true, diff: true, repo: true } });

    // Declined: nothing ran, and alice hears it.
    const asked = new Promise((done) => bob.once("request", done));
    const out = await alice.handOff({ to: bob.me, body, taskId: "task-a" });
    assert.equal(out.kind, "handoff");
    assert.deepEqual(out.parts, { summary: true, diff: true, repo: true, note: true, prompt: false });
    const incoming = await asked;
    assert.equal(incoming.kind, "handoff");
    assert.equal(incoming.state, "waiting");
    assert.equal(incoming.base, base);
    assert.match(incoming.patch, /HANDOFF-PATCH/);
    assert.equal(incoming.summary, "HANDOFF-SUMMARY");
    const row = relay.sync.db.prepare("SELECT blob FROM messages WHERE sender = ? AND recipient = ? ORDER BY seq DESC LIMIT 1").get(alice.me, bob.me);
    assert.throws(() => openFrom(row.blob, { team: teamId, from: alice.me, me: carol.me, box: carol.keys.box, boxPrivate: carol.keys.boxPrivate }));
    assert.equal(carol.view().requests.length, 0);
    await bob.answer(incoming.id, false);
    await until("alice to hear it was declined", () => alice.request(out.id).state === "declined");

    // An inbox message, and what became of it, each sealed to one teammate.
    const got = new Promise((done) => bob.once("message", done));
    await alice.sendDirect(bob.me, { kind: "message", id: "msg-1", from: { kind: "person" }, to: { task: "t9" }, text: "INBOX-TEXT" });
    const m = await got;
    assert.equal(m.from, alice.me);
    assert.equal(m.body.text, "INBOX-TEXT");
    const state = new Promise((done) => alice.once("message-state", done));
    await bob.sendDirect(alice.me, { kind: "message-state", id: "msg-1", state: "dropped" });
    assert.equal((await state).body.state, "dropped");
    await assert.rejects(alice.sendDirect(bob.me, { kind: "run-request", id: "x" }), /not a message/);
    await assert.rejects(alice.sendDirect(alice.me, { kind: "message", id: "x", text: "me" }), /pick a teammate/);

    // A handoff too big for the relay is refused before it is sent, in words.
    const huge = { ...body, id: "hand-2", patch: `diff --git a/m b/m\n${"+x".repeat(200_000)}\n` };
    await assert.rejects(alice.handOff({ to: bob.me, body: huge }), /KB once sealed; the relay takes at most 300 KB/);
    assert.equal(alice.request("hand-2"), null);

    const bytes = await relayBytes(dir, relay);
    for (const plain of ["HANDOFF-SUMMARY", "HANDOFF-NOTE", "HANDOFF-PATCH", "Add mul", "INBOX-TEXT", base]) assert.ok(!bytes.includes(plain), `the relay's files contain "${plain}"`);
  } finally {
    for (const t of [alice, bob, carol]) t.stop();
    await relay.close();
  }
});

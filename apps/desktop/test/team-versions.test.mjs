/**
 * Mixed versions against a real relay on 127.0.0.1: the released v0.1.0
 * team code (test/v0.1.0/, copied from the tag) next to today's.
 *
 * A team from v0.1.0 stays v1 while one of its members runs v0.1.0, and
 * updated members still talk to them; once the last one updates, the team
 * rotates to a key wrapped only the post-quantum way and takes nothing v1
 * after that. A v0.1.0 app refuses a post-quantum team's code before using
 * it, and skips v2 data it is handed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSync } from "@sochen/sync";
import { OLD_JOINER, PQ_RECHECK, Team } from "../main/team.mjs";
import { DOWNGRADE, currentKey, fingerprint, newTeamKey, seal, sealTo, wrapFor } from "../main/team-crypto.mjs";
import { shareTask } from "../main/team-share.mjs";
import { Team as OldTeam } from "./v0.1.0/team.mjs";
import { secretSession } from "./team-fixtures.mjs";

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

const options = { log: (l) => process.env.TEAM_DEBUG && console.log(l), pollWait: 1, membersMs: 150, publishDelayMs: 10, heartbeatMs: 60_000, rotateDelayMs: 300 };
const member = (vault = memoryVault()) => new Team({ vault, ...options });
const oldMember = (vault = memoryVault()) => new OldTeam({ vault, ...options });

async function until(what, check, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

const trusted = (team, key) => team.view().team?.members.some((m) => m.key === key && m.trusted);
const allTrust = (teams) => teams.every((a) => teams.every((b) => a === b || trusted(a, b.me)));
const lastBlob = (relay, from, to) =>
  relay.sync.db.prepare(`SELECT blob FROM messages WHERE sender = ? AND ${to ? "recipient = ?" : "recipient IS NULL"} ORDER BY seq DESC LIMIT 1`).get(...(to ? [from, to] : [from]))?.blob;

async function relayBytes(dir, relay) {
  relay.sync.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  let all = "";
  for (const f of await readdir(dir)) all += (await readFile(join(dir, f))).toString("latin1");
  return all;
}

test("a team from v0.1.0 stays v1 while a v0.1.0 member is in it: everyone still talks, updated members the v2 way to each other", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const carol = oldMember();
  const alice = member();
  const bob = member();
  const dave = oldMember();
  try {
    await carol.create({ server: relay.url, teamName: "Mixed", name: "Carol" });
    const { code } = await carol.invite();
    assert.match(code, /^sochen-team-1\./);
    await alice.join({ code, name: "Alice" });
    await bob.join({ code: (await carol.invite()).code, name: "Bob" });
    await until("everyone to trust everyone", () => allTrust([carol, alice, bob]));
    // An invite made by v0.1.1 in a v1 team is one v0.1.0 can use: it carries more, which v0.1.0 ignores.
    const aliceCode = (await alice.invite()).code;
    assert.match(aliceCode, /^sochen-team-1\./);
    await dave.join({ code: aliceCode, name: "Dave" });
    await until("dave to be in", () => allTrust([carol, alice, bob, dave]));

    // Alice sees who has updated, and that two have not.
    const view = alice.view().team;
    assert.equal(view.version, 1);
    assert.equal(view.needUpdate, 2);
    assert.deepEqual(view.members.map((m) => [m.name, m.pq]).sort(), [["Alice", true], ["Bob", true], ["Carol", false], ["Dave", false]]);

    // Broadcasts stay v1, so carol reads alice's tasks; alice reads carol's.
    alice.publish([shareTask(secretSession({ id: "a1", name: "From Alice", named: true }), { owner: "Alice", tag: "T" })]);
    carol.publish([shareTask(secretSession({ id: "c1", name: "From Carol", named: true }), { owner: "Carol", tag: "T" })]);
    await until("carol to see alice's task", () => carol.view().teammates.find((t) => t.key === alice.me)?.tasks.some((x) => x.title === "From Alice"));
    await until("alice to see carol's task", () => alice.view().teammates.find((t) => t.key === carol.me)?.tasks.some((x) => x.title === "From Carol"));
    assert.match(lastBlob(relay, alice.me, null), /^m1\./);

    // To carol (v0.1.0) a review goes the v1 way; to bob, the v2 way.
    const carolAsked = new Promise((done) => carol.once("request", done));
    await alice.requestReview({ to: carol.me, task: { id: "t1", title: "For Carol" }, patch: "+FOR-CAROL\n" });
    assert.match((await carolAsked).patch, /FOR-CAROL/);
    assert.match(lastBlob(relay, alice.me, carol.me), /^d1\./);
    const bobAsked = new Promise((done) => bob.once("request", done));
    await alice.requestReview({ to: bob.me, task: { id: "t2", title: "For Bob" }, patch: "+FOR-BOB\n" });
    assert.match((await bobAsked).patch, /FOR-BOB/);
    assert.match(lastBlob(relay, alice.me, bob.me), /^d2\./);

    // What a v0.1.0 app does with v2 data it is handed: skips it, saying only that it is not a sealed message.
    const d2 = lastBlob(relay, alice.me, bob.me);
    await assert.rejects(carol.receive({ seq: 1e9, from: alice.me, to: carol.me, blob: d2 }), /not a sealed message/);
    const m2 = seal(currentKey(alice.data.team.keys), { team: alice.view().team.id, from: alice.me, body: { kind: "tasks", tasks: [] }, signPrivate: alice.keys.signPrivate, dsaPrivate: alice.keys.dsaPrivate, v: 2 });
    await assert.rejects(carol.receive({ seq: 1e9 + 1, from: alice.me, to: null, blob: m2 }), /not a sealed message/);
    assert.ok(carol.view().teammates.find((t) => t.key === alice.me)?.tasks.length, "and what it had stays");

    // No upgrade while carol and dave are on v0.1.0.
    await new Promise((done) => setTimeout(done, 800));
    assert.equal(alice.view().team.version, 1);
    assert.equal(bob.view().team.version, 1);
    const bytes = await relayBytes(dir, relay);
    for (const plain of ["From Alice", "From Carol", "FOR-CAROL", "FOR-BOB", "Mixed"]) assert.ok(!bytes.includes(plain), `the relay's files contain "${plain}"`);
  } finally {
    for (const t of [carol, alice, bob, dave]) t.stop();
    await relay.close();
  }
});

test("when the last v0.1.0 member updates, the team turns post-quantum, and from then on refuses everything v1", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const aliceVault = memoryVault();
  let alice = oldMember(aliceVault);
  const bob = member();
  const late = oldMember();
  try {
    await alice.create({ server: relay.url, teamName: "Upgrade", name: "Alice" });
    await bob.join({ code: (await alice.invite()).code, name: "Bob" });
    await until("trust", () => allTrust([alice, bob]) && currentKey(bob.data.team.keys));
    assert.deepEqual([bob.view().team.version, bob.view().team.needUpdate], [1, 1]);
    // A code bob makes now is a v1 code; it is used only after the upgrade.
    const oldCode = (await bob.invite()).code;
    assert.match(oldCode, /^sochen-team-1\./);
    const before = currentKey(bob.data.team.keys);

    // Alice updates: the same vault, read by v0.1.1. Same member, new post-quantum keys.
    const key = alice.me;
    alice.stop();
    await alice.flush();
    alice = await member(aliceVault).load();
    assert.equal(alice.me, key);
    assert.ok(alice.keys.kem && alice.keys.dsa);
    await until("both to be post-quantum, on the same v2 key", () => {
      const a = alice.teamKey();
      const b = bob.teamKey();
      return alice.pq && bob.pq && a && b && a.id === b.id && a.v === 2 && b.v === 2;
    });
    const upgraded = bob.teamKey();
    assert.equal(upgraded.n, before.n + 1, "one rotation, one generation");
    assert.deepEqual([alice.view().team.version, alice.view().team.needUpdate], [2, 0]);
    // Their post-quantum keys were exchanged classically before the switch: both are asked to compare the new fingerprints.
    await until("both to be asked to compare fingerprints", () => alice.view().notice === PQ_RECHECK && bob.view().notice === PQ_RECHECK);
    assert.equal(bob.view().team.members.find((m) => m.key === alice.me).fingerprint, alice.view().team.fingerprint);
    assert.notEqual(alice.view().team.fingerprint, fingerprint(alice.me), "the new one covers the post-quantum keys");
    const teamId = bob.view().team.id;
    // The upgrade key went only the v2 way.
    const wraps = relay.sync.db.prepare("SELECT blob FROM messages WHERE blob LIKE 'w%' ORDER BY seq DESC LIMIT 1").all();
    assert.match(wraps[0].blob, /^w2\./);

    // After it, both send v2 only.
    alice.publish([shareTask(secretSession({ id: "a2", name: "After", named: true }), { owner: "Alice", tag: "T" })]);
    await until("bob to see alice's task", () => bob.view().teammates.find((t) => t.key === alice.me)?.tasks.some((x) => x.title === "After"));
    assert.match(lastBlob(relay, alice.me, null), /^m2\./);
    const asked = new Promise((done) => bob.once("request", done));
    await alice.requestRun({ to: bob.me, title: "Try", prompt: "Run the linter." });
    await asked;
    assert.match(lastBlob(relay, alice.me, bob.me), /^d2\./);

    // No downgrade: each v1 thing alice's own keys could still make is refused.
    const signPrivate = alice.keys.signPrivate;
    const m1 = seal(upgraded, { team: teamId, from: alice.me, body: { kind: "tasks", tasks: [] }, signPrivate });
    await assert.rejects(bob.receive({ seq: 1e9, from: alice.me, to: null, blob: m1 }), new RegExp(DOWNGRADE));
    const next = newTeamKey(upgraded.n, null, 1);
    const w1 = wrapFor(bob.keys.box, { kind: "key", key: next }, { team: teamId, from: alice.me, signPrivate });
    await assert.rejects(bob.receive({ seq: 1e9 + 1, from: alice.me, to: bob.me, blob: w1 }), new RegExp(DOWNGRADE));
    assert.ok(!bob.data.team.keys.some((k) => k.id === next.id));
    // Nor a v1 key brought the v2 way.
    const w2v1 = wrapFor({ box: bob.keys.box, kem: bob.keys.kem }, { kind: "key", key: next }, { team: teamId, from: alice.me, signPrivate, dsaPrivate: alice.keys.dsaPrivate });
    await bob.receive({ seq: 1e9 + 2, from: alice.me, to: bob.me, blob: w2v1 });
    assert.ok(!bob.data.team.keys.some((k) => k.id === next.id));
    const d1 = sealTo({ to: bob.me, toBox: bob.keys.box }, { kind: "run-request", id: "old-way", prompt: "x", title: "x" }, { team: teamId, from: alice.me, signPrivate });
    await assert.rejects(bob.receive({ seq: 1e9 + 3, from: alice.me, to: bob.me, blob: d1 }), new RegExp(DOWNGRADE));
    assert.equal(bob.request("old-way"), null);
    // Nor v2 under the key from before the upgrade, which v0.1.0 also held.
    const underOld = seal(before, { team: teamId, from: alice.me, body: { kind: "tasks", tasks: [] }, signPrivate, dsaPrivate: alice.keys.dsaPrivate, v: 2 });
    await assert.rejects(bob.receive({ seq: 1e9 + 4, from: alice.me, to: null, blob: underOld }), new RegExp(DOWNGRADE));
    // And a restart keeps it so.
    assert.equal(JSON.parse(JSON.stringify(bob.data.team)).version, 2);

    // A v0.1.0 app that uses a v1 code made before the upgrade gets nowhere, and bob is told why.
    await late.join({ code: oldCode, name: "Late" });
    await until("bob to be told", () => bob.view().notice === OLD_JOINER);
    assert.equal(trusted(bob, late.me), false);
    assert.equal(relay.sync.db.prepare("SELECT count(*) AS n FROM messages WHERE recipient = ?").get(late.me).n, 0, "no key was wrapped to it");
  } finally {
    for (const t of [alice, bob, late]) t.stop();
    await relay.close();
  }
});

test("a v0.1.0 app refuses a post-quantum team's code before using it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  const relay = await startSync({ port: 0, db: join(dir, "relay.db") });
  const alice = member();
  const eve = oldMember();
  try {
    await alice.create({ server: relay.url, teamName: "New", name: "Alice" });
    assert.equal(alice.view().team.version, 2);
    const { code } = await alice.invite();
    await assert.rejects(eve.join({ code, name: "Eve" }), /not a Sochen Board team code/);
    assert.equal(eve.view().team, null);
    assert.equal(relay.sync.db.prepare("SELECT count(*) AS n FROM invites").get().n, 1, "the code is still unused");
  } finally {
    alice.stop();
    eve.stop();
    await relay.close();
  }
});

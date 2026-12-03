/**
 * How a member's post-quantum keys get bound to them, and how a team from
 * 0.1.0 switches, against a real relay on 127.0.0.1.
 *
 * In a post-quantum team a member's ML-KEM and ML-DSA keys are pinned
 * from their inviter's vouch (signed both ways) or, for a joiner, from
 * the inviter's word inside the first key wrap: never from a hello alone.
 * A forged hello (here, made with the member's own Ed25519 key, standing
 * in for one broken by a quantum computer) is held until the vouch comes,
 * then fails. The switch from 0.1.0 is made by the smallest key, or by the
 * next one if that member is away; it names the members it was made for,
 * and a member who counts someone else does not switch.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSync } from "@sochen/sync";
import { KEYS_DISAGREE, PQ_RECHECK, Team, UPGRADE_SPLIT } from "../main/team.mjs";
import { DOWNGRADE, PQ_KEYS_MISSING, currentKey, deviceKeys, memberId, newDevice, newTeamKey, seal, sealTo, wrapFor } from "../main/team-crypto.mjs";
import { Team as OldTeam } from "./v0.1.0/team.mjs";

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

const options = { log: (l) => process.env.TEAM_DEBUG && console.log(l), pollWait: 1, membersMs: 150, publishDelayMs: 10, heartbeatMs: 60_000, rotateDelayMs: 300, upgradeFallbackMs: 700 };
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
const relayOf = async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-relay-"));
  return startSync({ port: 0, db: join(dir, "relay.db") });
};

/** What a teammate holding the team key and a broken Ed25519 key could send: a hello "from" someone, with keys of its own. */
function forgedHello(teamKey, teamId, victim, mallory, inviter = undefined) {
  const body = { kind: "hello", name: "Bob", box: mallory.box, kem: mallory.kem, dsa: mallory.dsa, inviter };
  return seal(teamKey, { team: teamId, from: victim.me, body, signPrivate: victim.keys.signPrivate, dsaPrivate: mallory.dsaPrivate, v: 2, withKey: true, at: Date.now() + 60_000 });
}

test("a joiner's post-quantum keys are pinned from the inviter's vouch, never from a hello: a forged one is held, then fails", async () => {
  const relay = await relayOf();
  const vault = memoryVault();
  const alice = member();
  let carol = member(vault);
  const bob = member();
  const mallory = deviceKeys(newDevice());
  try {
    await alice.create({ server: relay.url, teamName: "Bound", name: "Alice" });
    await carol.join({ code: (await alice.invite()).code, name: "Carol" });
    await until("carol to hold the team key", () => currentKey(carol.data.team.keys) && allTrust([alice, carol]));
    const teamId = alice.view().team.id;
    // Carol is away while bob joins.
    carol.stop();
    await bob.join({ code: (await alice.invite()).code, name: "Bob" });
    await until("bob to hold the team key, and alice to trust him", () => currentKey(bob.data.team.keys) && allTrust([alice, bob]));

    // Bob, the joiner, has carol from alice's word: the hash of her real keys, or (if carol's hello from
    // before was still on the relay) her keys themselves, taken because they hash to it.
    const fromInvite = bob.data.team.roster[carol.me];
    const carolId = memberId({ key: carol.me, box: carol.keys.box, kem: carol.keys.kem, dsa: carol.keys.dsa });
    assert.equal(fromInvite.vouchedBy, alice.me);
    assert.ok(fromInvite.vouchedId === carolId || fromInvite.kem === carol.keys.kem);
    // A forged hello "from carol" with other keys (and carrying its own ML-DSA key) never replaces them.
    const forgedToBob = forgedHello(currentKey(bob.data.team.keys), teamId, carol, mallory);
    await bob.receive({ seq: 1e9, from: carol.me, to: null, blob: forgedToBob }).catch((err) => assert.match(err.message, /signature does not hold/));
    assert.ok([undefined, carol.keys.kem].includes(bob.data.team.roster[carol.me].kem));
    assert.notEqual(bob.data.team.roster[carol.me].kem, mallory.kem);

    // Carol, before alice's vouch for bob reaches her, is handed a forged hello "from bob" naming alice
    // as his inviter, with mallory's keys: held, not taken.
    const forged = forgedHello(currentKey(carol.data.team.keys), teamId, bob, mallory, alice.me);
    await carol.receive({ seq: 1e9, from: bob.me, to: null, blob: forged });
    assert.equal(carol.data.team.roster[bob.me], undefined);
    assert.equal(carol.unopened.length, 1);
    // It is kept across a restart.
    await carol.flush();
    carol = await member(vault).load();
    carol.stop();
    assert.equal(carol.unopened.length, 1);

    // Then everything from the relay, in order: the vouch pins bob's real keys, the forged hello fails, bob's own is taken.
    let cursor = carol.data.team.cursor;
    await until("carol to take bob's own hello", async () => {
      const { messages } = await carol.relay().call("GET", `/v1/teams/${teamId}/messages?after=${cursor}&wait=0`);
      for (const m of messages) {
        await carol.receive(m).catch(() => {});
        cursor = m.seq;
      }
      return carol.data.team.roster[bob.me]?.seenAt;
    });
    await carol.retryUnopened();
    const r = carol.data.team.roster[bob.me];
    assert.deepEqual([r.kem, r.dsa, r.box, r.vouchedBy], [bob.keys.kem, bob.keys.dsa, bob.keys.box, alice.me]);
    assert.ok(r.seenAt, "bob's own hello was taken");
    assert.equal(carol.unopened.filter((x) => x.from === bob.me).length, 0, "the forged hello was tried again and dropped");
    assert.equal(carol.view().notice, KEYS_DISAGREE, "its keys differed from alice's vouch: said so, pinned nothing from it");
    await assert.rejects(carol.receive({ seq: 1e9 + 1, from: bob.me, to: null, blob: forged }), /signature does not hold/);
    // Carol said hello back to bob on seeing his first one: bob pins her real keys from it, as they hash to alice's word.
    await until("bob to pin carol's real keys", () => bob.data.team.roster[carol.me]?.kem === carol.keys.kem);
    assert.equal(bob.data.team.roster[carol.me].dsa, carol.keys.dsa);
    await assert.rejects(bob.receive({ seq: 1e9 + 2, from: carol.me, to: null, blob: forgedToBob }), /signature does not hold/, "and from then on, a forged hello fails outright");

    // The v2 fingerprints agree on every computer, and cover the post-quantum keys.
    const fp = (t, key) => t.view().team.members.find((m) => m.key === key).fingerprint;
    assert.equal(fp(carol, bob.me), bob.view().team.fingerprint);
    assert.equal(fp(alice, bob.me), bob.view().team.fingerprint);
    assert.equal(fp(bob, carol.me), carol.view().team.fingerprint);
    assert.match(bob.view().team.fingerprint, /^([0-9A-F]{4} ){7}[0-9A-F]{4}$/);
    assert.equal(bob.view().team.classicFingerprint, null, "a post-quantum team shows only the new one");
  } finally {
    for (const t of [alice, carol, bob]) t.stop();
    await relay.close();
  }
});

/** An old member `alice`, and two new ones: `first` with the smallest key of the three. */
function smallestFirst(aliceVault) {
  const a = member();
  const b = member();
  const [first, second] = a.me < b.me ? [a, b] : [b, a];
  // Old members until one has a larger key than `first` (each try is a coin toss at worst).
  for (;;) {
    const alice = oldMember(aliceVault);
    if (alice.me > first.me) return { alice, first, second };
  }
}

test("if the member elected to switch the team is away, the next one does it; the away one follows when back", async () => {
  const relay = await relayOf();
  const aliceVault = memoryVault();
  let { alice, first, second } = smallestFirst(aliceVault);
  try {
    await alice.create({ server: relay.url, teamName: "Fallback", name: "Alice" });
    await first.join({ code: (await alice.invite()).code, name: "First" });
    await second.join({ code: (await alice.invite()).code, name: "Second" });
    await until("everyone to trust everyone", () => allTrust([alice, first, second]));
    // Both new members know each other's post-quantum keys before alice updates.
    await until("the new members to pin each other", () => second.view().team.members.find((m) => m.key === first.me)?.pq && first.view().team.members.find((m) => m.key === second.me)?.pq);
    const before = currentKey(second.data.team.keys);

    // The smallest key goes away; then alice updates.
    first.stop();
    alice.stop();
    await alice.flush();
    alice = await member(aliceVault).load();
    // A member who knows everyone's post-quantum keys switches after its fallback delay: not first.
    // (Alice may know first's keys too, from a hello first sent before it went; if she does not,
    // she holds a switch she cannot check against first's keys, and says so.)
    const startedAt = Date.now();
    await until("the team to switch without the smallest key", () => second.pq || alice.pq, 15_000);
    assert.ok(Date.now() - startedAt >= options.rotateDelayMs, "not before the elected member's turn");
    const made = (second.pq ? second : alice).teamKey();
    assert.notEqual(made.by, first.me, "made by the next member, not the one away");
    assert.ok([second.me, alice.me].includes(made.by));
    assert.equal(made.n, before.n + 1);
    assert.equal(first.pq, false);
    if (!alice.pq) await until("alice to hold or take the switch", () => alice.pq || alice.view().notice === UPGRADE_SPLIT);

    // First comes back: its hello gives alice its keys if she lacked them; the switch matches on every computer.
    first.start();
    await until("everyone on the switched key", () => [alice, first, second].every((t) => t.pq && t.teamKey()?.id === made.id), 15_000);
    assert.equal(first.view().notice, PQ_RECHECK, "asked to compare fingerprints again");
    assert.equal(alice.view().notice, PQ_RECHECK);
    for (const t of [alice, first, second]) assert.deepEqual([t.view().team.version, t.view().team.needUpdate], [2, 0]);
  } finally {
    for (const t of [alice, first, second]) t.stop();
    await relay.close();
  }
});

test("two rotations at once settle on the same key everywhere", async () => {
  const relay = await relayOf();
  const alice = member();
  const bob = member();
  const carol = member();
  try {
    await alice.create({ server: relay.url, teamName: "Race", name: "Alice" });
    await bob.join({ code: (await alice.invite()).code, name: "Bob" });
    await carol.join({ code: (await alice.invite()).code, name: "Carol" });
    await until("everyone to trust everyone", () => allTrust([alice, bob, carol]));
    const base = currentKey(alice.data.team.keys).n;
    await Promise.all([alice.rotate(), bob.rotate()]);
    await until("one key everywhere", () => {
      const ids = [alice, bob, carol].map((t) => t.teamKey()?.id);
      return ids[0] && ids.every((id) => id === ids[0]);
    });
    assert.equal(alice.teamKey().n, base + 1, "both at the next generation; the same one wins on every computer");
    assert.equal(alice.teamKey().v, 2);
  } finally {
    for (const t of [alice, bob, carol]) t.stop();
    await relay.close();
  }
});

test("a switch made for other members than this computer counts is not taken: nobody is cut off, and the page says so", async () => {
  const relay = await relayOf();
  const carol = oldMember();
  const alice = member();
  const bob = member();
  try {
    await carol.create({ server: relay.url, teamName: "Split", name: "Carol" });
    await alice.join({ code: (await carol.invite()).code, name: "Alice" });
    await bob.join({ code: (await carol.invite()).code, name: "Bob" });
    await until("everyone to trust everyone", () => allTrust([carol, alice, bob]));
    await until("alice and bob to pin each other", () => bob.view().team.members.find((m) => m.key === alice.me)?.pq && alice.view().team.members.find((m) => m.key === bob.me)?.pq);
    const teamId = bob.view().team.id;
    assert.deepEqual([bob.view().team.version, bob.view().team.needUpdate], [1, 1]);

    // Alice switches as if carol were not there (an out-of-date view, or on purpose).
    const before = currentKey(bob.data.team.keys);
    const next = newTeamKey(before.n, alice.me, 2);
    const roster = bob.upgradeRoster(new Set([alice.me, bob.me]));
    const blob = wrapFor({ box: bob.keys.box, kem: bob.keys.kem }, { kind: "key", key: next, roster }, { team: teamId, from: alice.me, signPrivate: alice.keys.signPrivate, dsaPrivate: alice.keys.dsaPrivate });
    await alice.relay().call("POST", `/v1/teams/${teamId}/messages`, { to: bob.me, blob });
    await until("bob to say so", () => bob.view().notice === UPGRADE_SPLIT);
    assert.equal(bob.pq, false);
    assert.ok(!bob.data.team.keys.some((k) => k.id === next.id), "the key was not taken");
    assert.deepEqual([bob.view().team.version, bob.view().team.needUpdate], [1, 1]);

    // Carol, on 0.1.0, still reads bob.
    await bob.send({ kind: "tasks", tasks: [] });
    const seen = await until("carol to hear from bob", () => carol.data.team.heard?.[bob.me]?.tasks);
    assert.ok(seen);

    // And, in a team from 0.1.0, a v1 key wrap or direct message from someone whose post-quantum keys are pinned is refused.
    const d1 = sealTo({ to: bob.me, toBox: bob.keys.box }, { kind: "run-request", id: "classic", prompt: "x", title: "x" }, { team: teamId, from: alice.me, signPrivate: alice.keys.signPrivate });
    await assert.rejects(bob.receive({ seq: 1e9, from: alice.me, to: bob.me, blob: d1 }), new RegExp(DOWNGRADE));
    const w1 = wrapFor(bob.keys.box, { kind: "key", key: newTeamKey(before.n) }, { team: teamId, from: alice.me, signPrivate: alice.keys.signPrivate });
    await assert.rejects(bob.receive({ seq: 1e9 + 1, from: alice.me, to: bob.me, blob: w1 }), new RegExp(DOWNGRADE));
    assert.equal(bob.request("classic"), null);
  } finally {
    for (const t of [carol, alice, bob]) t.stop();
    await relay.close();
  }
});

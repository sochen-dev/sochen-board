/**
 * Vouches, against a real relay on 127.0.0.1. A vouch is only a record: a
 * member's keys are pinned when the vouch from the inviter their own hello
 * names agrees with that hello on all four keys. A vouch from anyone else
 * is ignored; a vouch never touches an existing member's entry, never
 * bars a key, waits for its member to be listed, and goes with its voucher
 * when they are removed. Held messages queue per kind and per sender.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSync } from "@sochen/sync";
import { Team } from "../main/team.mjs";
import { currentKey, deviceKeys, newDevice, open } from "../main/team-crypto.mjs";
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

const options = { log: (l) => process.env.TEAM_DEBUG && console.log(l), pollWait: 1, membersMs: 150, publishDelayMs: 10, heartbeatMs: 60_000, rotateDelayMs: 300 };
const member = () => new Team({ vault: memoryVault(), ...options });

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
const open_ = { burst: 100_000, perSecond: 10_000 };
const relayOf = async () => startSync({ port: 0, db: join(await mkdtemp(join(tmpdir(), "sochen-relay-")), "relay.db"), limits: { keyRate: open_, ipRate: open_ } });
/** A vouch as an ordinary member can send one: any key, any keys. */
const vouch = (from, key, keys) => from.send({ kind: "member", key, name: "Bob", box: keys.box, kem: keys.kem, dsa: keys.dsa });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** A post-quantum team of alice, carol and dave, all holding the key and trusting each other. */
async function threeOf(relay) {
  const alice = member();
  const carol = member();
  const dave = member();
  await alice.create({ server: relay.url, teamName: "Vouch", name: "Alice" });
  await carol.join({ code: (await alice.invite()).code, name: "Carol" });
  await dave.join({ code: (await alice.invite()).code, name: "Dave" });
  await until("everyone to trust everyone", () => allTrust([alice, carol, dave]) && [carol, dave].every((t) => currentKey(t.data.team.keys)));
  return { alice, carol, dave };
}

test("a vouch from a member who did not invite the joiner is ignored: the inviter's, matched by the joiner's own hello, counts", async () => {
  const relay = await relayOf();
  const { alice, carol, dave } = await threeOf(relay);
  const bob = member();
  const mallory = deviceKeys(newDevice());
  try {
    // The scenario from the review: alice's code, alice away; carol vouches for bob's key with her own keys first.
    const code = (await alice.invite()).code;
    alice.stop();
    await bob.join({ code, name: "Bob" });
    await vouch(carol, bob.me, mallory);
    // (Before the fix, carol's vouch went straight into dave's roster, mallory's keys and all.)
    await until("dave to read carol's vouch", () => dave.data.team.vouches?.[bob.me]?.[carol.me] || dave.data.team.roster[bob.me]);
    assert.equal(dave.data.team.roster[bob.me], undefined, "a vouch alone pins nothing");

    alice.start();
    await until("dave to pin bob", () => dave.data.team.roster[bob.me]?.seenAt, 15_000);
    const r = dave.data.team.roster[bob.me];
    assert.deepEqual([r.kem, r.dsa, r.box, r.vouchedBy], [bob.keys.kem, bob.keys.dsa, bob.keys.box, alice.me], "bob's real keys, on alice's word");
    assert.notEqual(r.kem, mallory.kem);
    // Dave's message for bob opens for bob.
    const asked = new Promise((done) => bob.once("request", done));
    await dave.requestRun({ to: bob.me, title: "Hi", prompt: "Say hi." });
    assert.equal((await asked).prompt, "Say hi.");
  } finally {
    for (const t of [alice, carol, dave, bob]) t.stop();
    await relay.close();
  }
});

test("a vouch never changes a member's keys, in a team from 0.1.0 or a post-quantum one", async () => {
  const relay = await relayOf();
  const old = new OldTeam({ vault: memoryVault(), ...options });
  const alice = member();
  const dave = member();
  const mallory = deviceKeys(newDevice());
  try {
    await old.create({ server: relay.url, teamName: "Old", name: "Old" });
    await alice.join({ code: (await old.invite()).code, name: "Alice" });
    await dave.join({ code: (await old.invite()).code, name: "Dave" });
    await until("everyone to trust everyone", () => allTrust([old, alice, dave]));
    await until("dave to pin alice", () => dave.view().team.members.find((m) => m.key === alice.me)?.pq);
    assert.equal(dave.view().team.version, 1);
    const before = structuredClone(dave.data.team.roster);
    // Alice vouches for the 0.1.0 member (no post-quantum keys) and for dave's view of herself, with mallory's keys.
    await vouch(alice, old.me, mallory);
    await vouch(alice, dave.me, mallory);
    await until("dave to read alice's vouch", () => dave.data.team.vouches?.[old.me]?.[alice.me] || dave.data.team.roster[old.me].kem);
    await sleep(300);
    for (const key of [old.me, alice.me]) {
      assert.deepEqual([dave.data.team.roster[key].box, dave.data.team.roster[key].kem, dave.data.team.roster[key].dsa], [before[key].box, before[key].kem, before[key].dsa]);
    }
    assert.equal(dave.data.team.roster[old.me].kem, undefined, "the 0.1.0 member gained no keys");
  } finally {
    for (const t of [old, alice, dave]) t.stop();
    await relay.close();
  }
});

test("a vouch for a key not in the team yet bars nothing: it waits, and the key joins as usual", async () => {
  const relay = await relayOf();
  const { alice, carol, dave } = await threeOf(relay);
  const bob = member();
  const mallory = deviceKeys(newDevice());
  try {
    await vouch(carol, bob.me, mallory);
    await until("dave to read the vouch", () => dave.data.team.vouches?.[bob.me]?.[carol.me] || dave.data.team.roster[bob.me]);
    // Several looks at the member list later: bob is neither in dave's roster nor barred.
    await sleep(700);
    assert.equal(dave.data.team.roster[bob.me], undefined);
    assert.ok(!(dave.data.team.removed ?? []).includes(bob.me));
    await bob.join({ code: (await alice.invite()).code, name: "Bob" });
    await until("dave to pin bob's real keys", () => dave.data.team.roster[bob.me]?.kem === bob.keys.kem, 15_000);
    assert.equal(dave.data.team.roster[bob.me].vouchedBy, alice.me);
  } finally {
    for (const t of [alice, carol, dave, bob]) t.stop();
    await relay.close();
  }
});

test("a removed member's vouches go with them", async () => {
  const relay = await relayOf();
  const { alice, carol, dave } = await threeOf(relay);
  const someone = deviceKeys(newDevice());
  try {
    await vouch(carol, someone.key, someone);
    await until("dave to have carol's vouch", () => dave.data.team.vouches?.[someone.key]?.[carol.me]);
    await alice.remove(carol.me);
    await until("dave to drop carol", () => !dave.data.team.roster[carol.me]);
    assert.equal(dave.data.team.vouches?.[someone.key], undefined);
    // A joiner's entries known only from its inviter's word, never heard from, go with that inviter too.
    const t = dave.data.team;
    t.roster[someone.key] = { name: "Unheard", box: someone.box, vouchedId: "x".repeat(43), seenAt: null, vouchedBy: alice.me };
    dave.drop(alice.me);
    assert.equal(t.roster[someone.key], undefined);
    assert.ok(!t.removed.includes(someone.key), "forgotten, not barred");
  } finally {
    for (const t of [alice, carol, dave]) t.stop();
    await relay.close();
  }
});

/** Everything on the relay after `t`'s cursor (t's loop is stopped), for a test to hand over in any order. */
async function pending(t) {
  const { messages } = await t.relay().call("GET", `/v1/teams/${t.data.team.id}/messages?after=${t.data.team.cursor}&wait=0`);
  return messages;
}
const feed = async (t, messages) => {
  for (const m of messages) await t.receive(m).catch(() => {});
};
/** Whether `m` is `from`'s vouch, opened with `t`'s team keys. */
const isVouch = (t, m, from) => {
  try {
    return m.from === from.me && !m.to && open(t.data.team.keys, m.blob, { team: t.data.team.id, from: from.me, dsa: from.keys.dsa }).body.kind === "member";
  } catch {
    return false;
  }
};

test("one member vouching for many keys pushes out only their own: the inviter's vouch still pins the joiner", async () => {
  const relay = await relayOf();
  const { alice, carol, dave } = await threeOf(relay);
  const bob = member();
  try {
    dave.stop();
    await bob.join({ code: (await alice.invite()).code, name: "Bob" });
    await until("bob to hold the team key", () => currentKey(bob.data.team.keys));
    // Then carol floods the team with vouches for 60 keys nobody will ever use.
    for (let i = 0; i < 60; i++) {
      const k = deviceKeys(newDevice());
      await vouch(carol, k.key, k);
    }
    // Dave reads alice's vouch, then the flood, and only then bob's hello.
    const all = await pending(dave);
    await feed(dave, all.filter((m) => m.from !== bob.me));
    assert.ok(dave.data.team.vouches?.[bob.me]?.[alice.me], "alice's vouch survived the flood");
    assert.ok(Object.values(dave.data.team.vouches).filter((by) => by[carol.me]).length <= 20, "carol's own oldest went instead");
    await feed(dave, all.filter((m) => m.from === bob.me));
    // (Its loop is stopped: the look at the member list it would make, which retries what waited for bob to be listed.)
    await dave.refreshMembers();
    assert.equal(dave.data.team.roster[bob.me]?.kem, bob.keys.kem);
  } finally {
    for (const t of [alice, carol, dave, bob]) t.stop();
    await relay.close();
  }
});

test("members vouching first for a joiner cannot take the place of the joiner's inviter", async () => {
  const relay = await relayOf();
  const { alice, carol, dave } = await threeOf(relay);
  const others = [member(), member(), member()];
  const bob = member();
  try {
    for (const o of others) await o.join({ code: (await alice.invite()).code, name: "Other" });
    await until("everyone to trust everyone", () => allTrust([alice, carol, dave, ...others]) && others.every((o) => currentKey(o.data.team.keys)), 15_000);
    await until("dave to pin the others", () => others.every((o) => dave.data.team.roster[o.me]?.kem));
    dave.stop();
    await bob.join({ code: (await alice.invite()).code, name: "Bob" });
    await until("bob to hold the team key", () => currentKey(bob.data.team.keys));
    // Four members vouch for bob's key with keys of their own.
    for (const o of [carol, ...others]) {
      const k = deviceKeys(newDevice());
      await vouch(o, bob.me, k);
    }
    // Dave reads their four vouches first, then alice's, then bob's hello.
    const all = await pending(dave);
    const fromThem = all.filter((m) => [carol.me, ...others.map((o) => o.me)].includes(m.from));
    const rest = all.filter((m) => !fromThem.includes(m));
    await feed(dave, fromThem);
    await feed(dave, rest.filter((m) => m.from !== bob.me));
    assert.ok(dave.data.team.vouches?.[bob.me]?.[alice.me], "alice's vouch was kept");
    await feed(dave, rest.filter((m) => m.from === bob.me));
    await dave.refreshMembers();
    assert.deepEqual([dave.data.team.roster[bob.me]?.kem, dave.data.team.roster[bob.me]?.vouchedBy], [bob.keys.kem, alice.me]);
  } finally {
    for (const t of [alice, carol, dave, bob, ...others]) t.stop();
    await relay.close();
  }
});

test("an inviter vouches again on its heartbeat, so a teammate that missed the vouch still pins the joiner", async () => {
  const relay = await relayOf();
  const alice = new Team({ vault: memoryVault(), ...options, heartbeatMs: 400 });
  const dave = member();
  const bob = member();
  try {
    await alice.create({ server: relay.url, teamName: "Again", name: "Alice" });
    await dave.join({ code: (await alice.invite()).code, name: "Dave" });
    await until("trust", () => allTrust([alice, dave]) && currentKey(dave.data.team.keys));
    dave.stop();
    await bob.join({ code: (await alice.invite()).code, name: "Bob" });
    await until("bob to hold the team key", () => currentKey(bob.data.team.keys));
    // Dave never gets alice's first vouch (dropped on the way, or pushed out): bob's hello waits.
    const first = await pending(dave);
    const firstVouch = first.find((m) => isVouch(dave, m, alice));
    assert.ok(firstVouch);
    await feed(dave, first.filter((m) => m !== firstVouch));
    assert.equal(dave.data.team.roster[bob.me], undefined);
    // Alice's heartbeat vouches again; dave reads on and pins bob.
    await until("dave to pin bob from a later vouch", async () => {
      const later = (await pending(dave)).filter((m) => m.seq > Math.max(...first.map((x) => x.seq)));
      await feed(dave, later);
      dave.data.team.cursor = Math.max(dave.data.team.cursor, ...later.map((x) => x.seq));
      await dave.refreshMembers();
      return dave.data.team.roster[bob.me]?.kem === bob.keys.kem;
    }, 15_000);
  } finally {
    for (const t of [alice, dave, bob]) t.stop();
    await relay.close();
  }
});

test("an inviter's vouch to repeat survives a heartbeat that comes before it has looked at the member list", async () => {
  const relay = await relayOf();
  const alice = member();
  const bob = member();
  try {
    await alice.create({ server: relay.url, teamName: "Stale", name: "Alice" });
    await bob.join({ code: (await alice.invite()).code, name: "Bob" });
    await until("bob to hold the team key", () => currentKey(bob.data.team.keys));
    const t = alice.data.team;
    const mine = () => t.vouching?.find((v) => v.key === bob.me);
    assert.ok(mine(), "alice will vouch for bob again");
    // A heartbeat falls between letting bob in and the next look at the relay's list: the list alice holds is older than bob.
    const sent = [];
    const send = alice.send.bind(alice);
    alice.send = (body, o) => (sent.push(body), send(body, o));
    await alice.refreshMembers();
    const listed = t.members;
    assert.ok(listed.some((m) => m.key === bob.me));
    t.members = listed.filter((m) => m.key !== bob.me);
    mine().next = 0;
    await alice.revouch();
    assert.ok(mine(), "the record is still there: the list was stale, bob was not turned down");
    assert.equal(sent.filter((b) => b.kind === "member" && b.key === bob.me).length, 0, "nothing is said for a key not listed yet");
    // Once the list has bob, the next heartbeat vouches.
    t.members = listed;
    await alice.revouch();
    assert.equal(sent.filter((b) => b.kind === "member" && b.key === bob.me).length, 1);
    // A member no longer in the roster is dropped for good.
    delete t.roster[bob.me];
    await alice.revouch();
    assert.equal(mine(), undefined);
  } finally {
    for (const x of [alice, bob]) x.stop();
    await relay.close();
  }
});

test("held messages queue per kind and per sender: a flood of unvouched hellos cannot push out a key wrap", () => {
  const t = member();
  t.hold({ seq: 1, from: "teammate", to: t.me, blob: "w2.wrap" }, "w");
  for (let i = 0; i < 300; i++) t.hold({ seq: 10 + i, from: `stranger-${i % 30}`, to: null, blob: `m2.hello-${i}` }, "u");
  assert.equal(t.unopened.filter((m) => m.hold === "w").length, 1, "the key wrap is still held");
  const strangers = t.unopened.filter((m) => m.hold === "u");
  assert.ok(strangers.length <= 100);
  for (let i = 0; i < 30; i++) assert.ok(strangers.filter((m) => m.from === `stranger-${i}`).length <= 4);
  // One sender cannot crowd out others in its own queue either.
  for (let i = 0; i < 50; i++) t.hold({ seq: 1000 + i, from: "loud", to: t.me, blob: `w2.${i}` }, "w");
  assert.equal(t.unopened.filter((m) => m.hold === "w" && m.from === "teammate").length, 1);
  assert.ok(t.unopened.filter((m) => m.from === "loud").length <= 10);
});

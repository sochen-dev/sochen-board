/**
 * Team encryption round trips, and every way a sealed thing must fail:
 * a changed byte, the wrong sender, the wrong team, a key this device
 * does not hold, someone else's wrap, the wrong invite secret.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unb64u } from "@sochen/sync/protocol.mjs";
import {
  acceptableKey, currentKey, decodeInvite, keyBase, deviceKeys, encodeInvite, fingerprint, inviteKeys, newDevice, newInvite, newTeamKey, open, openFrom, openInvite, randomId, seal, sealInvite, sealTo, unwrap, wrapFor,
} from "../main/team-crypto.mjs";
import { createVault } from "../main/team-vault.mjs";

const alice = deviceKeys(newDevice());
const bob = deviceKeys(newDevice());
const team = randomId();

const flip = (blob) => {
  const parts = blob.split(".");
  const last = unb64u(parts.at(-1));
  last[3] ^= 1;
  parts[parts.length - 1] = Buffer.from(last).toString("base64url");
  return parts.join(".");
};

test("a sealed message opens with the team key and says who signed it", () => {
  const key = newTeamKey();
  const blob = seal(key, { team, from: alice.key, body: { kind: "hello", name: "Alice" }, signPrivate: alice.signPrivate });
  assert.match(blob, /^m1\./);
  assert.ok(!blob.includes("Alice"));
  const got = open([key], blob, { team, from: alice.key });
  assert.deepEqual(got.body, { kind: "hello", name: "Alice" });
  assert.equal(got.n, 1);
});

test("a sealed message fails on a changed byte, the wrong sender, the wrong team, or an unknown key", () => {
  const key = newTeamKey();
  const blob = seal(key, { team, from: alice.key, body: { x: 1 }, signPrivate: alice.signPrivate });
  assert.throws(() => open([key], flip(blob), { team, from: alice.key }));
  assert.throws(() => open([key], blob, { team, from: bob.key }), "the relay cannot pin it on someone else");
  assert.throws(() => open([key], blob, { team: randomId(), from: alice.key }));
  assert.throws(() => open([newTeamKey()], blob, { team, from: alice.key }), /does not hold/);
  // Sealed by bob with the right key, but claiming alice signed it.
  const forged = seal(key, { team, from: alice.key, body: { x: 2 }, signPrivate: bob.signPrivate });
  assert.throws(() => open([key], forged, { team, from: alice.key }), /signature/);
});

test("a new team key wrapped to one member opens only for that member, from that sender", () => {
  const next = newTeamKey(1);
  const blob = wrapFor(bob.box, { kind: "key", key: next }, { team, from: alice.key, signPrivate: alice.signPrivate });
  assert.ok(!blob.includes(next.key));
  assert.deepEqual(unwrap(blob, { team, from: alice.key, box: bob.box, boxPrivate: bob.boxPrivate }).payload, { kind: "key", key: next });
  const carol = deviceKeys(newDevice());
  assert.throws(() => unwrap(blob, { team, from: alice.key, box: carol.box, boxPrivate: carol.boxPrivate }));
  assert.throws(() => unwrap(blob, { team, from: carol.key, box: bob.box, boxPrivate: bob.boxPrivate }));
  assert.throws(() => unwrap(flip(blob), { team, from: alice.key, box: bob.box, boxPrivate: bob.boxPrivate }));
});

test("an invite code round-trips; its relay half is hashed and its wrap half opens the invite", () => {
  const { invite, secret } = newInvite();
  const code = encodeInvite({ server: "https://relay.example.org", team, invite, secret });
  assert.deepEqual(decodeInvite(` ${code}\n`), { server: "https://relay.example.org", team, invite, secret, v: 1 });
  assert.throws(() => decodeInvite("hello"), /not a Sochen Board team code/);
  assert.throws(() => decodeInvite("sochen-team-1.@@@"), /damaged/);

  const { auth, authHash, wrap } = inviteKeys(secret);
  assert.equal(authHash, createHash("sha256").update(unb64u(auth)).digest("hex"));
  assert.notDeepEqual(unb64u(auth), wrap, "what the relay sees cannot open the invite");
  const key = newTeamKey();
  const blob = sealInvite(secret, { name: "Acme", key }, { team, invite });
  assert.deepEqual(openInvite(secret, blob, { team, invite }), { name: "Acme", key });
  assert.throws(() => openInvite(newInvite().secret, blob, { team, invite }));
  assert.throws(() => openInvite(secret, blob, { team, invite: randomId() }));
});

test("every member picks the same current key", () => {
  const a = { id: "aaa", n: 2, key: "x" };
  const b = { id: "bbb", n: 2, key: "y" };
  const old = { id: "zzz", n: 1, key: "z" };
  assert.equal(currentKey([old, a, b]), b);
  assert.equal(currentKey([b, old, a]), b);
  assert.equal(fingerprint(alice.key).length, 19);
});

const fakeSafe = (backend = "gnome_libsecret") => ({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => backend,
  encryptString: (s) => Buffer.from(`enc:${Buffer.from(s).toString("base64").split("").reverse().join("")}`),
  decryptString: (b) => Buffer.from(String(b).slice(4).split("").reverse().join(""), "base64").toString(),
});

test("the vault keeps secrets only encrypted, and refuses without a way to encrypt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-vault-"));
  const file = join(dir, "team.bin");
  const vault = createVault({ file, safe: fakeSafe() });
  const device = newDevice();
  await vault.save({ device, secret: "TEAM-KEY-SENTINEL" });
  const raw = await readFile(file, "utf8");
  assert.ok(!raw.includes("TEAM-KEY-SENTINEL") && !raw.includes(device.sign.private));
  assert.deepEqual((await vault.load()).secret, "TEAM-KEY-SENTINEL");
  assert.deepEqual(vault.available(), { ok: true, weak: false, reason: null });
  assert.equal(createVault({ file, safe: fakeSafe("basic_text") }).available().weak, true);
  const none = createVault({ file, safe: { ...fakeSafe(), isEncryptionAvailable: () => false }, platform: "win32" });
  assert.equal(none.available().ok, false);
  assert.equal(none.available().fallback, undefined);
  const linux = createVault({ file, safe: { ...fakeSafe(), isEncryptionAvailable: () => false }, platform: "linux" });
  assert.deepEqual([linux.available().ok, linux.available().fallback], [false, true], "Linux offers the fixed key, only as a choice");
  await assert.rejects(() => none.save({ a: 1 }), /no way to encrypt/);
});

test("a message for one member opens only for that member, from that sender, named in it", () => {
  const carol = deviceKeys(newDevice());
  const body = { kind: "review-request", id: "r1", patch: "+DIRECT-PATCH-LINE" };
  const blob = sealTo({ to: bob.key, toBox: bob.box }, body, { team, from: alice.key, signPrivate: alice.signPrivate });
  assert.match(blob, /^d1\./);
  assert.ok(!blob.includes("DIRECT-PATCH-LINE"));
  const forBob = { team, from: alice.key, me: bob.key, box: bob.box, boxPrivate: bob.boxPrivate };
  assert.deepEqual(openFrom(blob, forBob).body, body);
  // Another member, or the team key, cannot open it.
  assert.throws(() => openFrom(blob, { team, from: alice.key, me: carol.key, box: carol.box, boxPrivate: carol.boxPrivate }));
  assert.throws(() => open([newTeamKey()], blob, { team, from: alice.key }), /not a sealed message/);
  // Bound to the recipient: the same box under another name, another sender, another team, a changed byte.
  assert.throws(() => openFrom(blob, { ...forBob, me: carol.key }));
  assert.throws(() => openFrom(blob, { ...forBob, from: carol.key }));
  assert.throws(() => openFrom(blob, { ...forBob, team: randomId() }));
  assert.throws(() => openFrom(flip(blob), forBob));
  // A signature for someone else does not hold even if the box is right.
  const misnamed = sealTo({ to: carol.key, toBox: bob.box }, body, { team, from: alice.key, signPrivate: alice.signPrivate });
  assert.throws(() => openFrom(misnamed, forBob));
});

test("a new key is taken only one generation ahead (or a same-generation rival), never further", () => {
  const held = [newTeamKey(0), newTeamKey(1)];
  assert.equal(keyBase(held), 2);
  assert.equal(acceptableKey(held, { id: "a", n: 3 }), true);
  assert.equal(acceptableKey(held, { id: "b", n: 2 }), true, "two teammates rotated at once");
  assert.equal(acceptableKey(held, { id: "c", n: 1002 }), false, "a key planted far ahead");
  assert.equal(acceptableKey(held, { id: "d", n: 1 }), false);
  assert.equal(acceptableKey(held, { id: held[1].id, n: 2 }), false, "already held");
  // With every key discarded, the newest discarded generation is the base.
  assert.equal(keyBase([], 5), 5);
  assert.equal(acceptableKey([], { id: "e", n: 6 }, 5), true);
  assert.equal(acceptableKey([], { id: "f", n: 9 }, 5), false);
});

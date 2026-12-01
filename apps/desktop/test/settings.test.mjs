import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings, hardwareAccelerationOn } from "../main/settings.mjs";

test("a first launch has no settings file, so the setup shows; an older settings file counts as set up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-settings-"));
  const fresh = new Settings(join(dir, "none.json"));
  assert.equal((await fresh.load()).setupDone, false);
  assert.equal(fresh.get().displayName, null);

  const file = join(dir, "settings.json");
  await writeFile(file, JSON.stringify({ repos: [{ path: dir, name: "x" }] }));
  const older = new Settings(file);
  assert.equal((await older.load()).setupDone, true);

  await older.set({ displayName: "Ana", setupDone: false });
  const again = new Settings(file);
  await again.load();
  assert.deepEqual([again.get().displayName, again.get().setupDone], ["Ana", false]);
});

test("context help is off until turned on; a server path named before the switch counts as on", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-settings-"));
  const fresh = new Settings(join(dir, "fresh.json"));
  assert.equal((await fresh.load()).contextHelp, false);

  const older = join(dir, "older.json");
  await writeFile(older, JSON.stringify({ contextServerPath: join(dir, "pagefault-server") }));
  assert.equal((await new Settings(older).load()).contextHelp, true);

  const chosen = join(dir, "chosen.json");
  await writeFile(chosen, JSON.stringify({ contextHelp: false, contextServerPath: join(dir, "pagefault-server") }));
  assert.equal((await new Settings(chosen).load()).contextHelp, false);

  const plain = join(dir, "plain.json");
  await writeFile(plain, JSON.stringify({ repos: [] }));
  assert.equal((await new Settings(plain).load()).contextHelp, false);
});

test("drawing with the graphics card is on unless the settings file says false, read before the app is ready", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-settings-"));
  assert.equal(hardwareAccelerationOn(join(dir, "missing.json")), true);
  await writeFile(join(dir, "bad.json"), "{ not json");
  assert.equal(hardwareAccelerationOn(join(dir, "bad.json")), true);
  await writeFile(join(dir, "on.json"), JSON.stringify({ hardwareAcceleration: true }));
  assert.equal(hardwareAccelerationOn(join(dir, "on.json")), true);
  await writeFile(join(dir, "off.json"), JSON.stringify({ hardwareAcceleration: false }));
  assert.equal(hardwareAccelerationOn(join(dir, "off.json")), false);
  const s = new Settings(join(dir, "fresh.json"));
  await s.load();
  assert.equal(s.get().hardwareAcceleration, true);
});

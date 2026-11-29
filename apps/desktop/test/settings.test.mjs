import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings } from "../main/settings.mjs";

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

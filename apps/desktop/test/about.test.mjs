/**
 * Settings' Version row: the version this copy is, the releases page to
 * compare it with, and the licences. The links open fixed addresses
 * only; the page cannot name another.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { RELEASES_URL } from "../main/updates.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the releases and licences links take no address from the page", () => {
  const main = read("main/index.mjs");
  assert.equal(RELEASES_URL, "https://github.com/sochen-dev/sochen-board/releases");
  assert.match(main, /handle\("app:openReleases", \(\) => shell\.openExternal\(RELEASES_URL\)\)/);
  assert.match(main, /handle\("app:openLicences", async \(\) => \{/);
  // The file electron-builder puts next to the program (extraFiles), or the renderer build's own when run from source.
  assert.match(main, /join\(dirname\(process\.execPath\), "THIRD-PARTY-NOTICES\.txt"\) : join\(ROOT, "dist", "renderer", "THIRD-PARTY-NOTICES\.txt"\)/);
  const pkg = JSON.parse(read("package.json"));
  assert.ok(pkg.build.extraFiles.some((f) => f.from === "dist/renderer/THIRD-PARTY-NOTICES.txt" && f.to === "THIRD-PARTY-NOTICES.txt"));
  const preload = read("preload.cjs");
  assert.match(preload, /openReleases: call\("app:openReleases"\)/);
  assert.match(preload, /openLicences: call\("app:openLicences"\)/);
});

test("Settings shows the version with Releases and Open source licences next to it", () => {
  const page = read("renderer/src/pages/Accounts.tsx");
  const row = page.slice(page.indexOf('<Row label="Version"'), page.indexOf("</Row>", page.indexOf('<Row label="Version"')));
  assert.match(row, /state\.appVersion/);
  assert.match(row, /api\(\)\.openReleases\(\)/);
  assert.match(row, /api\(\)\.openLicences\(\)/);
  assert.match(row, />Open source licences</);
});

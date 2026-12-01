/**
 * Settings → About: the version this copy is, the releases page to
 * compare it with, and the licences. The links open fixed addresses
 * only; the page cannot name another.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { RELEASES_URL } from "../main/updates.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the state carries the app's version and the releases page", () => {
  const main = read("main/index.mjs");
  assert.match(main, /about: \{ version: app\.getVersion\(\), releasesUrl: RELEASES_URL \}/);
  assert.equal(RELEASES_URL, "https://github.com/sochen-dev/sochen-board/releases");
});

test("the releases and licences links take no address from the page", () => {
  const main = read("main/index.mjs");
  assert.match(main, /handle\("app:openReleases", \(\) => shell\.openExternal\(RELEASES_URL\)\)/);
  assert.match(main, /handle\("app:openLicences", async \(\) => \{/);
  const preload = read("preload.cjs");
  assert.match(preload, /openReleases: call\("app:openReleases"\)/);
  assert.match(preload, /openLicences: call\("app:openLicences"\)/);
});

test("Settings shows the version with a Releases button, and the licences link", () => {
  const page = read("renderer/src/pages/Accounts.tsx");
  const about = page.slice(page.indexOf("<h2>About</h2>"));
  assert.ok(about.length > 0);
  assert.match(about, /state\.about\?\.version/);
  assert.match(about, /api\(\)\.openReleases\(\)/);
  assert.match(about, /api\(\)\.openLicences\(\)/);
  assert.match(about, />Open source licences</);
});

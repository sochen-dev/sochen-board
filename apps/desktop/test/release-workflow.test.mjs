/**
 * The release workflow holds signing secrets and writes releases: what it
 * runs must not change under it, and nothing is uploaded that did not
 * start.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { READY, smokeLaunch } from "../scripts/smoke.mjs";

const workflow = (name) => readFileSync(new URL(`../../../.github/workflows/${name}`, import.meta.url), "utf8");

test("every third-party action is pinned to a commit, with its tag in a comment", () => {
  for (const name of ["ci.yml", "release.yml"]) {
    const uses = [...workflow(name).matchAll(/^\s*-?\s*uses:\s*(\S+)(.*)$/gm)].map((m) => [m[1], m[2].trim()]);
    assert.ok(uses.length > 0);
    for (const [ref, comment] of uses) {
      if (ref.startsWith("./")) continue;
      assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${name}: ${ref} is pinned by commit`);
      assert.match(comment, /^# v\d+\.\d+\.\d+$/, `${name}: ${ref} names its tag`);
    }
  }
});

test("the release is attested without a secret, and an unsigned Windows build is never silent", () => {
  const text = workflow("release.yml");
  const release = text.slice(text.indexOf("  release:\n"));
  assert.match(release, /^\s+id-token: write$/m);
  assert.match(release, /^\s+attestations: write$/m);
  assert.match(release, /uses: actions\/attest-build-provenance@[0-9a-f]{40} # v\d+\.\d+\.\d+\n\s+with:\n\s+subject-path: dist\/\*/);
  const attest = release.slice(release.indexOf("Attest build provenance"), release.indexOf("name: Dry run"));
  assert.match(attest, /startsWith\(github\.ref, 'refs\/tags\/v'\)/, "dry runs attest nothing");
  assert.match(text, /::warning::The Windows installer and portable zip in this release are UNSIGNED/);
  assert.match(text, /GITHUB_STEP_SUMMARY/);
  assert.match(release, /are not code-signed/, "the release notes carry the line");
  assert.doesNotMatch(text, /secrets\.(ATTEST|GH_PAT)/);
});

test("each build is started and seen ready before its installers are uploaded; jobs have time limits", () => {
  const text = workflow("release.yml");
  const linux = text.indexOf("Smoke test (Linux AppImage)");
  const windows = text.indexOf("Smoke test (Windows, unpacked)");
  const upload = text.indexOf("name: installers-");
  assert.ok(linux > 0 && windows > 0 && linux < upload && windows < upload);
  assert.match(text, /xvfb-run -a node apps\/desktop\/scripts\/smoke\.mjs "apps\/desktop\/release\/sochen-board-\$version-x86_64\.AppImage"/);
  assert.match(text, /node apps\/desktop\/scripts\/smoke\.mjs "apps\/desktop\/release\/win-unpacked\/Sochen Board\.exe"/);
  assert.equal([...text.matchAll(/^\s{4}timeout-minutes: \d+$/gm)].length, 2);
  assert.match(workflow("ci.yml"), /^\s{4}timeout-minutes: \d+$/m);
});

test("the smoke run uses a fresh profile, no sandbox on Linux, and waits for the ready line", () => {
  const dir = join("tmp", "smoke");
  const linux = smokeLaunch("release/sochen-board.AppImage", dir, { platform: "linux", env: { PATH: "/usr/bin", HOME: "/home/real", SHELL: "/bin/bash", VITE_DEV_SERVER_URL: "http://localhost:5199/" } });
  assert.ok(linux.args.includes("--no-sandbox"));
  assert.ok(linux.args.includes(`--user-data-dir=${join(dir, "data")}`));
  assert.equal(linux.env.HOME, join(dir, "home"));
  assert.equal(linux.env.XDG_CONFIG_HOME, join(dir, "home", ".config"));
  assert.equal(linux.env.APPIMAGE_EXTRACT_AND_RUN, "1");
  assert.equal(linux.env.VITE_DEV_SERVER_URL, "");
  assert.equal(linux.env.SHELL, undefined);
  assert.equal(linux.env.PATH, "/usr/bin");
  const win = smokeLaunch("release/win-unpacked/Sochen Board.exe", dir, { platform: "win32", env: {} });
  assert.ok(!win.args.includes("--no-sandbox"));
  assert.equal(win.env.USERPROFILE, join(dir, "home"));
  assert.match("[sochen] ready · relay http://127.0.0.1:1 · pages http://localhost:2", READY);
  const main = readFileSync(new URL("../main/index.mjs", import.meta.url), "utf8");
  assert.match(main, /log\(`ready · relay /, "the line the smoke test waits for");
});

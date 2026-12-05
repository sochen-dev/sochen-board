/**
 * The bench workflow runs on shared machines and uploads what it measured:
 * it must not run for a fork's pull request, must need no secrets, and its
 * actions must not change under it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const text = readFileSync(new URL("../../../.github/workflows/bench.yml", import.meta.url), "utf8");
const on = text.slice(text.indexOf("\non:") + 1, text.indexOf("\npermissions:"));

test("it starts by hand or on a bench/** branch, never on a pull request", () => {
  assert.match(on, /workflow_dispatch:/);
  assert.match(on, /push:\s*\n\s*branches: \["bench\/\*\*"\]/);
  assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ""), /pull_request/);
  assert.match(text, /if: \$\{\{ !github\.event\.repository\.fork \}\}/);
});

test("the inputs are before (default: the latest tag) and after (default: this commit)", () => {
  assert.match(on, /before:[\s\S]*latest v\* tag/);
  assert.match(on, /after:[\s\S]*the commit this runs on/);
  assert.match(text, /git -C after tag --list 'v\*' --sort=-v:refname/);
  assert.match(text, /ref: \$\{\{ inputs\.after \|\| github\.sha \}\}/);
});

test("it runs on Ubuntu and Windows, five rounds of five, then compares and uploads", () => {
  assert.match(text, /os: \[ubuntu-latest, windows-latest\]/);
  assert.equal([...text.matchAll(/--repeat 5 --runs 5/g)].length, 2, "before and after");
  assert.match(text, /bench -- --compare "\$RESULTS\/before" "\$RESULTS\/after"/);
  assert.match(text, /upload-artifact@/);
  assert.match(text, /name: bench-\$\{\{ matrix\.os \}\}/);
  assert.match(text, /^\s{4}timeout-minutes: \d+$/m);
});

test("every action is pinned to a commit with its tag in a comment, and no secret is read", () => {
  const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)(.*)$/gm)].map((m) => [m[1], m[2].trim()]);
  assert.ok(uses.length >= 5);
  for (const [ref, comment] of uses) {
    assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${ref} is pinned by commit`);
    assert.match(comment, /^# v\d+\.\d+\.\d+$/, `${ref} names its tag`);
  }
  assert.doesNotMatch(text, /secrets\./);
  assert.match(text, /^permissions:\n\s+contents: read$/m);
});

test("refs and scenario names from the inputs reach the shell only through env and are checked", () => {
  // No ${{ inputs.* }} inside a run: script.
  for (const block of text.split(/^\s+run: \|\n/m).slice(1)) {
    const script = block.split(/\n\s{6}- /)[0];
    assert.doesNotMatch(script, /\$\{\{\s*inputs\./);
  }
  assert.match(text, /\*\[!A-Za-z0-9\._\/-\]\*\)/);
  assert.match(text, /\*\[!a-z0-9,\]\*\)/);
});

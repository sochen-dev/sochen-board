/**
 * Which commands are validation runs, and which suite each one is: a
 * wrapper shell must not make one suite look like two, and a selector
 * must keep two suites apart.
 *
 *   pnpm --filter engine test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { commandOf, leadingValidationKind, validationKey, validationKind } from "../src/outcome.mjs";

test("validation suite keys ignore shell wrappers, including absolute Windows executables", () => {
  const direct = validationKey("npm test");
  assert.equal(validationKey("powershell -Command 'npm test'"), direct);
  assert.equal(validationKey('"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command \'npm test\''), direct);
  assert.equal(validationKey("/bin/bash -lc 'npm test'"), direct);
});

test("a command is read from each agent's shape of tool call: a string, an argv array, an ACP title", () => {
  assert.equal(commandOf({ name: "Bash", input: { command: "pnpm test" } }), "pnpm test");
  assert.equal(commandOf({ name: "shell", input: { command: ["bash", "-lc", "cargo test"] } }), "bash -lc cargo test");
  assert.equal(commandOf({ name: "execute", input: { title: "go test ./..." } }), "go test ./...");
  assert.equal(commandOf({ name: "Read", input: { path: "a.txt" } }), "");
});

test("tests and builds are separate families; a runner named inside another command is not a leading one", () => {
  assert.equal(validationKind("npx vitest run"), "test");
  assert.equal(validationKind("pnpm build"), "build");
  assert.equal(validationKind("cat README.md"), null);
  assert.equal(leadingValidationKind("pytest -q"), "test");
  assert.equal(leadingValidationKind("echo pytest"), null);
  assert.notEqual(validationKey("npm test --workspace api"), validationKey("npm test --workspace web"));
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { debugSwitchIn } from "../main/debug-switches.mjs";

test("a debugging switch on the command line is found, a plain one is not", () => {
  assert.equal(debugSwitchIn((name) => name === "remote-debugging-port"), "remote-debugging-port");
  assert.equal(debugSwitchIn((name) => name === "remote-debugging-pipe"), "remote-debugging-pipe");
  assert.equal(debugSwitchIn((name) => name === "inspect-brk"), "inspect-brk");
  assert.equal(debugSwitchIn((name) => name === "user-data-dir"), null);
  assert.equal(debugSwitchIn(() => false), null);
});

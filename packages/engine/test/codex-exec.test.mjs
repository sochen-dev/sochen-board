import { test } from "node:test";
import assert from "node:assert/strict";
import { codexTurnArgs, readableError } from "../src/drivers/codex-exec.mjs";

test("the first turn starts a thread in the task folder; later turns resume it", () => {
  assert.deepEqual(codexTurnArgs({ cwd: "C:\\work\\repo" }), [
    "exec", "--json", "-c", 'sandbox_mode="workspace-write"', "-C", "C:\\work\\repo", "-",
  ]);
  assert.deepEqual(codexTurnArgs({ threadId: "01a1", cwd: "C:\\work\\repo", model: "model-a" }), [
    "exec", "resume", "01a1", "--json", "-c", 'sandbox_mode="workspace-write"', "-m", "model-a", "-",
  ]);
});

test("read-only runs in Codex's read-only sandbox; ask and edits in workspace-write", () => {
  assert.ok(codexTurnArgs({ cwd: "/repo", permission: "read-only" }).includes('sandbox_mode="read-only"'));
  assert.ok(codexTurnArgs({ cwd: "/repo", permission: "edits" }).includes('sandbox_mode="workspace-write"'));
  assert.throws(() => codexTurnArgs({ cwd: "/repo", permission: "anything" }), /unknown permission mode/);
});

test("the prompt never goes in argv", () => {
  const args = codexTurnArgs({ cwd: "/repo" });
  assert.equal(args.at(-1), "-");
});

// The real turn.failed message Codex 0.141.0 printed when ~/.codex/config.toml
// named a model the ChatGPT plan cannot use (14 Oct 2026).
test("a plan-limited model error reads as its sentence", () => {
  const raw =
    '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'model-z\' model is not supported when using Codex with a ChatGPT account."}}';
  assert.equal(readableError(raw), "The 'model-z' model is not supported when using Codex with a ChatGPT account.");
  assert.equal(readableError("plain words"), "plain words");
});

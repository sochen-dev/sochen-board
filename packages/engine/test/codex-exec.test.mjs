import { test } from "node:test";
import assert from "node:assert/strict";
import { INBOX_TOKEN_ENV, codexTurnArgs, readableError } from "../src/drivers/codex-exec.mjs";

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

test("the inbox goes to Codex as an HTTP MCP server through its own config overrides; the token only by name", () => {
  const inbox = { url: "http://127.0.0.1:9/mcp", token: "the-task-token" };
  const args = codexTurnArgs({ cwd: "/repo", inbox });
  assert.ok(args.includes('mcp_servers.sochen_inbox.url="http://127.0.0.1:9/mcp"'));
  assert.ok(args.includes(`mcp_servers.sochen_inbox.bearer_token_env_var="${INBOX_TOKEN_ENV}"`));
  assert.ok(!args.join(" ").includes("the-task-token"), "the token is never in argv");
  assert.ok(codexTurnArgs({ threadId: "01a1", cwd: "/repo", inbox }).includes('mcp_servers.sochen_inbox.url="http://127.0.0.1:9/mcp"'), "every turn, resumed ones too");
  assert.ok(!codexTurnArgs({ cwd: "/repo" }).join(" ").includes("mcp_servers"));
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

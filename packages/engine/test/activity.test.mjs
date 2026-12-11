import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { doing, shortCommand, toolAction } from "../src/activity.mjs";
import { TranscriptBuilder } from "../src/acp-doc.mjs";
import { ClaudeStreamBuilder } from "../src/claude-stream.mjs";
import { CodexExecBuilder } from "../src/codex-exec-doc.mjs";

const cwd = join(process.platform === "win32" ? "C:\\" : "/", "work", "wt", "abc");
const inside = (...parts) => join(cwd, ...parts);

test("Claude Code's tools read as plain verbs, with files named from the task's folder", () => {
  const cases = [
    ["TodoWrite", { todos: [] }, "updating its plan", "updated its plan"],
    ["Read", { file_path: inside("src", "total.mjs") }, "reading src/total.mjs", "read src/total.mjs"],
    ["Edit", { file_path: inside("src", "total.mjs"), old_string: "a", new_string: "b" }, "editing src/total.mjs", "edited src/total.mjs"],
    ["MultiEdit", { file_path: inside("src", "cart.mjs"), edits: [] }, "editing src/cart.mjs", "edited src/cart.mjs"],
    ["Write", { file_path: inside("test", "cart.test.mjs") }, "writing test/cart.test.mjs", "wrote test/cart.test.mjs"],
    ["Bash", { command: "npm test" }, "running npm test", "ran npm test"],
    ["Grep", { pattern: "total" }, "searching the code", "searched the code"],
    ["Glob", { pattern: "**/*.mjs" }, "looking for files", "looked for files"],
    ["WebFetch", { url: "https://nodejs.org/api/test.html" }, "reading nodejs.org", "read nodejs.org"],
    ["WebSearch", { query: "node test runner" }, "searching the web", "searched the web"],
    ["Task", { description: "look around" }, "working with a helper agent", "worked with a helper agent"],
  ];
  for (const [name, input, now, past] of cases) {
    const action = toolAction(name, input, { cwd });
    assert.equal(action.now, now, name);
    assert.equal(action.past, past, name);
  }
});

test("a file outside the task's folder keeps its full path, and a missing one is plain", () => {
  const outside = join(process.platform === "win32" ? "C:\\" : "/", "etc", "hosts");
  assert.equal(doing("Read", { file_path: outside }, { cwd }), `reading ${outside}`);
  assert.equal(doing("Read", {}, { cwd }), "reading files");
  assert.equal(doing("Edit", { files: 2 }), "editing 2 files");
});

test("ACP tool kinds read as plain verbs", () => {
  assert.equal(doing("read", { file_path: inside("a.mjs") }, { cwd }), "reading a.mjs");
  assert.equal(doing("edit", { file_path: inside("a.mjs") }, { cwd }), "editing a.mjs");
  assert.equal(doing("delete", { file_path: inside("old.mjs") }, { cwd }), "deleting old.mjs");
  assert.equal(doing("move", {}), "moving files");
  assert.equal(doing("search", { title: "grep total" }), "searching the code");
  assert.equal(doing("execute", { command: "pnpm test" }), "running pnpm test");
  assert.equal(doing("fetch", { url: "https://example.org/docs" }), "reading example.org");
  assert.equal(doing("think", {}), "thinking");
});

test("tools it does not know are only working, never their names", () => {
  for (const name of ["SlashCommand", "other", "tool", "switch_mode", "", null, undefined, "FrobnicateEverything"]) {
    assert.equal(doing(name, {}), "working", String(name));
    assert.equal(toolAction(name, {}).past, "used a tool", String(name));
  }
});

test("connected tool servers are named by their server, not the tool", () => {
  assert.equal(doing("mcp__github__create_issue", {}), "using github");
  assert.equal(doing("mcp__issue_tracker__list", {}), "using issue tracker");
  assert.equal(doing("linear.list_issues", {}), "using linear");
});

test("commands lose their shell wrapper and stay short", () => {
  assert.equal(shortCommand("/bin/bash -lc 'npm test'"), "npm test");
  assert.equal(shortCommand('"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command \'node --test\''), "node --test");
  assert.equal(shortCommand("npm run build\nnpm test"), "npm run build");
  assert.ok(shortCommand(`node ${"x".repeat(200)}`).length <= 48);
});

test("every driver's live activity uses the same words", () => {
  const claude = new ClaudeStreamBuilder({ cwd });
  claude.feed("c2a", { type: "user", message: { role: "user", content: [{ type: "text", text: "go" }] } });
  claude.feed("a2c", { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "TodoWrite", input: { todos: [{ content: "Read", status: "pending" }] } }] } });
  assert.equal(claude.activity.text, "updating its plan");
  claude.feed("a2c", { type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Read", input: { file_path: inside("src", "total.mjs") } }] } });
  assert.equal(claude.activity.text, "reading src/total.mjs");

  const codex = new CodexExecBuilder();
  codex.feed("c2a", { type: "prompt", text: "go" }, "2026-10-14T09:00:00.000Z");
  codex.feed("a2c", { type: "item.started", item: { id: "i1", type: "command_execution", command: "/bin/bash -lc 'npm test'", status: "in_progress" } }, "2026-10-14T09:00:01.000Z");
  assert.equal(codex.activity.text, "running npm test");
  codex.feed("a2c", { type: "item.completed", item: { id: "i2", type: "file_change", changes: [{ path: "a.mjs", kind: "update" }, { path: "b.mjs", kind: "update" }], status: "completed" } }, "2026-10-14T09:00:02.000Z");
  assert.equal(codex.activity.text, "editing 2 files");

  const acp = new TranscriptBuilder();
  acp.feed("c2a", { jsonrpc: "2.0", id: 1, method: "session/prompt", params: { prompt: [{ type: "text", text: "go" }] } }, "2026-10-14T09:00:00.000Z");
  acp.feed("a2c", { jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "c1", kind: "execute", title: "Bash", status: "in_progress", rawInput: { command: "cargo test" } } } }, "2026-10-14T09:00:01.000Z");
  assert.equal(acp.activity.text, "running cargo test");
});

test("the board's own browser tools say which site, never just the server's name", () => {
  assert.deepEqual(toolAction("mcp__sochen-inbox__browser_open", { url: "https://sochen.dev/tools" }), { group: "web", now: "opening sochen.dev", past: "opened sochen.dev" });
  assert.equal(toolAction("sochen-inbox.browser_read", { tab: 1 }).past, "read a page");
  assert.equal(toolAction("ToolSearch", { query: "browser" }).past, "looked up its tools");
  // Another server's tool is still told by its server.
  assert.equal(toolAction("mcp__github__create_issue", {}).past, "used github");
});

test("the helper tools are told as a helper being started, waited on and read", () => {
  assert.deepEqual(toolAction("mcp__sochen-inbox__start_helper", { agent: "codex" }), { group: "helper", now: "starting a Codex helper", past: "started a Codex helper" });
  assert.equal(toolAction("sochen-inbox.helper_result", { helper: "task:a1", wait_seconds: 30 }).now, "waiting on a helper");
  assert.equal(toolAction("sochen-inbox.helper_result", { helper: "task:a1" }).past, "read a helper's result");
  // Codex names a tool after its config key: sochen_inbox (drivers/codex-exec.mjs).
  assert.equal(toolAction("sochen_inbox.show_ui", { ui: "root = Card(\"x\", [])", text: "x" }).past, "showed you a card");
  assert.equal(toolAction("mcp__sochen-inbox__ask_person", { question: "Which?", form: "root = Form([])" }).now, "asking you, with a form");
  assert.equal(toolAction("mcp__sochen-inbox__ask_person", { question: "Which?" }).past, "asked you");
  assert.equal(toolAction("mcp__sochen-inbox__stop_helper", {}).now, "stopping a helper");
});

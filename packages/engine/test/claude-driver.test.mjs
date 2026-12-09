/**
 * The native Claude Code driver: stream-json in, stream-json out, and
 * permissions relayed through the fleet. Driven against a fake `claude`
 * so it costs nothing; the real binary is checked by hand.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fleet } from "../src/fleet.mjs";
import { attention } from "../src/attention.mjs";
import { ClaudeStreamBuilder } from "../src/claude-stream.mjs";
import { claudePermissionArgs, userMemoryExcludes } from "../src/drivers/claude.mjs";

process.env.SOCHEN_CLAUDE = `node ${join(import.meta.dirname, "fake-claude-stream.mjs")}`;

const fleets = [];
after(async () => {
  for (const f of fleets) await f.closeAll();
});

const until = (fn, ms = 8000) =>
  new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const v = fn();
      if (v) return resolve(v);
      if (Date.now() - t0 > ms) return reject(new Error("timed out waiting"));
      setTimeout(tick, 20);
    };
    tick();
  });

async function one(name = "native") {
  const dir = await mkdtemp(join(tmpdir(), "sochen-claude-"));
  const fleet = new Fleet({ record: true, recordDir: dir });
  fleets.push(fleet);
  const snap = fleet.launch({ agent: "claude", cwd: process.cwd(), name });
  const s = fleet.get(snap.id);
  await until(() => s.status === "idle");
  return { fleet, s, dir };
}

test("builder: stream-json becomes cells with tools paired and a stop reason", () => {
  const b = new ClaudeStreamBuilder();
  b.feed("c2a", { type: "user", message: { role: "user", content: [{ type: "text", text: "run the tests" }] } });
  b.feed("a2c", { type: "system", subtype: "init", model: "claude-x", session_id: "s1" });
  b.feed("a2c", { type: "assistant", message: { content: [{ type: "text", text: "Sure." }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } }], usage: { output_tokens: 5 } } });
  b.feed("a2c", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "9 passed" }] } });
  b.feed("a2c", { type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01 });

  assert.equal(b.cells.length, 1);
  assert.equal(b.cells[0].prompt, "run the tests");
  assert.equal(b.cells[0].stopReason, "end_turn");
  const tool = b.cells[0].parts.find((p) => p.kind === "tool").tool;
  assert.equal(tool.name, "Bash");
  assert.equal(tool.input.title, "pnpm test");
  assert.equal(tool.result, "9 passed");
  assert.equal(tool.status, "completed");
  assert.equal(b.model, "claude-x");
  assert.equal(b.totalOutputTokens, 5);
  assert.equal(b.costUsd, 0.01);
});

test("with the person's settings off, their own CLAUDE.md and rules are excluded, wherever the config lives", () => {
  assert.deepEqual(userMemoryExcludes({ CLAUDE_CONFIG_DIR: "D:\\cfg\\claude\\" }), ["D:/cfg/claude/CLAUDE.md", "D:/cfg/claude/rules/**"]);
  const own = userMemoryExcludes({});
  assert.match(own[0], /\/\.claude\/CLAUDE\.md$/);
  assert.ok(!own[0].includes("\\"), "forward slashes only");
});

test("the native driver boots, runs a turn, and reads evidence from Claude Code's own tool names", async () => {
  const { s } = await one();
  assert.equal(s.snapshot().driver, "claude");
  assert.equal(s.snapshot().agentLabel, "Claude Code");

  s.prompt("edit the ack then run tests");
  assert.equal(s.status, "working");
  await until(() => s.status === "done");

  assert.equal(s.stopReason, "end_turn");
  assert.equal(s.evidence.testsPassed, 1);
  assert.equal(s.evidence.edited, 1, "an Edit with old_string counts as an edited file");
  const doc = s.doc();
  const edit = doc.cells[0].parts.find((p) => p.kind === "tool" && p.tool.name === "Edit").tool;
  assert.equal(edit.input.old_string, "ack(job)");
  assert.match(doc.meta.agent, /Claude Code · fake-model-1 · native/);
  assert.equal(attention(s.snapshot()).tier, 1);
});

test("red tests from a Bash tool_result put the session at the top", async () => {
  const { s } = await one();
  s.prompt("make it fail");
  await until(() => s.status === "done");
  assert.equal(s.evidence.testsFailed, 1);
  assert.equal(attention(s.snapshot()).tier, 0);
});

test("a permission asked through the relay blocks the session until answered", async () => {
  const { s } = await one();
  s.prompt("slow one");
  await until(() => s.status === "working");

  const requestId = s.ask({ tool_name: "Write", input: { file_path: ".env", content: "X=1" }, tool_use_id: "toolu_p1" });
  assert.equal(requestId, "toolu_p1");
  assert.equal(s.status, "blocked");
  assert.equal(s.pendingPermission.toolCall.title, "Write .env");
  assert.equal(s.pendingPermission.toolCall.kind, "edit");
  assert.deepEqual(s.decision(requestId), { decided: false, allow: false });
  assert.equal(attention(s.snapshot()).tier, 0);

  s.answerPermission("allow_once");
  assert.equal(s.status, "working");
  assert.deepEqual(s.decision(requestId), { decided: true, allow: true });

  await until(() => s.status === "done");
});

test("denying is recorded as a decision, and an unknown request is denied", async () => {
  const { s } = await one();
  s.prompt("slow again");
  await until(() => s.status === "working");
  const requestId = s.ask({ tool_name: "Bash", input: { command: "rm -rf build" } });
  assert.equal(s.pendingPermission.toolCall.kind, "execute");
  s.answerPermission("reject_once");
  assert.deepEqual(s.decision(requestId), { decided: true, allow: false });
  assert.deepEqual(s.decision("never-asked"), { decided: true, allow: false });
  await until(() => s.status === "done");
});

test("the recording replays into the same document through the claude builder", async () => {
  const { s, dir } = await one();
  s.prompt("edit then test");
  await until(() => s.status === "done");
  await new Promise((r) => setTimeout(r, 250));

  const files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
  assert.equal(files.length, 1);
  const lines = (await readFile(join(dir, files[0]), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].driver, "claude");
  assert.equal(lines[0].agent, "Claude Code");

  const b = new ClaudeStreamBuilder();
  for (const l of lines.slice(1)) b.feed(l.dir, l.msg, l.t);
  const live = s.doc().cells;
  assert.equal(b.cells.length, live.length);
  assert.equal(b.cells[0].parts.length, live[0].parts.length);
  assert.equal(b.cells[0].stopReason, "end_turn");
});

test("permission modes map onto Claude Code's own, and ask adds nothing", () => {
  assert.deepEqual(claudePermissionArgs("read-only"), ["--permission-mode", "plan"]);
  assert.deepEqual(claudePermissionArgs("edits"), ["--permission-mode", "acceptEdits"]);
  assert.deepEqual(claudePermissionArgs("ask"), []);
  assert.deepEqual(claudePermissionArgs(), []);
  assert.throws(() => claudePermissionArgs("everything"), /unknown permission mode/);
});

test("a session starts in the permission mode asked for, and resumes the session it is given", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-claude-"));
  const fleet = new Fleet({ record: false, recordDir: dir });
  fleets.push(fleet);
  const snap = fleet.launch({ agent: "claude", cwd: process.cwd(), name: "resumed", permission: "read-only", resume: "sess-from-before", verify: false });
  const s = fleet.get(snap.id);
  await until(() => s.status === "idle");
  s.prompt("show your flags");
  await until(() => s.status === "done");
  assert.equal(s.sessionId, "sess-from-before");
  assert.match(s.snapshot().lastReply, /--permission-mode plan/);
  assert.match(s.snapshot().lastReply, /--resume sess-from-before/);
});

test("a model picked for the task goes to Claude Code as --model, and shows on the task", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-claude-"));
  const fleet = new Fleet({ record: false, recordDir: dir });
  fleets.push(fleet);
  const snap = fleet.launch({ agent: "claude", cwd: process.cwd(), name: "picked", model: "model-from-the-form", permission: "edits", verify: false });
  const s = fleet.get(snap.id);
  await until(() => s.status === "idle");
  s.prompt("show your flags");
  await until(() => s.status === "done");
  assert.match(s.snapshot().lastReply, /--model model-from-the-form/);
  assert.equal(s.snapshot().permission, "edits");
});

test("a task gets the inbox as an HTTP MCP server with its own token; its tools need no prompt; a workflow step gets none", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-claude-"));
  const opened = [];
  const closed = [];
  const mcp = {
    open: (id) => (opened.push(id), { url: "http://127.0.0.1:9/mcp", token: `token-for-${id}` }),
    close: (id) => closed.push(id),
  };
  const fleet = new Fleet({ record: false, recordDir: dir, defaults: { mcp } });
  fleets.push(fleet);
  const snap = fleet.launch({ agent: "claude", cwd: process.cwd(), name: "inbox", verify: false, by: "person" });
  const s = fleet.get(snap.id);
  await until(() => s.status === "idle");
  s.prompt("show your flags");
  await until(() => s.status === "done");
  const flags = s.snapshot().lastReply;
  assert.match(flags, /--allowedTools mcp__sochen-inbox__send_message,mcp__sochen-inbox__list_inbox,mcp__sochen-inbox__ask_person/);
  const file = /--mcp-config (\S+)/.exec(flags)[1];
  const config = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(config.mcpServers["sochen-inbox"], { type: "http", url: "http://127.0.0.1:9/mcp", headers: { Authorization: `Bearer token-for-${snap.id}` } });
  assert.equal(s.snapshot().inboxTools, true);
  assert.deepEqual(opened, [snap.id]);
  fleet.close(snap.id);
  assert.deepEqual(closed, [snap.id], "the token goes when the task does");

  const step = fleet.launch({ agent: "claude", cwd: dir, name: "a step", verify: false, by: "workflow", step: { runId: "r1", workflow: "w", step: "build", index: 0, total: 1, repo: dir } });
  const t = fleet.get(step.id);
  await until(() => t.status === "idle");
  t.prompt("show your flags");
  await until(() => t.status === "done");
  assert.doesNotMatch(t.snapshot().lastReply, /sochen-inbox|--allowedTools/);
  assert.equal(t.snapshot().inboxTools, false);
  assert.deepEqual(opened, [snap.id]);
});

test("a task's inbox token is revoked when its agent exits, not only when the task is closed; once", async () => {
  const closed = [];
  const mcp = { open: (id) => ({ url: "http://127.0.0.1:9/mcp", token: `token-for-${id}` }), close: (id) => closed.push(id) };
  const fleet = new Fleet({ record: false, defaults: { mcp } });
  fleets.push(fleet);
  const s = fleet.get(fleet.launch({ agent: "claude", cwd: process.cwd(), name: "short-lived", verify: false, by: "person" }).id);
  await until(() => s.status === "idle");
  s.prompt("crash-now");
  await until(() => s.status === "error" || s.status === "exited");
  assert.deepEqual(closed, [s.id], "gone with the agent, while the task is still on the board");
  assert.ok(fleet.get(s.id));
  fleet.close(s.id);
  assert.deepEqual(closed, [s.id], "not twice");
});

test("Claude Code's to-do list is the turn's plan", () => {
  const b = new ClaudeStreamBuilder();
  b.feed("c2a", { type: "user", message: { content: [{ type: "text", text: "fix it" }] } });
  b.feed("a2c", {
    type: "assistant",
    message: {
      content: [{ type: "tool_use", id: "t1", name: "TodoWrite", input: { todos: [{ content: "Read the test", status: "completed" }, { content: "Fix the wait", status: "in_progress" }, { nope: 1 }] } }],
    },
  });
  assert.deepEqual(b.plan, [
    { content: "Read the test", status: "completed" },
    { content: "Fix the wait", status: "in_progress" },
  ]);
});

test("an ACP agent refuses a permission mode it cannot keep", () => {
  const fleet = new Fleet({ record: false });
  const agent = `node ${join(import.meta.dirname, "fake-acp-agent.mjs")}`;
  assert.throws(() => fleet.launch({ agent, cwd: process.cwd(), permission: "edits" }), /only runs with permission "ask"/);
  assert.equal(fleet.list().length, 0);
});

test("holdAsk: a task that edits freely asks for one turn, confirmed before anything is sent, then goes back", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-claude-"));
  const fleet = new Fleet({ record: true, recordDir: dir });
  fleets.push(fleet);
  const s = fleet.get(fleet.launch({ agent: "claude", cwd: process.cwd(), name: "hold", permission: "edits" }).id);
  await until(() => s.status === "idle");
  const modeNow = async () => {
    const turns = s.turns;
    s.prompt("modes");
    await until(() => s.turns > turns && s.status !== "working" && s.status !== "checking");
    return /mode: (\S+)/.exec(s.snapshot().lastReply)?.[1];
  };
  assert.equal(await modeNow(), "acceptEdits");
  await s.holdAsk();
  assert.equal(await modeNow(), "default");
  // The held turn is over: back to what the task was started with.
  assert.equal(await modeNow(), "acceptEdits");
  // While a turn runs it cannot be held.
  s.prompt("slow");
  await assert.rejects(s.holdAsk(), /wait for the agent to finish/);
});

test("a task that may be handed a tab starts in Claude Code's default mode and with its own memory off; the same task started by anything else does not", async () => {
  assert.deepEqual(claudePermissionArgs("ask", { handover: true }), ["--permission-mode", "default"]);
  assert.deepEqual(claudePermissionArgs("read-only", { handover: true }), ["--permission-mode", "plan"]);
  assert.deepEqual(claudePermissionArgs("edits", { handover: true }), ["--permission-mode", "acceptEdits"]);
  assert.deepEqual(claudePermissionArgs("ask"), []);
  const dir = await mkdtemp(join(tmpdir(), "sochen-claude-"));
  const mcp = { open: (id, o) => ({ url: "http://127.0.0.1:9/mcp", token: `token-for-${id}`, browser: o.by === "person" }), close: () => {} };
  const fleet = new Fleet({ record: false, recordDir: dir, defaults: { mcp } });
  fleets.push(fleet);
  const flagsOf = async (opts) => {
    const snap = fleet.launch({ agent: "claude", cwd: process.cwd(), verify: false, ...opts });
    const s = fleet.get(snap.id);
    await until(() => s.status === "idle");
    s.prompt("show your flags, memory env");
    await until(() => s.status === "done");
    return s.snapshot().lastReply;
  };
  const eligible = await flagsOf({ name: "eligible", by: "person", permission: "ask" });
  assert.match(eligible, /--permission-mode default/);
  assert.match(eligible, /memory env: 1/);
  const settingsFile = /--settings (\S+)/.exec(eligible)[1];
  assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).autoMemoryEnabled, false);
  assert.match(await flagsOf({ name: "plan", by: "person", permission: "read-only" }), /--permission-mode plan/);
  const edits = await flagsOf({ name: "edits", by: "person", permission: "edits" });
  assert.doesNotMatch(edits, /--permission-mode default/);
  assert.match(edits, /memory env: unset/);
  const other = await flagsOf({ name: "other", by: "schedule", permission: "ask" });
  assert.doesNotMatch(other, /--permission-mode/);
  assert.match(other, /memory env: unset/);
});

/**
 * A task that read a tab the person handed over is marked, and stays so until it is closed:
 * nothing is sent to it on its own, its mode never goes up, and its words stay out of the context server.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession, Fleet } from "../src/fleet.mjs";

function sessionWith() {
  const s = new AgentSession({ id: "m1", name: "m", agent: "opencode", cwd: ".", record: false, verify: false });
  const sent = [];
  s.driver = {
    sessionId: null,
    start: async () => {},
    prompt: async (text) => (sent.push(text), { stopReason: "end_turn" }),
    ask: () => "driver-id",
    cancel: () => {},
    close: () => {},
  };
  s.status = "idle";
  return { s, sent };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

test("a marked task takes the person's words and nothing on its own", async () => {
  const { s, sent } = sessionWith();
  s.mark("test");
  assert.equal(s.snapshot().marked, true);
  assert.throws(() => s.prompt("go on", { by: "queue" }), /nothing is sent to it on its own/);
  assert.throws(() => s.prompt("go on", { by: "unnamed" }), /on its own/);
  s.prompt("fix it", { by: "person" });
  await settle();
  assert.deepEqual(sent, ["fix it"]);
});

test("a marked task's queue is held, whatever the tests say, and a limit never resumes it", async () => {
  const { s, sent } = sessionWith();
  s.mark();
  s.queue.push("the next step");
  assert.equal(s.gate().open, false);
  assert.match(s.gate().reason, /handed over/);
  s.prompt("first");
  await settle();
  await settle();
  assert.deepEqual(sent, ["first"], "the queued step did not go out");
  assert.ok(s.held);
  s.held = { limit: true, reason: "limit", until: new Date(Date.now() - 1000).toISOString() };
  s.status = "done";
  assert.equal(s.resumeAfterLimit({ force: true }), false);
  assert.equal(s.deferForLimit("later"), false);
});

test("a marked task cannot be moved to another agent, and cannot leave plan mode", async () => {
  const { s } = sessionWith();
  s.mark();
  await assert.rejects(() => s.switchAgent("codex", { permission: "read-only" }), /stays on its own agent and mode/);
  const id = s.ask({ tool_name: "ExitPlanMode", input: {} });
  assert.match(id, /^refused-/);
  assert.equal(s.decision(id) !== undefined, true);
  assert.equal(s.ask({ tool_name: "Bash", input: { command: "ls" } }), "driver-id", "everything else asks the person as before");
});

test("page text of a marked task is never given to the context server", async () => {
  const seen = [];
  const { s } = sessionWith();
  s.context = { see: (cell) => seen.push(cell), summary: async () => "a summary", flush: () => {}, start: () => {} };
  s.onFrame("a2c", { type: "noop" });
  const before = seen.length;
  assert.ok(before >= 1);
  s.mark();
  s.onFrame("a2c", { type: "noop" });
  assert.equal(seen.length, before, "nothing after the mark");
  assert.equal(await s.contextAfterCompaction(), null);
});

test("the mark is set once and has no way off", () => {
  const { s } = sessionWith();
  const first = s.mark("one");
  assert.equal(s.mark("two"), first);
  assert.equal(typeof s.unmark, "undefined");
});

test("the fleet tells the mcp opener who the task is and its mode", async () => {
  process.env.SOCHEN_CLAUDE = `node ${join(import.meta.dirname, "fake-claude-stream.mjs")}`;
  const opened = [];
  const fleet = new Fleet({ record: false });
  fleet.defaults.mcp = { open: (_id, opts) => (opened.push(opts), null), close() {} };
  try {
    const snap = fleet.launch({ agent: "claude", cwd: tmpdir(), name: "x", verify: false, by: "person", permission: "read-only" });
    assert.deepEqual(opened[0], { by: "person", agent: "claude", permission: "read-only" });
    // Let the agent come up before it is closed, so nothing is left running.
    for (let i = 0; i < 200 && fleet.get(snap.id).status === "starting"; i++) await new Promise((r) => setTimeout(r, 20));
  } finally {
    fleet.limits.close();
    await fleet.closeAll();
  }
});

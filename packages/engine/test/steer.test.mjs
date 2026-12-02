/**
 * Steering a running turn: "Send now" (into the turn, where the agent
 * takes input mid-turn) and "Stop and send" (end the turn, keep the
 * session, send the message as the next prompt). Against the fake agents:
 * Claude Code takes both, Codex and ACP agents only Stop and send.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fleet, steeringOf } from "../src/fleet.mjs";
import { ClaudeStreamBuilder } from "../src/claude-stream.mjs";
import { TranscriptBuilder } from "../src/acp-doc.mjs";
import { CodexExecBuilder } from "../src/codex-exec-doc.mjs";

process.env.SOCHEN_CLAUDE = `node ${join(import.meta.dirname, "fake-claude-stream.mjs")}`;
process.env.SOCHEN_CODEX = `node ${join(import.meta.dirname, "fake-codex-exec.mjs")}`;
const ACP = `node ${join(import.meta.dirname, "fake-acp-agent.mjs")}`;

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

async function start(agent) {
  const dir = await mkdtemp(join(tmpdir(), "sochen-steer-"));
  const fleet = new Fleet({ record: true, recordDir: dir });
  fleets.push(fleet);
  const s = fleet.get(fleet.launch({ agent, cwd: dir, name: "steer", verify: false, by: "person" }).id);
  const events = [];
  s.on("event", (e) => events.push(e));
  await until(() => s.status === "idle");
  return { fleet, s, dir, events };
}

const tools = (cell, name) => cell.parts.filter((p) => p.kind === "tool" && (!name || p.tool.input?.command === name));
// Recordings are written in batches: flush before reading, or a slow machine reads the file short.
const replay = async (dir, s, builder) => {
  await s.recorder?.flush();
  const id = s.id;
  const lines = (await readFile(join(dir, `${id}.jsonl`), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  for (const l of lines.slice(1)) builder.feed(l.dir, l.msg, l.t);
  return builder;
};

test("each driver says how a running turn can be steered", () => {
  assert.deepEqual(
    { ...steeringOf({ steering: { now: true, stop: true }, steer() {} }, "claude"), hint: undefined },
    { now: true, stop: true, hint: undefined },
  );
  assert.equal(steeringOf({ steering: { now: false, stop: true } }, "codex-exec").now, false);
  assert.match(steeringOf({ steering: { now: false, stop: true } }, "codex-exec").hint, /one prompt per run/);
  assert.match(steeringOf({ steering: { now: false, stop: true } }, "acp").hint, /nothing mid-turn/);
  // Claiming "now" without a way to send it does not count.
  assert.equal(steeringOf({ steering: { now: true, stop: false } }, "claude").now, false);
  assert.deepEqual(steeringOf({}, "acp"), { now: false, stop: false, hint: null });
});

test("Claude Code: Send now is taken into the turn under way, after the step it is on", async () => {
  const { s, dir, events } = await start("claude");
  assert.deepEqual([s.snapshot().steer.now, s.snapshot().steer.stop], [true, true]);
  s.prompt("do it in steps");
  await until(() => tools(s.builder.current).length >= 1);
  assert.deepEqual(s.steer("use tabs, not spaces", { how: "now" }), { sent: "mid-turn" });
  await until(() => s.status === "done");

  // One turn: the message is a part of it, marked, and the agent took it.
  assert.equal(s.builder.cells.length, 1);
  const cell = s.builder.cells[0];
  const steer = cell.parts.find((p) => p.kind === "steer");
  assert.equal(steer.text, "use tabs, not spaces");
  assert.match(cell.parts.filter((p) => p.kind === "text").at(-1).text, /Heard: use tabs, not spaces/);
  assert.equal(cell.stopReason, "end_turn");
  assert.deepEqual(events.filter((e) => e.type === "steer"), [{ type: "steer", how: "mid-turn", prompt: "use tabs, not spaces" }]);
  assert.equal(events.filter((e) => e.type === "turn").length, 1);

  // The recording replays into the same thread.
  const again = await replay(dir, s, new ClaudeStreamBuilder());
  assert.equal(again.cells.length, 1);
  assert.equal(again.cells[0].parts.find((p) => p.kind === "steer").text, "use tabs, not spaces");
});

test("Claude Code: a message too late for the turn keeps it open until the turn it starts has ended", async () => {
  const { s, events } = await start("claude");
  s.prompt("late steps");
  await until(() => tools(s.builder.current).length >= 1);
  s.steer("and the docs too", { how: "now" });
  await until(() => events.some((e) => e.type === "turn"));
  // Both runs of the agent are in the turn that ended: the evidence gate read them all.
  assert.equal(tools(s.builder.current, "pnpm test").length, 2);
  assert.equal(events.filter((e) => e.type === "turn").length, 1);
  assert.equal(s.stopReason, "end_turn");
});

test("Claude Code: Stop and send interrupts, keeps the session, and sends the message next; nothing queued runs", async () => {
  const { s, dir, events } = await start("claude");
  s.prompt("do it in steps");
  s.enqueue("then write the changelog");
  await until(() => tools(s.builder.current).length >= 1);
  assert.deepEqual(s.steer("stop, use the other file", { how: "stop" }), { sent: "after-stop" });
  assert.equal(s.snapshot().stopping, true);
  await until(() => s.builder.cells.length >= 2);

  // The stopped turn: cancelled, not green, no queued step.
  assert.equal(s.builder.cells[0].stopReason, "cancelled");
  const turn = events.find((e) => e.type === "turn");
  assert.equal(turn.stopReason, "cancelled");
  assert.equal(turn.steered, true);
  assert.equal(events.some((e) => e.type === "queue-sent"), false);
  // The message is the next turn's prompt, marked, in the same session.
  assert.equal(s.builder.cells[1].prompt, "stop, use the other file");
  assert.equal(s.builder.cells[1].steer, "after-stop");
  assert.ok(events.some((e) => e.type === "steer" && e.how === "after-stop" && e.prompt === "stop, use the other file"));
  assert.equal(s.sessionId, "fake-claude-session");
  assert.equal(s.snapshot().stopping, false);

  // That turn is judged on its own; green, so the queued step goes after it.
  await until(() => s.builder.cells.length >= 3);
  assert.equal(s.builder.cells[2].prompt, "then write the changelog");

  const again = await replay(dir, s, new ClaudeStreamBuilder());
  assert.equal(again.cells[1].steer, "after-stop");
});

test("a stopped turn that is not followed by a message holds the queue, as before", async () => {
  const { s, events } = await start("claude");
  s.prompt("do it in steps");
  s.enqueue("next step");
  await until(() => tools(s.builder.current).length >= 1);
  s.interrupt();
  await until(() => s.status === "done");
  assert.equal(s.stopReason, "cancelled");
  assert.match(s.held.reason, /stopped/);
  assert.equal(events.some((e) => e.type === "queue-sent"), false);
});

test("steering is refused when nothing runs, with an empty message, or in a way the agent lacks", async () => {
  const { s } = await start("claude");
  assert.throws(() => s.steer("hello", { how: "now" }), /no turn is running/);
  s.prompt("do it in steps");
  assert.throws(() => s.steer("   ", { how: "now" }), /a prompt is required/);
  assert.throws(() => s.steer("x", { how: "sideways" }), /unknown way/);
  await until(() => s.status === "done");
});

test("Stop (for good) drops a message waiting on Stop and send", async () => {
  const { s, events } = await start("claude");
  s.prompt("do it slow");
  await until(() => s.builder.current?.parts.length >= 1);
  s.steer("never mind", { how: "stop" });
  s.cancel();
  await until(() => s.status === "done");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(s.builder.cells.length, 1);
  assert.equal(events.some((e) => e.type === "steer"), false);
});

test("Codex: no Send now; Stop and send ends the run and resumes the thread with the message", async () => {
  const { s, dir, events } = await start("codex");
  assert.deepEqual([s.snapshot().steer.now, s.snapshot().steer.stop], [false, true]);
  s.prompt("slow start");
  await until(() => s.sessionId === "thread-fake-1");
  assert.throws(() => s.steer("now please", { how: "now" }), /takes no message mid-turn/);
  s.steer("go on with the tests", { how: "stop" });
  await until(() => s.builder.cells.length >= 2 && s.status === "done");
  assert.equal(s.builder.cells[0].stopReason, "cancelled");
  assert.equal(events.find((e) => e.type === "turn").stopReason, "cancelled");
  assert.equal(s.builder.cells[1].steer, "after-stop");
  assert.match(s.snapshot().lastReply, /^thread-fake-1 \(resumed\): go on with the tests$/);
  const again = await replay(dir, s, new CodexExecBuilder());
  assert.equal(again.cells[1].steer, "after-stop");
});

test("ACP: no Send now; Stop and send is session/cancel, then session/prompt", async () => {
  const { s, dir, events } = await start(ACP);
  assert.deepEqual([s.snapshot().steer.now, s.snapshot().steer.stop], [false, true]);
  s.prompt("slow work");
  await until(() => s.builder.current?.parts.length >= 1);
  assert.throws(() => s.steer("now", { how: "now" }), /takes no message mid-turn/);
  s.steer("do the small part first", { how: "stop" });
  await until(() => s.builder.cells.length >= 2 && s.status === "done");
  assert.equal(s.builder.cells[0].stopReason, "cancelled");
  assert.equal(events.find((e) => e.type === "turn").stopReason, "cancelled");
  assert.equal(s.builder.cells[1].prompt, "do the small part first");
  assert.equal(s.builder.cells[1].steer, "after-stop");
  const again = await replay(dir, s, new TranscriptBuilder());
  assert.equal(again.cells[1].steer, "after-stop");
});

// ── Send now, then a stop before the agent took the message ─────────

const texts = (cell) => cell.parts.filter((p) => p.kind === "text").map((p) => p.text);

test("Claude Code: a message sent mid-turn and not taken when the turn is stopped is not sent: it comes back, marked", async () => {
  const { s, dir, events } = await start("claude");
  s.prompt("do it in steps");
  await until(() => tools(s.builder.current).length >= 1);
  s.steer("use tabs, not spaces", { how: "now" });
  s.interrupt(); // before the step under way ends, so before the agent takes it
  await until(() => events.some((e) => e.type === "steer-returned"));
  await until(() => s.status === "done");
  assert.deepEqual(events.find((e) => e.type === "steer-returned").prompts, ["use tabs, not spaces"]);
  assert.deepEqual(s.snapshot().returned.texts, ["use tabs, not spaces"]);
  const part = s.builder.cells[0].parts.find((p) => p.kind === "steer");
  assert.equal(part.unsent, true);
  assert.equal(s.builder.cells.length, 1);
  assert.equal(s.stopReason, "cancelled");
  // The recording says so too.
  await s.recorder.queue;
  const again = await replay(dir, s, new ClaudeStreamBuilder());
  assert.equal(again.cells[0].parts.find((p) => p.kind === "steer").unsent, true);
});

test("Claude Code: one that was taken before the stop stays sent", async () => {
  const { s, events } = await start("claude");
  s.prompt("do it in steps");
  await until(() => tools(s.builder.current).length >= 1);
  s.steer("taken in time", { how: "now" });
  await until(() => tools(s.builder.current).length >= 2); // the agent took it after the first step
  s.interrupt();
  await until(() => s.status === "done");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(events.some((e) => e.type === "steer-returned"), false);
  assert.equal(s.builder.cells[0].parts.find((p) => p.kind === "steer").unsent, undefined);
  assert.equal(s.snapshot().returned, null);
});

test("Claude Code: a build that answers an interrupt without a receipt is taken to have dropped it", async () => {
  const { s, events } = await start("claude");
  s.prompt("oldcli steps");
  await until(() => tools(s.builder.current).length >= 1);
  s.steer("lost otherwise", { how: "now" });
  s.interrupt();
  await until(() => events.some((e) => e.type === "steer-returned"));
  assert.deepEqual(s.snapshot().returned.texts, ["lost otherwise"]);
});

test("Claude Code (still_queued): a message the agent kept runs first, and the Stop and send turn waits for its own message", async () => {
  const { s, events } = await start("claude");
  const order = [];
  const onFrame = s.onFrame.bind(s);
  s.onFrame = (dir, msg) => {
    if (dir === "a2c" && msg.type === "result") order.push(`result:${msg.subtype}`);
    onFrame(dir, msg);
  };
  s.on("event", (e) => e.type === "turn" && order.push(`turn:${e.stopReason}`));
  s.prompt("keep steps");
  await until(() => tools(s.builder.current).length >= 1);
  // "late": its turn does not take the next message in, so that one gets a turn of its own.
  s.steer("reply: late, kept one", { how: "now" });
  s.steer("reply: new direction", { how: "stop" });
  await until(() => events.filter((e) => e.type === "turn").length >= 2);
  await until(() => s.status === "done");
  // Kept by the agent, so not handed back.
  assert.equal(events.some((e) => e.type === "steer-returned"), false);
  // The stopped turn; then the kept message's turn and the new one's, and only then the turn ends.
  assert.deepEqual(order, ["result:error_during_execution", "turn:cancelled", "result:success", "result:success", "turn:end_turn"]);
  assert.equal(s.builder.cells[1].prompt, "reply: new direction");
  assert.equal(s.builder.cells[1].steer, "after-stop");
  assert.match(texts(s.builder.cells[1]).join(" "), /Done: reply: late, kept one[\s\S]*Done: reply: new direction/);
  assert.match(s.snapshot().lastReply, /Done: reply: new direction$/);
});

test("Claude Code (still_queued): when the kept message's turn takes the new one in, that turn is the new one's", async () => {
  const { s, events } = await start("claude");
  s.prompt("keep steps");
  await until(() => tools(s.builder.current).length >= 1);
  s.steer("reply: kept one", { how: "now" });
  s.steer("reply: new direction", { how: "stop" });
  await until(() => events.filter((e) => e.type === "turn").length >= 2 && s.status === "done");
  assert.equal(events.some((e) => e.type === "steer-returned"), false);
  assert.equal(events.at(-1).type === "turn" ? events.at(-1).stopReason : events.filter((e) => e.type === "turn").at(-1).stopReason, "end_turn");
  assert.equal(s.builder.cells.length, 2);
});

test("Claude Code (still_queued): after a plain Stop, a message the agent kept is withdrawn and comes back; nothing runs", async () => {
  const { s, events } = await start("claude");
  s.prompt("keep steps");
  await until(() => tools(s.builder.current).length >= 1);
  s.steer("reply: withdraw me", { how: "now" });
  s.interrupt();
  await until(() => events.some((e) => e.type === "steer-returned"));
  assert.deepEqual(s.snapshot().returned.texts, ["reply: withdraw me"]);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(s.status, "done");
  assert.equal(s.builder.cells.length, 1);
  assert.ok(!texts(s.builder.cells[0]).some((t) => t.includes("Done: reply: withdraw me")), "the agent never ran it");
});

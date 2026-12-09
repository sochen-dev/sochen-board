/**
 * The thread is sent as a log: a page that applies every message holds
 * exactly what a fresh read would give, a lost message is caught as a gap,
 * a reload mid-stream picks up again, and a growing reply is sent a piece
 * at a time, never whole again.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ClaudeStreamBuilder } from "@sochen/engine/claude-stream.mjs";
import { ThreadFeed } from "../main/thread-feed.mjs";
import { applyThread } from "../shared/thread-ops.mjs";

/** A seeded agent: prompts, streamed text, tool calls and their results, turn ends. */
function agent(seed = 7) {
  let s = seed;
  const rand = () => ((s = (s * 48271) % 2147483647) / 2147483647);
  const b = new ClaudeStreamBuilder({ cwd: "/work" });
  let tool = 0;
  const open = [];
  const at = () => "2026-11-29T10:00:00.000Z";
  return {
    builder: b,
    prompt: (text) => b.feed("c2a", { type: "user", message: { content: [{ type: "text", text }] } }, at()),
    step() {
      const r = rand();
      if (r < 0.6) b.feed("a2c", { type: "assistant", message: { content: [{ type: "text", text: `word${Math.floor(rand() * 1000)} ` + (rand() < 0.2 ? "\n" : "") }] } }, at());
      else if (r < 0.75) {
        const id = `tool-${++tool}`;
        open.push(id);
        b.feed("a2c", { type: "assistant", message: { content: [{ type: "tool_use", id, name: rand() < 0.5 ? "Read" : "Bash", input: { file_path: "/work/src/a.mjs", command: "npm test" } }] } }, at());
      } else if (r < 0.9 && open.length) {
        const id = open.shift();
        b.feed("a2c", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "SECRET-OUTPUT ".repeat(20), is_error: rand() < 0.2 }] } }, at());
      } else if (r < 0.93) b.feed("a2c", { type: "assistant", message: { content: [{ type: "thinking", thinking: "hmm" }] } }, at());
      else if (r < 0.95) b.feed("a2c", { type: "result", subtype: "success", total_cost_usd: 0.01 }, at());
    },
  };
}

const fresh = (b) => new ThreadFeed({ source: () => ({ cells: b.cells, plan: b.plan, model: b.model, cwd: "/work" }) }).open("x", "t1");
const strip = (t) => ({ offset: t.offset, cells: t.cells, total: t.total, plan: t.plan, model: t.model });

test("a page that applies every message holds what a fresh read gives, through many turns", () => {
  const a = agent(11);
  const feed = new ThreadFeed({ source: () => ({ cells: a.builder.cells, plan: a.builder.plan, model: a.builder.model, cwd: "/work" }), window: 40 });
  a.prompt("Fix the totals");
  let page = feed.open(1, "t1");
  let messages = 0;
  for (let i = 0; i < 6000; i++) {
    if (i % 97 === 0) a.prompt(`Next thing ${i}`);
    a.step();
    // Messages go out now and then, as the coalescing timer would send them.
    if (i % 5 === 0 || i % 13 === 0) {
      const msg = feed.next(1);
      if (!msg) continue;
      messages++;
      const next = applyThread(page, msg);
      assert.ok(next, `message ${msg.seq} did not apply`);
      page = next;
    }
  }
  const last = feed.next(1);
  if (last) page = applyThread(page, last);
  assert.ok(messages > 100);
  assert.ok(a.builder.cells.length > 40, "the window had to move");
  assert.deepEqual(strip(page), strip(fresh(a.builder)));
  assert.equal(page.cells.length, 40);
  assert.equal(feed.next(1), null, "nothing changed, nothing to send");
});

test("a lost message is a gap: the page does not draw a wrong thread, and a fresh read puts it right", () => {
  const a = agent(5);
  const feed = new ThreadFeed({ source: () => ({ cells: a.builder.cells, plan: null, model: null, cwd: "/work" }) });
  a.prompt("go");
  let page = feed.open(1, "t1");
  for (let i = 0; i < 20; i++) a.step();
  const lost = feed.next(1);
  assert.ok(lost);
  for (let i = 0; i < 20; i++) a.step();
  const after = feed.next(1);
  assert.equal(applyThread(page, after), null);
  // A message for another task is not applied either.
  assert.equal(applyThread(page, { ...lost, id: "other" }), null);
  page = feed.open(1, "t1");
  assert.deepEqual(strip(page), strip(fresh(a.builder)));
});

test("a page reloaded mid-stream opens again and follows on", () => {
  const a = agent(9);
  const feed = new ThreadFeed({ source: () => ({ cells: a.builder.cells, plan: null, model: null, cwd: "/work" }) });
  a.prompt("go");
  let page = feed.open(1, "t1");
  for (let i = 0; i < 300; i++) {
    a.step();
    if (i % 10 === 0) page = applyThread(page, feed.next(1) ?? { id: "t1", base: page.seq, seq: page.seq, ops: [] });
  }
  // The reload: the page's state is gone; it opens the thread again.
  const old = page;
  page = feed.open(1, "t1");
  assert.ok(page.seq > old.seq);
  for (let i = 0; i < 300; i++) {
    a.step();
    const msg = feed.next(1);
    if (msg) page = applyThread(page, msg);
    assert.ok(page);
  }
  // A message meant for the page before the reload does not apply now.
  assert.equal(applyThread(page, { id: "t1", base: old.seq, seq: old.seq + 1, ops: [] }), null);
  assert.deepEqual(strip(page), strip(fresh(a.builder)));
});

test("a growing reply is sent as what was appended; tool output never leaves", () => {
  const b = new ClaudeStreamBuilder({ cwd: "/work" });
  const feed = new ThreadFeed({ source: () => ({ cells: b.cells, plan: null, model: null, cwd: "/work" }) });
  b.feed("c2a", { type: "user", message: { content: [{ type: "text", text: "write a lot" }] } }, "t");
  b.feed("a2c", { type: "assistant", message: { content: [{ type: "text", text: "x".repeat(1_000_000) }] } }, "t");
  let page = feed.open(1, "t1");
  b.feed("a2c", { type: "assistant", message: { content: [{ type: "text", text: "more" }] } }, "t");
  const msg = feed.next(1);
  assert.deepEqual(msg.ops, [{ op: "text", index: 0, part: 0, append: "more" }]);
  assert.ok(JSON.stringify(msg).length < 200);
  page = applyThread(page, msg);
  assert.ok(page.cells[0].parts[0].text.endsWith("xmore"));
  b.feed("a2c", { type: "assistant", message: { content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "cat .env" } }] } }, "t");
  b.feed("a2c", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "TOKEN-LIKE-OUTPUT" }] } }, "t");
  const tools = JSON.stringify(feed.next(1));
  assert.ok(!tools.includes("TOKEN-LIKE-OUTPUT"));
  assert.ok(!tools.includes("cat .env") || tools.includes("label"));
  assert.match(tools, /"status":"completed"/);
});

test("earlier cells keep their identity when only the last one changes", () => {
  const a = agent(3);
  const feed = new ThreadFeed({ source: () => ({ cells: a.builder.cells, plan: null, model: null, cwd: "/work" }) });
  a.prompt("one");
  a.builder.feed("a2c", { type: "assistant", message: { content: [{ type: "text", text: "first" }] } }, "t");
  a.prompt("two");
  let page = feed.open(1, "t1");
  const first = page.cells[0];
  a.builder.feed("a2c", { type: "assistant", message: { content: [{ type: "text", text: "second" }] } }, "t");
  page = applyThread(page, feed.next(1));
  assert.equal(page.cells[0], first);
  assert.equal(page.cells[1].parts[0].text, "second");
});

test("a session that lets go of its early turns keeps the page's indexes those of the whole task", async () => {
  const { trimTranscript } = await import("@sochen/engine/fleet.mjs");
  const a = agent(21);
  const earlier = { cells: 0, prompts: [] };
  const source = () => ({ cells: a.builder.cells, base: earlier.cells, plan: null, model: null, cwd: "/work" });
  const feed = new ThreadFeed({ source, window: 40 });
  a.prompt("start");
  let page = feed.open(1, "t1");
  for (let i = 0; i < 9000; i++) {
    if (i % 60 === 0) {
      a.prompt(`turn ${i}`);
      trimTranscript(a.builder, earlier);
    }
    a.step();
    if (i % 7 === 0) {
      const msg = feed.next(1);
      if (msg) page = applyThread(page, msg);
      assert.ok(page);
    }
  }
  const msg = feed.next(1);
  if (msg) page = applyThread(page, msg);
  assert.ok(earlier.cells > 50);
  assert.equal(page.total, earlier.cells + a.builder.cells.length);
  assert.equal(page.offset, page.total - 40);
  const fresh = new ThreadFeed({ source }).open("x", "t1");
  assert.deepEqual(strip(page), strip(fresh));
});

test("a message sent mid-turn and one sent after stopping reach the page marked as such", () => {
  const b = new ClaudeStreamBuilder({ cwd: "/work" });
  const at = "2026-11-29T10:00:00.000Z";
  const user = (text) => ({ type: "user", message: { content: [{ type: "text", text }] } });
  const feed = new ThreadFeed({ source: () => ({ cells: b.cells, plan: null, model: null, cwd: "/work" }) });
  b.feed("c2a", user("Fix the totals"), at);
  let page = feed.open(1, "t1");
  b.feed("a2c", { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/work/a.mjs" } }] } }, at);
  b.feed("c2a", { type: "steer", how: "mid-turn" }, at);
  b.feed("c2a", user("use cents, not floats"), at);
  b.feed("c2a", { type: "control_request", request_id: "r1", request: { subtype: "interrupt" } }, at);
  b.feed("a2c", { type: "result", subtype: "error_during_execution", is_error: true }, at);
  b.feed("c2a", { type: "steer", how: "after-stop" }, at);
  b.feed("c2a", user("start from the tests"), at);
  page = applyThread(page, feed.next(1));
  assert.deepEqual(strip(page), strip(fresh(b)));
  assert.equal(page.cells.length, 2);
  assert.deepEqual(page.cells[0].parts.at(-1), { kind: "steer", text: "use cents, not floats", at });
  assert.equal(page.cells[0].stopReason, "cancelled");
  assert.equal(page.cells[1].steer, "after-stop");
  assert.equal(page.cells[1].prompt, "start from the tests");
});

test("a message sent mid-turn that a stop handed back is sent again to the page, marked as not sent", () => {
  const b = new ClaudeStreamBuilder({ cwd: "/work" });
  const at = "2026-11-29T10:00:00.000Z";
  const feed = new ThreadFeed({ source: () => ({ cells: b.cells, plan: b.plan, model: b.model, cwd: "/work" }) });
  b.feed("c2a", { type: "user", message: { content: [{ type: "text", text: "Fix it" }] } }, at);
  b.feed("c2a", { type: "steer", how: "mid-turn" }, at);
  b.feed("c2a", { type: "user", message: { content: [{ type: "text", text: "use tabs" }] } }, at);
  let page = feed.open(1, "t1");
  assert.equal(page.cells[0].parts[0].unsent, undefined);
  b.feed("c2a", { type: "steer-returned", text: "use tabs" }, at);
  const msg = feed.next(1);
  assert.deepEqual(msg.ops, [{ op: "part", index: 0, part: 0, value: { kind: "steer", text: "use tabs", at, unsent: true } }]);
  page = applyThread(page, msg);
  assert.equal(page.cells[0].parts[0].unsent, true);
});

test("a step waiting for your answer is told in the present, never as done", async () => {
  const { toolLabel } = await import("../main/thread-feed.mjs");
  const tool = { id: "t1", name: "Write", input: { file_path: "/w/math.test.mjs" }, status: "in_progress" };
  assert.equal(toolLabel(tool, "/w").label, "Writing math.test.mjs");
  tool.status = "completed";
  assert.equal(toolLabel(tool, "/w").label, "Wrote math.test.mjs");
});

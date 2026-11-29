/**
 * A long live session stays cheap: evidence is tallied as the turn grows
 * (same answer as reading every part each time), and the transcript in
 * memory is bounded while the turn count, the merge message's prompts and
 * the current turn's evidence are kept.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ClaudeStreamBuilder } from "../src/claude-stream.mjs";
import { EvidenceTally, evidenceReportFor, trimTranscript } from "../src/fleet.mjs";

const at = "2026-11-29T10:00:00.000Z";
const OUTPUTS = [
  "ℹ tests 12\nℹ pass 12\nℹ fail 0\n",
  "not ok 3 - totals round\nℹ tests 12\nℹ pass 11\nℹ fail 1\n",
  "Error: ENOENT\n",
  "",
];

/** A seeded agent: edits, test runs, failures, plain text, results arriving later. */
function* frames(seed, steps) {
  let s = seed;
  const rand = () => ((s = (s * 48271) % 2147483647) / 2147483647);
  const open = [];
  for (let i = 0; i < steps; i++) {
    const r = rand();
    if (r < 0.03) yield ["c2a", { type: "user", message: { content: [{ type: "text", text: `Prompt ${i}\nmore words` }] } }];
    else if (r < 0.35) yield ["a2c", { type: "assistant", message: { content: [{ type: "text", text: `t${i} ` }] } }];
    else if (r < 0.6) {
      const id = `u${i}`;
      open.push(id);
      const pick = rand();
      const content = pick < 0.3
        ? { type: "tool_use", id, name: "Edit", input: { file_path: `/w/src/f${Math.floor(rand() * 4)}.mjs`, old_string: "a", new_string: "b" } }
        : pick < 0.8
          ? { type: "tool_use", id, name: "Bash", input: { command: rand() < 0.5 ? "npm test" : "node --test" } }
          : { type: "tool_use", id, name: "Read", input: { file_path: "/w/README.md" } };
      yield ["a2c", { type: "assistant", message: { content: [content] } }];
    } else if (open.length) {
      const id = open.splice(Math.floor(rand() * open.length), 1)[0];
      yield ["a2c", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: OUTPUTS[Math.floor(rand() * OUTPUTS.length)], is_error: rand() < 0.25 }] } }];
    }
  }
}

test("the tally gives what reading every part gives, frame by frame", () => {
  for (const seed of [3, 17, 101]) {
    const b = new ClaudeStreamBuilder({ cwd: "/w" });
    b.feed("c2a", { type: "user", message: { content: [{ type: "text", text: "go" }] } }, at);
    const tally = new EvidenceTally();
    let n = 0;
    for (const [dir, msg] of frames(seed, 3000)) {
      b.feed(dir, msg, at);
      assert.deepEqual(tally.report(b.current), evidenceReportFor(b.current), `seed ${seed}, frame ${n}`);
      n++;
    }
  }
});

test("the tally reads each settled part once: a long turn costs in proportion to its length", () => {
  const b = new ClaudeStreamBuilder({ cwd: "/w" });
  b.feed("c2a", { type: "user", message: { content: [{ type: "text", text: "go" }] } }, at);
  const tally = new EvidenceTally();
  for (let i = 0; i < 2000; i++) {
    b.feed("a2c", { type: "assistant", message: { content: [{ type: "tool_use", id: `u${i}`, name: "Bash", input: { command: "npm test" } }] } }, at);
    b.feed("a2c", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `u${i}`, content: OUTPUTS[0] }] } }, at);
    tally.report(b.current);
  }
  assert.equal(tally.done, b.current.parts.length);
  assert.deepEqual(tally.report(b.current), evidenceReportFor(b.current));
});

test("a long session keeps 50 turns in memory, all its turns counted, its prompts for the merge, and tool output only in the turn under way", () => {
  const b = new ClaudeStreamBuilder({ cwd: "/w" });
  const earlier = { cells: 0, prompts: [] };
  for (let turn = 0; turn < 130; turn++) {
    b.feed("c2a", { type: "user", message: { content: [{ type: "text", text: `Turn ${turn}\nsecond line` }] } }, at);
    trimTranscript(b, earlier);
    for (let k = 0; k < 5; k++) {
      const id = `t${turn}-${k}`;
      b.feed("a2c", { type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "npm test" } }] } }, at);
      b.feed("a2c", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "x".repeat(20_000) }] } }, at);
    }
  }
  assert.equal(b.cells.length, 50);
  assert.equal(earlier.cells + b.cells.length, 130);
  assert.deepEqual(earlier.prompts.slice(0, 2), ["Turn 0", "Turn 1"]);
  assert.equal(b.cells[0].prompt, "Turn 80\nsecond line");
  // Tool output is kept only in the current turn; the earlier ones keep their status.
  const withOutput = b.cells.filter((c) => c.parts.some((p) => p.tool?.result !== undefined));
  assert.deepEqual(withOutput, [b.current]);
  assert.ok(b.cells[10].parts.every((p) => p.tool.status === "completed"));
  assert.ok(b.toolsById.size <= 5 + 5, `${b.toolsById.size} tools still indexed`);
  // The turn under way still has all it needs for its evidence.
  assert.equal(evidenceReportFor(b.current).validations.length, 1);
});

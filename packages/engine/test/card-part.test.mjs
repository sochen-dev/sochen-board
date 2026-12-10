/**
 * Cards the board puts in a thread: every builder keeps them where they
 * came, and a card that replaces another takes its place.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ClaudeStreamBuilder } from "../src/claude-stream.mjs";
import { TranscriptBuilder } from "../src/acp-doc.mjs";
import { CodexExecBuilder } from "../src/codex-exec-doc.mjs";
import { placeCard } from "../src/card-part.mjs";
import { evidenceReportFor, trimTranscript } from "../src/fleet.mjs";
import { toolAction } from "../src/activity.mjs";

const prompts = {
  claude: (b, text) => b.feed("c2a", { type: "user", message: { role: "user", content: [{ type: "text", text }] } }, "t0"),
  acp: (b, text) => b.feed("c2a", { id: 1, method: "session/prompt", params: { prompt: [{ type: "text", text }] } }, "t0"),
  codex: (b, text) => b.feed("c2a", { type: "prompt", text }, "t0"),
};
const builders = { claude: () => new ClaudeStreamBuilder(), acp: () => new TranscriptBuilder(), codex: () => new CodexExecBuilder() };

for (const kind of Object.keys(builders)) {
  test(`${kind}: a card frame becomes a part of the turn under way, and a replacement takes its place`, () => {
    const b = builders[kind]();
    prompts[kind](b, "go");
    b.feed("c2a", { type: "card", card: { id: "c1", kind: "form", text: "Which store?" } }, "t1");
    b.feed("c2a", { type: "card", card: { id: "c2", kind: "ui", text: "Where it stands" } }, "t2");
    assert.deepEqual(b.cells[0].parts, [
      { kind: "card", card: { id: "c1", kind: "form", text: "Which store?" }, at: "t1" },
      { kind: "card", card: { id: "c2", kind: "ui", text: "Where it stands" }, at: "t2" },
    ]);

    prompts[kind](b, "next");
    b.feed("c2a", { type: "card", card: { id: "c3", kind: "answer", replaces: "c1", text: "Which store?" } }, "t3");
    assert.equal(b.cells.length, 2);
    assert.deepEqual(b.cells[0].parts[0], { kind: "card", card: { id: "c3", kind: "answer", replaces: "c1", text: "Which store?" }, at: "t1" });
    assert.equal(b.cells[1].parts.length, 0);

    // The card it replaces is gone from memory: it is shown as a new part instead.
    b.feed("c2a", { type: "card", card: { id: "c4", kind: "answer", replaces: "long-gone", text: "An older question" } }, "t4");
    assert.equal(b.cells[1].parts.at(-1).card.id, "c4");
  });
}

test("a card with no turn to go into opens one, and a frame that is not a card changes nothing", () => {
  const b = new ClaudeStreamBuilder();
  b.feed("c2a", { type: "card", card: { id: "c1" } }, "t1");
  assert.equal(b.cells.length, 1);
  assert.equal(b.cells[0].parts[0].card.id, "c1");
  for (const card of [null, "text", {}, { id: 7 }]) placeCard(b.cells, () => b.cell("t2"), card, "t2");
  assert.equal(b.cells[0].parts.length, 1);
});

test("a card is no evidence, survives trimming, and a turn's last words skip it", () => {
  const b = new ClaudeStreamBuilder();
  prompts.claude(b, "go");
  b.feed("a2c", { type: "assistant", message: { content: [{ type: "text", text: "Here it is." }] } }, "t1");
  b.feed("c2a", { type: "card", card: { id: "c1", kind: "ui", text: "A card" } }, "t2");
  assert.deepEqual(evidenceReportFor(b.current).validations, []);
  trimTranscript(b, { cells: 0, prompts: [] });
  assert.equal(b.cells[0].parts.at(-1).kind, "card");
});

test("the activity line says what show_ui does, never its name", () => {
  assert.deepEqual(toolAction("mcp__sochen-inbox__show_ui", { ui: "root = Card(\"x\")", text: "x" }), { group: "other", now: "showing you a card", past: "showed you a card" });
});

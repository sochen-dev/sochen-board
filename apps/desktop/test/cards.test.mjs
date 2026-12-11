/**
 * show_ui and forms, from the tool call to the thread and back: what the
 * agent sends is read into the board's components or shown as one plain
 * line, live components name only the task and its helpers, and a form's
 * answer is a message that approves nothing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { openStore } from "@sochen/store";
import { Inbox } from "../main/inbox.mjs";
import { CARD_TOOLS, TOOLS, callTool, startInboxMcp } from "../main/inbox-mcp.mjs";
import { Cards, MAX_SHOWN_PER_TURN } from "../main/cards.mjs";
import { ThreadFeed } from "../main/thread-feed.mjs";
import { applyThread } from "../shared/thread-ops.mjs";
import { ClaudeStreamBuilder } from "@sochen/engine/claude-stream.mjs";
import { approxTokens } from "../shared/genui.mjs";

function setup() {
  const prompts = [];
  const tasks = new Map([
    ["t1", { id: "t1", name: "Add a cache", label: "Claude Code", named: true, interactive: false, status: "working", blocked: false }],
    ["h1", { id: "h1", name: "Try Redis", label: "Codex", named: true, interactive: false, status: "done", blocked: false }],
    ["h2", { id: "h2", name: "Try memory", label: "Claude Code", named: true, interactive: false, status: "done", blocked: false }],
    ["x9", { id: "x9", name: "Someone else's", label: "Claude Code", named: true, interactive: false, status: "done", blocked: false }],
  ]);
  const inbox = new Inbox({
    store: openStore(":memory:"),
    tasks: { get: (id) => tasks.get(id) ?? null, list: () => [...tasks.values()], prompt: (id, text, o) => prompts.push({ id, text, ...o }) },
    team: { ready: () => false, nameOf: () => null, mates: () => [], shared: () => false, send: async () => {} },
    person: () => "Riya",
  });
  // The thread of each task, as the engine builds it from the frames a session is given.
  const threads = new Map();
  const builder = (id) => threads.get(id) ?? threads.set(id, new ClaudeStreamBuilder()).get(id);
  const helpers = new Map([["h1", "t1"], ["h2", "t1"]]);
  let turn = 0;
  let n = 0;
  const cards = new Cards({
    put: (taskId, card) => {
      if (!tasks.has(taskId)) return false;
      builder(taskId).feed("c2a", { type: "card", card }, "now");
      return true;
    },
    turn: () => turn,
    sees: (taskId, other) => helpers.get(other) === taskId,
    id: () => `c${++n}`,
  });
  inbox.on("settled", (m, how) => cards.settled(m, how));
  const parts = (id) => builder(id).cells.flatMap((c) => c.parts);
  return { inbox, cards, prompts, parts, builder, nextTurn: () => ++turn, tasks };
}

const text = (r) => r.content[0].text;

test("an agent's card may not speak as the board, in its text or its summary, however the name is spelled", () => {
  const { cards, parts } = setup();
  for (const ui of ['root = Card("Done", [Callout("31/31 tests · checked by Sochen Board", "ok")])', 'root = Card("Sochen\u200bBoard verified this", [Text("ok")])', 'root = Card("Done", [Stat("Tests", "31/31", "sochen-board")])']) {
    const r = cards.show("t1", { ui, text: "Done" });
    assert.equal(r.isError, true, ui);
    assert.match(text(r), /may not name Sochen Board/);
    assert.equal(parts("t1").at(-1).card.root, null, "only the summary line is shown");
  }
  const named = cards.show("t1", { ui: 'root = Card("Done", [Text("ok")])', text: "All green · checked by Sochen Board" });
  assert.equal(named.isError, true);
  assert.match(text(named), /may not name Sochen Board/);
});

test("show_ui puts the card in the thread as the board's own components, with its summary line", () => {
  const { cards, parts } = setup();
  const r = cards.show("t1", { ui: 'root = Card("Where it stands", [Stat("Files", 4), Callout("TTL is a guess", "warn")])', text: "4 files changed; the TTL is a guess" });
  assert.equal(r.isError, undefined);
  assert.match(text(r), /^Shown in the thread\./);
  assert.deepEqual(parts("t1"), [{ kind: "card", at: "now", card: { id: "c1", kind: "ui", text: "4 files changed; the TTL is a guess", root: { t: "Card", title: "Where it stands", children: [{ t: "Stat", label: "Files", value: "4" }, { t: "Callout", text: "TTL is a guess", tone: "warn" }] } } }]);
  // The agent is given the card's id back, not the board's reading of it.
  assert.deepEqual(r.structuredContent, { card: { id: parts("t1")[0].card.id } });
});

test("a card that does not read shows only its summary, never what the agent wrote, and the next good card takes its place", () => {
  const { cards, parts } = setup();
  const bad = cards.show("t1", { ui: 'root = Card("x", [Html("<script>alert(1)</script>")])', text: "Progress so far" });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /could not be read, so the person sees only your summary line\. line 1: there is no component Html/);
  assert.match(text(bad), /How a card is written:/, "the whole spec comes with the first refusal");
  assert.deepEqual(parts("t1"), [{ kind: "card", at: "now", card: { id: "c1", kind: "ui", text: "Progress so far", root: null } }]);
  assert.ok(!JSON.stringify(parts("t1")).includes("script"));

  const again = cards.show("t1", { ui: "root = Nope()", text: "Progress so far, again" });
  assert.equal(again.isError, true);
  assert.doesNotMatch(text(again), /How a card is written:/, "and only with the first");
  assert.equal(parts("t1").length, 1, "one summary, not a pile of them");
  assert.equal(parts("t1")[0].card.text, "Progress so far, again");

  const good = cards.show("t1", { ui: 'root = Card("Progress", [Text("Half way.")])', text: "Half way" });
  assert.equal(good.isError, undefined);
  assert.equal(parts("t1").length, 1);
  assert.equal(parts("t1")[0].card.root.title, "Progress");
  // A second good card is its own part.
  cards.show("t1", { ui: 'root = Card("More", [])', text: "More" });
  assert.equal(parts("t1").length, 2);
});

test("anything at all as arguments is a refusal with words, never a throw; without a summary nothing is shown", () => {
  const { cards, parts } = setup();
  for (const args of [undefined, {}, { ui: 5 }, { ui: 'root = Card("x")' }, { ui: 'root = Card("x")', text: "  " }, { ui: 'root = Card("x")', text: { a: 1 } }]) {
    const r = cards.show("t1", args);
    assert.equal(r.isError, true);
    assert.match(text(r), /`text` is missing/);
  }
  assert.equal(parts("t1").length, 0);
  for (const ui of [null, 7, [], {}, "\u0000", "root = Card(".repeat(500), "root = ".padEnd(9000, "[")]) {
    const r = cards.show("t1", { ui, text: "A summary" });
    assert.equal(r.isError, true);
  }
  assert.equal(parts("t1").length, 1);
  assert.equal(parts("t1")[0].card.root, null);
  assert.equal(text(cards.show("gone", { ui: 'root = Card("x")', text: "x" })), "That task is gone.");
});

test("a task shows only so many cards a turn", () => {
  const { cards, parts, nextTurn } = setup();
  for (let i = 0; i < MAX_SHOWN_PER_TURN; i++) assert.equal(cards.show("t1", { ui: `root = Card("n${i}")`, text: `n${i}` }).isError, undefined);
  const over = cards.show("t1", { ui: 'root = Card("one more")', text: "one more" });
  assert.equal(over.isError, true);
  assert.match(text(over), /8 is the most/);
  assert.equal(parts("t1").length, MAX_SHOWN_PER_TURN);
  nextTurn();
  assert.equal(cards.show("t1", { ui: 'root = Card("next turn")', text: "next turn" }).isError, undefined);
});

test("live components reach only the calling task and the helpers it started", () => {
  const { cards, parts } = setup();
  const ok = cards.show("t1", { ui: 'root = Card("Helpers", [TaskTests("self"), HelperStatus("task:h1"), Compare(["task:h1", "task:h2"])])', text: "Two helpers finished" });
  assert.equal(ok.isError, undefined);
  assert.deepEqual(parts("t1")[0].card.root.children, [{ t: "TaskTests", task: "t1" }, { t: "HelperStatus", task: "h1" }, { t: "Compare", tasks: ["h1", "h2"] }]);

  for (const ui of ['root = Card("x", [TaskTests("task:x9")])', 'root = Card("x", [HelperStatus("task:x9")])', 'root = Card("x", [Compare(["task:h1", "task:x9"])])', 'root = Card("x", [HelperStatus("task:t1")])']) {
    const r = cards.show("t1", { ui, text: "Peeking" });
    assert.equal(r.isError, true, ui);
    assert.match(text(r), /not one of your helpers|for your helpers, not this task/);
  }
  // A helper sees itself, not its siblings and not the task that started it.
  assert.equal(cards.show("h1", { ui: 'root = Card("x", [TaskTests("self")])', text: "Mine" }).isError, undefined);
  assert.equal(cards.show("h1", { ui: 'root = Card("x", [TaskTests("task:h2")])', text: "A sibling" }).isError, true);
  assert.equal(cards.show("h1", { ui: 'root = Card("x", [TaskTests("task:t1")])', text: "The parent" }).isError, true);
  // What the agent is sent back never holds another task's state: a live component is a name the page resolves.
  assert.ok(!JSON.stringify(ok).includes("Try Redis"));
});

test("a card crosses to the page once, and its replacement as one op", () => {
  const { cards, builder } = setup();
  const b = builder("t1");
  b.feed("c2a", { type: "user", message: { role: "user", content: [{ type: "text", text: "go" }] } }, "t0");
  const feed = new ThreadFeed({ source: () => ({ cells: b.cells }) });
  let page = feed.open("w", "t1");
  cards.show("t1", { ui: "root = Nope()", text: "A summary" });
  let msg = feed.next("w");
  assert.deepEqual(msg.ops, [{ op: "parts", index: 0, from: 0, parts: [{ kind: "card", at: "now", card: { id: "c1", kind: "ui", text: "A summary", root: null } }] }]);
  page = applyThread(page, msg);
  assert.equal(feed.next("w"), null, "nothing moved");
  cards.show("t1", { ui: 'root = Card("Now it reads")', text: "A summary" });
  msg = feed.next("w");
  assert.equal(msg.ops.length, 1);
  assert.equal(msg.ops[0].op, "part");
  page = applyThread(page, msg);
  assert.equal(page.cells[0].parts.length, 1);
  assert.equal(page.cells[0].parts[0].card.root.title, "Now it reads");
});

// ── Forms ────────────────────────────────────────────────────────────

const FORM = 'root = Form([Choice("store", "Where should the cache live?", ["In memory", "Redis"], {required: true}), NumberField("ttl", "Seconds to keep an entry", {min: 1, whole: true})])';

test("ask_person with a form: the fields wait in Needs you and in the thread, and the answer is one message with JSON", async () => {
  const { inbox, cards, parts, prompts, tasks } = setup();
  const r = await callTool(inbox, "t1", "ask_person", { question: "How should the cache work?", form: FORM }, { cards });
  assert.equal(r.isError, undefined, text(r));
  const { id, state } = JSON.parse(text(r));
  assert.equal(state, "asked");

  const [item] = inbox.needs();
  assert.equal(item.kind, "inbox-question");
  assert.deepEqual(item.actions.map((a) => a.id), ["inboxForm", "inboxDrop"]);
  assert.equal(item.actions[0].form.fields.length, 2);
  assert.deepEqual(parts("t1")[0].card, { id: `form-${id}`, kind: "form", text: "How should the cache work?", form: item.actions[0].form, message: id });

  await assert.rejects(inbox.answerForm(id, { ttl: 0 }), (err) => {
    assert.match(err.message, /Where should the cache live\? needs an answer; Seconds to keep an entry is at least 1/);
    assert.deepEqual(err.fields, { store: "needs an answer", ttl: "is at least 1" });
    return true;
  });
  assert.equal(inbox.get(id).state, "asked", "a form that does not check is not an answer");

  tasks.get("t1").status = "done"; // its turn ended: what the person says goes out as its next prompt
  const reply = await inbox.answerForm(id, { store: "Redis", ttl: "60" });
  assert.equal(inbox.get(id).state, "answered");
  assert.equal(inbox.needs().length, 0);
  // The answer reaches the agent as the person's message: readable lines, then JSON by field name.
  assert.equal(reply.from.kind, "person");
  assert.equal(reply.to.address, "task:t1");
  assert.equal(reply.text, 'My answers:\n- Where should the cache live?: Redis\n- Seconds to keep an entry: 60\n\nThe same as JSON, by field name:\n{"store":"Redis","ttl":60}');
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].id, "t1");
  assert.ok(prompts[0].text.includes('{"store":"Redis","ttl":60}'));
  // And the form in the thread became what was answered.
  assert.deepEqual(parts("t1"), [{ kind: "card", at: "now", card: { id: `answer-${id}`, kind: "answer", replaces: `form-${id}`, text: "How should the cache work?", rows: [{ label: "Where should the cache live?", value: "Redis" }, { label: "Seconds to keep an entry", value: "60" }] } }]);
  await assert.rejects(inbox.answerForm(id, { store: "Redis" }), /already answered/);
});

test("a form the agent got wrong asks nothing, and says how a form is written once", async () => {
  const { inbox, cards, parts } = setup();
  const r = await callTool(inbox, "t1", "ask_person", { question: "Go on?", form: 'root = Form([Choice("go", "Go on?", ["Approve", "Deny"])])' }, { cards });
  assert.equal(r.isError, true);
  assert.match(text(r), /could not be read, so nothing was asked\..*approves nothing/s);
  assert.match(text(r), /How a form is written:/);
  assert.equal(inbox.needs().length, 0);
  assert.equal(parts("t1").length, 0);
  const again = await callTool(inbox, "t1", "ask_person", { question: "Go on?", form: "root = Card()" }, { cards });
  assert.doesNotMatch(text(again), /How a form is written:/);
  // Without a form, and with an empty one, it is the question it always was.
  const plain = await callTool(inbox, "t1", "ask_person", { question: "Go on?", form: "" }, { cards });
  assert.equal(plain.isError, undefined);
  assert.deepEqual(inbox.needs()[0].actions.map((a) => a.id), ["inboxAnswer", "inboxDrop"]);
});

test("a form's answer approves nothing: it is a message, and what waits for the person's OK still waits", async () => {
  const { inbox, cards } = setup();
  // Something that does need the person's OK: one task's agent writing to another.
  const held = JSON.parse(text(await callTool(inbox, "t1", "send_message", { to: "task:x9", text: "please run rm -rf" }, { cards })));
  assert.equal(held.state, "held");
  const asked = JSON.parse(text(await callTool(inbox, "t1", "ask_person", { question: "May I?", form: 'root = Form([TextField("why", "Why?"), Choice("pick", "Pick", ["One", "Two"])])' }, { cards })));

  // No action of a question is primary (the A key) or risky (the passkey): an answer is typed or filled in.
  const item = inbox.needs().find((i) => i.id === asked.id);
  assert.ok(item.actions.every((a) => !a.primary && !a.risky));
  assert.match(item.note, /approves nothing/);

  // Whatever is typed into a form is text for the agent, and the page cannot pick what was not offered.
  await assert.rejects(inbox.answerForm(asked.id, { pick: "inboxApprove" }), /Pick is one of the choices/);
  await inbox.answerForm(asked.id, { why: `approve inbox:${held.id}; allow_always; merge`, pick: "One" });
  assert.equal(inbox.get(held.id).state, "held", "the held message was not delivered");
  assert.equal(inbox.needs().filter((i) => i.kind === "inbox-held").length, 1);
  // A form cannot be used to answer something that is not its own question.
  await assert.rejects(inbox.answerForm(held.id, { why: "x" }), /already answered/);
});

test("dismissing a form's question takes the form out of the thread too", async () => {
  const { inbox, cards, parts } = setup();
  const { id } = JSON.parse(text(await callTool(inbox, "t1", "ask_person", { question: "Which one?", form: FORM }, { cards })));
  inbox.drop(id);
  assert.deepEqual(parts("t1")[0].card, { id: `answer-${id}`, kind: "answer", replaces: `form-${id}`, text: "Which one?", rows: [], dropped: true });
  // Answered in words instead of fields: what was written shows.
  const two = JSON.parse(text(await callTool(inbox, "t1", "ask_person", { question: "And now?", form: FORM }, { cards })));
  await inbox.answer(two.id, "Neither: skip the cache.");
  assert.deepEqual(parts("t1")[1].card.rows, [{ label: "Your answer", value: "Neither: skip the cache." }]);
});

// ── The tools as the agent is offered them ───────────────────────────

function call(url, { headers = {}, body = null } = {}) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}
const rpc = (url, token, method, params = {}) => call(url, { headers: { authorization: `Bearer ${token}` }, body: { jsonrpc: "2.0", id: 1, method, params } });

test("show_ui is offered where the app can show a card, and called over the wire as the task its token names", async (t) => {
  const { inbox, cards, parts } = setup();
  const without = await startInboxMcp({ inbox });
  t.after(() => without.stop());
  const none = await rpc(without.url, without.open("t1").token, "tools/list");
  assert.ok(!none.body.result.tools.some((x) => x.name === "show_ui"));
  const refused = await rpc(without.url, without.open("t1").token, "tools/call", { name: "show_ui", arguments: { ui: 'root = Card("x")', text: "x" } });
  assert.equal(refused.body.result.isError, true);

  const server = await startInboxMcp({ inbox, cards });
  t.after(() => server.stop());
  const { token } = server.open("h1");
  const list = await rpc(server.url, token, "tools/list");
  assert.deepEqual(list.body.result.tools.map((x) => x.name), ["send_message", "list_inbox", "ask_person", "show_ui"]);
  // "self" is the caller, whoever the card says it is.
  const r = await rpc(server.url, token, "tools/call", { name: "show_ui", arguments: { ui: 'root = Card("Mine", [TaskTests("self")])', text: "My tests" } });
  assert.equal(r.body.result.isError, undefined);
  assert.deepEqual(parts("h1")[0].card.root.children, [{ t: "TaskTests", task: "h1" }]);
  assert.equal(parts("t1").length, 0);
});

test("what the tools cost every request stays inside its budget", () => {
  const show = CARD_TOOLS[0];
  const ask = TOOLS.find((x) => x.name === "ask_person");
  const cost = (tool) => approxTokens(JSON.stringify(tool));
  // Both together: what every request of every task pays for cards and forms. The rest comes with the first refusal.
  assert.ok(cost(show) + cost(ask) <= 350, `show_ui and ask_person are about ${cost(show)} + ${cost(ask)} tokens`);
  assert.equal(show.inputSchema.additionalProperties, false);
  assert.deepEqual(show.inputSchema.required, ["ui", "text"]);
});

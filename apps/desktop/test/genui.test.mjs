import { test } from "node:test";
import assert from "node:assert/strict";

import { CARD_HELP, CARD_SPEC, FORM_HELP, FORM_SPEC, LIMITS, answerText, approxTokens, checkAnswers, readCard, readForm, safeLink, summaryLine } from "../shared/genui.mjs";

const card = (source, options) => readCard(source, options);
const good = (source, options) => {
  const r = card(source, options);
  assert.equal(r.ok, true, r.error);
  return r;
};
const refused = (source, pattern, options) => {
  const r = card(source, options);
  assert.equal(r.ok, false, `should be refused: ${source}`);
  assert.match(r.error, pattern);
  return r.error;
};

test("a card reads into a plain tree of the board's components", () => {
  const r = good(
    [
      'root = Card("Cache layer", [facts, steps, Callout("The TTL is a guess.", "warn")])',
      'facts = Section("So far", [Stat("Files", 4), Stat("Tests", "31/31", "my own run")])',
      'steps = Steps([["Add the cache", "done"], ["Invalidate", "in_progress"], "Docs"])',
    ].join("\n"),
  );
  assert.deepEqual(r.root, {
    t: "Card",
    title: "Cache layer",
    children: [
      { t: "Section", title: "So far", children: [{ t: "Stat", label: "Files", value: "4" }, { t: "Stat", label: "Tests", value: "31/31", note: "my own run" }] },
      { t: "Steps", items: [{ text: "Add the cache", status: "done" }, { text: "Invalidate", status: "doing" }, { text: "Docs", status: "todo" }] },
      { t: "Callout", text: "The TTL is a guess.", tone: "warn" },
    ],
  });
  assert.deepEqual(r.tasks, []);
});

test("every component reads, and references may come before their definitions", () => {
  const r = good(
    [
      "root = Card(\"All of it\", [t, d, x, c, l])",
      't = Table(["File", "Why"], [["a.ts", "the cache"], ["b.ts"]])',
      'd = Diff([["src/a.ts", 12, 3], ["src/b.ts", 1]])',
      'x = Tests([["reads", "pass"], ["writes", "failed", "times out"], ["docs", "skip"]])',
      'c = Code("const a = 1;\\nconst b = 2;", "ts")',
      'l = Link("The issue", "https://example.com/issues/1")',
    ].join("\n"),
  );
  const [t, d, x, c, l] = r.root.children;
  assert.deepEqual(t, { t: "Table", columns: ["File", "Why"], rows: [["a.ts", "the cache"], ["b.ts", ""]] });
  assert.deepEqual(d.files, [{ path: "src/a.ts", added: 12, removed: 3 }, { path: "src/b.ts", added: 1, removed: 0 }]);
  assert.deepEqual(x.items[1], { name: "writes", status: "fail", note: "times out" });
  assert.equal(c.text, "const a = 1;\nconst b = 2;");
  assert.equal(l.url, "https://example.com/issues/1");
});

test("a fence around the whole card is read through", () => {
  good('```openui\nroot = Card("Hello", [Text("There")])\n```');
});

test("what is not a card is refused with a sentence, never thrown", () => {
  refused("", /write the card/);
  refused(undefined, /write the card/);
  refused('Card("no root")', /expected/);
  refused('x = Card("no root")', /no `root = Card/);
  refused('root = Text("not a card")', /root is a Card/);
  refused('root = Card("a", [Button("Approve")])', /no component Button/);
  refused('root = Card("a", ["bare text"])', /child 1 is a string, not a component/);
  refused('root = Card(title: "a")', /positional/);
  refused('root = Card("a", [x])', /x is not defined/);
  refused('root = Card("a", [root])', /refers to itself/);
  refused('root = Card("a", [a])\na = Section("s", [b])\nb = Section("t", [])', /Section cannot go inside Section/);
  refused('root = Card("a", [Text("x")]) extra = 1', /one statement per line/);
  refused("root = Card('a')", /double quotes/);
  refused('root = Card("a", [Text($state)])', /state/);
  refused('root = Card("a", [Text(@Run("x"))])', /functions and actions/);
  refused('root = Card("a", [Text(1 + 2)])', /expressions/);
  refused('root = Card("a", [Text("unclosed)])', /not closed/);
  refused('root = Card("a", [Stat("x", {a: 1})])', /the value is text, not an object/);
  refused('root = Card("a", [TextField("x", "y")])', /does not belong in a card/);
});

test("an object an agent writes can never pass for a component", () => {
  refused('root = Card("a", [{t: "Link", label: "x", url: "javascript:alert(1)"}])', /child 1 is an object, not a component/);
  refused('root = {t: "Card", title: "a", children: []}', /root is a Card/);
  // A key named like the prototype is only a key.
  refused('root = Card("a", [{__proto__: {t: "Text"}, constructor: 1}])', /not a component/);
});

test("links are https only", () => {
  for (const url of ["http://example.com/", "javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "sochen://x", "//example.com", "example.com", "https://user:pw@example.com/", "https://localhost/", "https://exa mple.com/", ` https://example.com/\u0000`]) {
    assert.equal(safeLink(url), null, url);
    refused(`root = Card("a", [Link("x", ${JSON.stringify(url)})])`, /https:\/\/ link/);
  }
  assert.equal(safeLink("https://example.com/a?b=1#c"), "https://example.com/a?b=1#c");
  assert.equal(safeLink(`https://example.com/${"a".repeat(LIMITS.url)}`), null);
  assert.equal(safeLink(42), null);
});

test("sizes are capped: source, components, rows, columns, nesting", () => {
  refused(`root = Card("a", [Text("${"x".repeat(LIMITS.source)}")])`, /too long/);
  const many = Array.from({ length: LIMITS.nodes + 1 }, (_v, i) => `Text("${i}")`).join(", ");
  refused(`root = Card("a", [${many}])`, /at most 60 components/);
  // One small statement used many times is counted as it is drawn.
  const reuse = Array.from({ length: LIMITS.nodes + 1 }, () => "t").join(", ");
  refused(`root = Card("a", [${reuse}])\nt = Text("x")`, /at most 60 components/);
  refused(`root = Card("a", [Table([${Array.from({ length: LIMITS.columns + 1 }, (_v, i) => `"c${i}"`).join(",")}], [])])`, /at most 8 columns/);
  refused(`root = Card("a", [Text(${"[".repeat(LIMITS.nesting + 1)}1${"]".repeat(LIMITS.nesting + 1)})])`, /nested more than/);
  refused(Array.from({ length: LIMITS.statements + 1 }, (_v, i) => `s${i} = 1`).join("\n"), /at most 80 statements/);

  const rows = Array.from({ length: LIMITS.rows + 5 }, (_v, i) => `["r${i}"]`).join(",");
  const r = good(`root = Card("a", [Table(["c"], [${rows}])])`);
  assert.equal(r.root.children[0].rows.length, LIMITS.rows);
  assert.equal(r.root.children[0].more, 5);
  assert.match(r.notes.join("\n"), /only the first 30 of 35 rows/);

  const code = good(`root = Card("a", [Code("${Array.from({ length: 200 }, (_v, i) => `l${i}`).join("\\n")}")])`).root.children[0].text;
  assert.equal(code.split("\n").length, LIMITS.codeLines + 1);
  assert.ok(good(`root = Card("${"t".repeat(500)}", [])`).root.title.length <= LIMITS.title);
});

test("text stays text: control and direction characters are dropped, nothing is markup", () => {
  const r = good('root = Card("a\\u202Eb", [Text("<img src=x onerror=alert(1)> **bold** [x](javascript:1)")])');
  assert.equal(r.root.title, "ab");
  assert.equal(r.root.children[0].text, "<img src=x onerror=alert(1)> **bold** [x](javascript:1)");
});

test("live components name only this task and its helpers", () => {
  const sees = (id) => id === "h1" || id === "h2";
  const r = good('root = Card("a", [TaskTests("self"), TaskTests("task:h1"), HelperStatus("h2"), Compare(["task:h1", "task:h2"])])', { self: "me", sees });
  assert.deepEqual(r.root.children, [{ t: "TaskTests", task: "me" }, { t: "TaskTests", task: "h1" }, { t: "HelperStatus", task: "h2" }, { t: "Compare", tasks: ["h1", "h2"] }]);
  assert.deepEqual(r.tasks, ["me", "h1", "h2"]);

  refused('root = Card("a", [TaskTests("task:other")])', /not one of your helpers/, { self: "me", sees });
  refused('root = Card("a", [HelperStatus("task:other")])', /not one of your helpers/, { self: "me", sees });
  refused('root = Card("a", [HelperStatus("self")])', /for your helpers, not this task/, { self: "me", sees });
  refused('root = Card("a", [Compare(["task:h1", "task:other"])])', /not one of your helpers/, { self: "me", sees });
  refused('root = Card("a", [Compare(["task:h1"])])', /at least 2/, { self: "me", sees });
  refused('root = Card("a", [Compare(["task:h1", "h1"])])', /twice/, { self: "me", sees });
  refused('root = Card("a", [TaskTests("../../etc")])', /address/, { self: "me", sees });
  // With nobody to ask, nothing but the task itself is visible.
  refused('root = Card("a", [TaskTests("task:h1")])', /not one of your helpers/);
});

test("the summary line is one plain line", () => {
  assert.equal(summaryLine("  Two\nlines\tof it "), "Two lines of it");
  assert.equal(summaryLine(""), null);
  assert.equal(summaryLine(null), null);
  assert.equal(summaryLine("x".repeat(900)).length, LIMITS.summary);
});

// ── Forms ────────────────────────────────────────────────────────────

const FORM = [
  "root = Form([where, ttl, when, tags, why])",
  'where = Choice("store", "Where should the cache live?", ["In memory", "Redis", "On disk"], {required: true})',
  'ttl = NumberField("ttl_seconds", "Seconds before an entry expires", {min: 1, max: 86400, whole: true})',
  'when = DateField("ship_by", "Ship by", {min: "2026-01-01"})',
  'tags = Choice("areas", "Which areas?", ["API", "Web", "Jobs"], {multi: true, max: 2})',
  'why = TextField("notes", "Anything else?", {long: true})',
].join("\n");

test("a form reads into its fields", () => {
  const r = readForm(FORM);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.form.fields, [
    { type: "choice", name: "store", label: "Where should the cache live?", options: ["In memory", "Redis", "On disk"], required: true },
    { type: "number", name: "ttl_seconds", label: "Seconds before an entry expires", required: false, min: 1, max: 86400, whole: true },
    { type: "date", name: "ship_by", label: "Ship by", required: false, min: "2026-01-01" },
    { type: "choice", name: "areas", label: "Which areas?", options: ["API", "Web", "Jobs"], required: false, multi: true, max: 2 },
    { type: "text", name: "notes", label: "Anything else?", required: false, max: LIMITS.fieldText, long: true },
  ]);
});

test("a form holds fields and nothing else", () => {
  const bad = (source, pattern) => {
    const r = readForm(source);
    assert.equal(r.ok, false, source);
    assert.match(r.error, pattern);
  };
  bad('root = Form([Text("hello")])', /does not belong in a form/);
  bad('root = Form([Link("x", "https://example.com/")])', /does not belong in a form/);
  bad('root = Form([Button("Approve")])', /no component Button/);
  bad("root = Form([])", /list of fields/);
  bad('root = Card("a", [])', /does not belong in a form/);
  bad('root = Form([TextField("a b", "x")])', /short name/);
  bad('root = Form([TextField("a", "x"), TextField("A", "y")])', /two fields are named a/);
  bad('root = Form([TextField("a", "x", {pattern: ".*"})])', /no rule "pattern"/);
  bad('root = Form([TextField("a", "x", {max: 99999})])', /max is a length/);
  bad('root = Form([NumberField("a", "x", {min: 5, max: 1})])', /min is above max/);
  bad('root = Form([DateField("a", "x", {min: "2026-02-30"})])', /min is a date/);
  bad('root = Form([Choice("a", "x", ["only"])])', /two or more/);
  bad(`root = Form([${Array.from({ length: LIMITS.fields + 1 }, (_v, i) => `TextField("f${i}", "x")`).join(",")}])`, /at most 8 fields/);
});

test("a form's choices cannot be worded as an approval", () => {
  for (const word of ["Approve", "approve", "Allow", "Allow once", "Always allow", "Deny", "Merge", "Merge as one commit", "Run it", "Allow for this task", "Yes, merge", "Approve."]) {
    const r = readForm(`root = Form([Choice("a", "Go on?", [${JSON.stringify(word)}, "Something else"])])`);
    assert.equal(r.ok, false, word);
    assert.match(r.error, /approves nothing/);
  }
  assert.equal(readForm('root = Form([Choice("a", "Which?", ["Merge the two caches", "Keep both"])])').ok, true);
});

test("answers are checked against the form the board holds", () => {
  const { form } = readForm(FORM);
  const ok = checkAnswers(form, { store: "Redis", ttl_seconds: "60", ship_by: "2026-03-01", areas: ["Jobs", "API"], notes: "  go on  ", extra: "ignored" });
  assert.deepEqual(ok, { ok: true, values: { store: "Redis", ttl_seconds: 60, ship_by: "2026-03-01", areas: ["API", "Jobs"], notes: "go on" } });
  assert.deepEqual(checkAnswers(form, { store: "Redis" }), { ok: true, values: { store: "Redis", ttl_seconds: null, ship_by: null, areas: [], notes: null } });

  const bad = (input) => checkAnswers(form, input).errors;
  assert.deepEqual(bad({}), { store: "needs an answer" });
  assert.deepEqual(bad(null), { store: "needs an answer" });
  assert.deepEqual(bad({ store: "Approve" }), { store: "is one of the choices" });
  assert.deepEqual(bad({ store: ["Redis"] }), { store: "is one of the choices" });
  assert.deepEqual(bad({ store: "Redis", ttl_seconds: 0 }), { ttl_seconds: "is at least 1" });
  assert.deepEqual(bad({ store: "Redis", ttl_seconds: 1.5 }), { ttl_seconds: "is a whole number" });
  assert.deepEqual(bad({ store: "Redis", ttl_seconds: "1e9" }), { ttl_seconds: "is a number" });
  assert.deepEqual(bad({ store: "Redis", ship_by: "2025-12-31" }), { ship_by: "is 2026-01-01 or later" });
  assert.deepEqual(bad({ store: "Redis", ship_by: "tomorrow" }), { ship_by: "is a date" });
  assert.deepEqual(bad({ store: "Redis", areas: ["API", "Web", "Jobs"] }), { areas: "takes at most 2" });
  assert.deepEqual(bad({ store: "Redis", areas: ["Nope"] }), { areas: "is one of the choices" });
  assert.deepEqual(bad({ store: "Redis", notes: "x".repeat(LIMITS.fieldText + 1) }), { notes: `is at most ${LIMITS.fieldText} characters` });
  assert.deepEqual(bad({ store: "Redis", notes: { toString: () => "x" } }), { notes: "is text" });
});

test("an answer is one message: readable lines, then JSON by field name", () => {
  const { form } = readForm(FORM);
  const { values } = checkAnswers(form, { store: "Redis", ttl_seconds: 60, areas: ["API"], notes: "two\nlines" });
  const text = answerText(form, values);
  assert.match(text, /^My answers:\n- Where should the cache live\?: Redis\n- Seconds before an entry expires: 60\n- Ship by: \(left empty\)\n- Which areas\?: API\n- Anything else\?: two\n {2}lines\n\n/);
  assert.deepEqual(JSON.parse(text.split("\n").at(-1)), { store: "Redis", ttl_seconds: 60, ship_by: null, areas: ["API"], notes: "two\nlines" });
});

test("the largest answer a form can give still fits one inbox message", () => {
  const fields = Array.from({ length: LIMITS.fields }, (_v, i) => `TextField("f${i}", "${"l".repeat(LIMITS.label)}", {long: true})`).join(",");
  const { form } = readForm(`root = Form([${fields}])`);
  const full = Object.fromEntries(form.fields.map((f) => [f.name, "x".repeat(LIMITS.fieldText)]));
  assert.match(Object.values(checkAnswers(form, full).errors)[0], /too long for one message/);
  // Quotes and line breaks cost more as JSON than they do typed: the check is on what is sent.
  const quotes = Object.fromEntries(form.fields.map((f) => [f.name, '"\n'.repeat(250)]));
  assert.equal(checkAnswers(form, quotes).ok, false);
  const some = Object.fromEntries(form.fields.map((f) => [f.name, "x".repeat(300)]));
  const checked = checkAnswers(form, some);
  assert.equal(checked.ok, true);
  assert.ok(answerText(form, checked.values).length <= LIMITS.answer);
  assert.ok(LIMITS.answer < 8_000, "under the inbox's message limit");
});

// ── What it costs to tell the agent ──────────────────────────────────

test("the spec in the tool descriptions keeps to its budget, and names every component", () => {
  assert.ok(approxTokens(CARD_SPEC) <= 140, `the card spec is about ${approxTokens(CARD_SPEC)} tokens`);
  assert.ok(approxTokens(FORM_SPEC) <= 70, `the form spec is about ${approxTokens(FORM_SPEC)} tokens`);
  // Every component is named with every request; all of their arguments come with the first refusal.
  for (const name of ["Card", "Section", "Text", "Stat", "Table", "Steps", "Callout", "Diff", "Tests", "Code", "Link", "TaskTests", "HelperStatus", "Compare"]) {
    assert.match(CARD_SPEC, new RegExp(`\\b${name}\\b`), name);
    assert.ok(CARD_HELP.includes(`${name}(`), name);
  }
  for (const name of ["Form", "TextField", "NumberField", "DateField", "Choice"]) {
    assert.match(FORM_SPEC, new RegExp(`\\b${name}\\b`), name);
    assert.ok(FORM_HELP.includes(`${name}(`), name);
  }
});

test("the examples the agent is given are themselves read", () => {
  const lines = (help) => help.split("An example:\n")[1];
  assert.equal(readCard(lines(CARD_HELP), { self: "me" }).ok, true, readCard(lines(CARD_HELP), { self: "me" }).error);
  assert.equal(readForm(lines(FORM_HELP)).ok, true, readForm(lines(FORM_HELP)).error);
});

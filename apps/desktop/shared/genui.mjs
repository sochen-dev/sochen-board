/**
 * Cards an agent can show in its thread, and forms it can ask the person
 * with (the show_ui and ask_person tools, main/inbox-mcp.mjs).
 *
 * The agent writes OpenUI Lang (https://www.openui.com/docs/openui-lang):
 * one `name = Component(args)` statement per line, positional arguments,
 * references by name, `root` the entry. Only the part of it a card needs
 * is read here: values and the components below. There is no state, no
 * expression, no query, no action: a card shows, and a form asks.
 *
 * Read once, in the main process, into a plain tree of the components
 * listed here and nothing else. The page draws that tree; it never sees
 * what the agent wrote. Text stays text (no markdown, no HTML), a link is
 * https only, and everything has a size: source, components, rows, depth.
 * Whatever does not read is refused with a sentence the agent can act on,
 * and the page shows the card's one-line summary instead.
 *
 * No OpenUI package is loaded: @openuidev/lang-core sends telemetry from an
 * install script and (when a variable allows it) from its parser, and this
 * app makes no connections of its own.
 */

export const LIMITS = {
  source: 6_000, // characters of OpenUI Lang in one card or form
  summary: 200, // the one-line summary
  statements: 80,
  nodes: 60, // components in one card
  nesting: 12, // values inside values
  title: 120,
  text: 1_200,
  cell: 200,
  columns: 8,
  rows: 30,
  steps: 20,
  files: 30,
  tests: 40,
  code: 4_000,
  codeLines: 80,
  stat: 48,
  label: 160,
  url: 500,
  compare: 4, // helpers side by side
  fields: 8,
  options: 12,
  option: 80,
  fieldText: 1_000, // what a person may type into one text field
  answer: 7_500, // a whole answer as the agent gets it: it travels as one inbox message
};

/** A refusal written for the agent: what is wrong, and where. */
export class UiError extends Error {}

// ── Reading the text ─────────────────────────────────────────────────

const PUNCT = "=()[]{},:";
const NOT_HERE = {
  $: "state ($name) is not available: write the value itself",
  "@": "functions and actions (@Name) are not available: a card only shows",
  "'": "strings use double quotes",
  "`": "strings use double quotes",
};

function tokenize(source) {
  const out = [];
  let i = 0;
  let line = 1;
  const fail = (message) => {
    throw new UiError(`line ${line}: ${message}`);
  };
  while (i < source.length) {
    const c = source[i];
    if (c === "\n") {
      out.push({ t: "nl", line });
      line++;
      i++;
    } else if (c === " " || c === "\t" || c === "\r") {
      i++;
    } else if (c === '"') {
      let text = "";
      i++;
      for (;;) {
        if (i >= source.length || source[i] === "\n") fail("a string is not closed");
        const d = source[i++];
        if (d === '"') break;
        if (d !== "\\") {
          text += d;
          continue;
        }
        const e = source[i++];
        if (e === "n") text += "\n";
        else if (e === "t") text += "\t";
        else if (e === "r") text += "";
        else if (e === "u" && /^[0-9a-fA-F]{4}$/.test(source.slice(i, i + 4))) {
          text += String.fromCharCode(parseInt(source.slice(i, i + 4), 16));
          i += 4;
        } else if (e === '"' || e === "\\" || e === "/") text += e;
        else fail(`\\${e ?? ""} is not an escape: use \\" \\\\ \\n or \\t`);
      }
      out.push({ t: "str", v: text, line });
    } else if (/[0-9]/.test(c) || (c === "-" && /[0-9]/.test(source[i + 1] ?? ""))) {
      const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(source.slice(i, i + 40));
      out.push({ t: "num", v: Number(m[0]), line });
      i += m[0].length;
    } else if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i, i + 80));
      out.push({ t: "id", v: m[0], line });
      i += m[0].length;
    } else if (PUNCT.includes(c)) {
      out.push({ t: c, line });
      i++;
    } else if (NOT_HERE[c]) {
      fail(NOT_HERE[c]);
    } else if ("+-*/%<>!&|?.".includes(c)) {
      fail("expressions are not available: write the value itself");
    } else {
      fail(`unexpected ${JSON.stringify(c)}`);
    }
  }
  out.push({ t: "end", line });
  return out;
}

/** The statements of a program: name → expression. */
function parse(source) {
  const tokens = tokenize(source);
  let at = 0;
  let depth = 0;
  const peek = () => {
    // Inside brackets a line break is only space.
    while (depth > 0 && tokens[at].t === "nl") at++;
    return tokens[at];
  };
  const take = () => {
    const tok = peek();
    at++;
    return tok;
  };
  const fail = (tok, message) => {
    throw new UiError(`line ${tok.line}: ${message}`);
  };
  const expect = (t, what) => {
    const tok = take();
    if (tok.t !== t) fail(tok, `expected ${what}`);
    return tok;
  };
  const list = (close, item) => {
    const items = [];
    depth++;
    if (depth > LIMITS.nesting) fail(peek(), `values are nested more than ${LIMITS.nesting} deep`);
    while (peek().t !== close) {
      items.push(item());
      if (peek().t === ",") take();
      else if (peek().t !== close) fail(peek(), `expected , or ${close}`);
    }
    depth--;
    take();
    return items;
  };
  const expr = () => {
    const tok = take();
    if (tok.t === "str" || tok.t === "num") return { k: "val", v: tok.v };
    if (tok.t === "[") return { k: "arr", items: list("]", expr), line: tok.line };
    if (tok.t === "{") {
      const entries = list("}", () => {
        const key = take();
        if (key.t !== "id" && key.t !== "str") fail(key, "expected a key");
        expect(":", `: after ${key.v}`);
        return [key.v, expr()];
      });
      return { k: "obj", entries, line: tok.line };
    }
    if (tok.t === "id") {
      if (tok.v === "true" || tok.v === "false") return { k: "val", v: tok.v === "true" };
      if (tok.v === "null") return { k: "val", v: null };
      if (tokens[at].t === "(") {
        take();
        const args = list(")", () => {
          const first = peek();
          if (first.t === "id" && tokens[at + 1]?.t === ":") fail(first, `arguments are positional: write the value, not ${first.v}: value`);
          return expr();
        });
        return { k: "call", name: tok.v, args, line: tok.line };
      }
      return { k: "ref", name: tok.v, line: tok.line };
    }
    return fail(tok, "expected a value");
  };

  const statements = new Map();
  for (;;) {
    while (tokens[at].t === "nl") at++;
    if (tokens[at].t === "end") break;
    const name = expect("id", "a name, as in `root = Card(...)`");
    expect("=", `= after ${name.v}`);
    const value = expr();
    const after = tokens[at];
    if (after.t !== "nl" && after.t !== "end") fail(after, "one statement per line");
    if (statements.has(name.v)) fail(name, `${name.v} is defined twice`);
    if (statements.size >= LIMITS.statements) fail(name, `a card has at most ${LIMITS.statements} statements`);
    statements.set(name.v, value);
  }
  return statements;
}

// ── From values to components ────────────────────────────────────────

const made = new WeakSet(); // the components this module built: an object an agent wrote is never one

// Zero-width characters too: "Sochen\u200bBoard" must read as what it looks like.
const clean = (text) => String(text).replace(/\r\n?/g, "\n").replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‎‏‪-‮⁦-⁩]/g, "");
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const oneLine = (text) => clean(text).replace(/\s+/g, " ").trim();

/**
 * Whether an agent's text speaks as the board. Only the board's own parts say Sochen Board, in chrome a card
 * cannot draw (renderer Cards.tsx Measured); an agent's words and figures may not borrow its name.
 */
const BOARD_NAME = /sochen[\s_-]*board/i;
export const namesBoard = (text) => BOARD_NAME.test(clean(String(text ?? "")).replace(/\s+/g, " "));
const NAMES_BOARD = 'may not name Sochen Board: only the board\'s own parts speak for it (TaskTests("self") shows its check)';

/** How a value reads in a refusal. */
const kindOf = (v) => (v === null ? "null" : Array.isArray(v) ? "a list" : made.has(v) ? `a ${v.t}` : typeof v === "object" ? "an object" : typeof v === "string" ? "a string" : `a ${typeof v}`);

function reader(cx, where) {
  const fail = (message) => {
    throw new UiError(`${where}: ${message}`);
  };
  const r = {
    fail,
    /** Text on one line: a string, or a number or boolean written out. */
    line(v, what, max, { optional = false } = {}) {
      if (v === undefined || v === null) return optional ? null : fail(`${what} is missing`);
      if (typeof v !== "string" && typeof v !== "boolean" && !(typeof v === "number" && Number.isFinite(v))) fail(`${what} is text, not ${kindOf(v)}`);
      const text = oneLine(v);
      if (!text && !optional) fail(`${what} is empty`);
      if (namesBoard(text)) fail(`${what} ${NAMES_BOARD}`);
      return text ? clip(text, max) : null;
    },
    /** Text that keeps its line breaks. */
    block(v, what, max) {
      if (typeof v !== "string") fail(`${what} is text, not ${kindOf(v)}`);
      const text = clean(v).trim();
      if (!text) fail(`${what} is empty`);
      if (namesBoard(text)) fail(`${what} ${NAMES_BOARD}`);
      if (text.length > max) cx.notes.push(`${where}: ${what} was cut to ${max.toLocaleString("en")} characters`);
      return clip(text, max);
    },
    count(v, what) {
      if (!Number.isInteger(v) || v < 0 || v > 9_999_999) fail(`${what} is a whole number from 0, not ${typeof v === "number" ? v : kindOf(v)}`);
      return v;
    },
    oneOf(v, what, words, aliases = {}, fallback) {
      if (v === undefined || v === null) return fallback ?? fail(`${what} is one of ${words.map((w) => `"${w}"`).join(", ")}`);
      const word = typeof v === "string" ? v.trim().toLowerCase() : v;
      const hit = words.includes(word) ? word : aliases[word];
      return hit ?? fail(`${what} is one of ${words.map((w) => `"${w}"`).join(", ")}, not ${typeof v === "string" ? JSON.stringify(clip(v, 30)) : kindOf(v)}`);
    },
    list(v, what, max, { min = 0 } = {}) {
      if (!Array.isArray(v)) fail(`${what} is a list in [ ], not ${kindOf(v)}`);
      if (v.length < min) fail(`${what} needs at least ${min}`);
      if (v.length > max) {
        cx.notes.push(`${where}: only the first ${max} of ${v.length} ${what} are shown`);
        return { items: v.slice(0, max), more: v.length - max };
      }
      return { items: v, more: 0 };
    },
    children(v, allowed) {
      if (!Array.isArray(v)) fail(`its children are a list in [ ], not ${kindOf(v)}`);
      return v.map((child, i) => {
        if (!made.has(child)) fail(`child ${i + 1} is ${kindOf(child)}, not a component: text goes in Text("…")`);
        if (!allowed.includes(child.t)) fail(`${child.t} cannot go inside ${where.split(" ")[0]}`);
        return child;
      });
    },
    max(args, n) {
      if (args.length > n) fail(`takes at most ${n} argument${n === 1 ? "" : "s"}, not ${args.length}`);
    },
  };
  return r;
}

const node = (t, props) => {
  const n = { t, ...props };
  made.add(n);
  return n;
};

const STATUS = { completed: "done", complete: "done", finished: "done", in_progress: "doing", active: "doing", now: "doing", pending: "todo", open: "todo", next: "todo" };
const TONE = { success: "ok", good: "ok", warning: "warn", caution: "warn", error: "bad", danger: "bad", fail: "bad", note: "info", tip: "info" };
const RESULT = { passed: "pass", ok: "pass", failed: "fail", error: "fail", skipped: "skip", todo: "skip" };

const LEAVES = ["Text", "Stat", "Table", "Steps", "Callout", "Diff", "Tests", "Code", "Link", "TaskTests", "HelperStatus", "Compare"];

/** A task address in a live component, checked against what the calling task may see. */
function taskRef(cx, r, v, what, { helpersOnly = false } = {}) {
  if (typeof v !== "string") r.fail(`${what} is an address like "task:1a2b3c", not ${kindOf(v)}`);
  const word = v.trim();
  const id = word === "self" ? cx.self : /^(?:task:)?([\w-]{1,64})$/.exec(word)?.[1];
  if (!id) r.fail(`${what} is an address like "task:1a2b3c"${helpersOnly ? "" : ' or "self"'}`);
  if (id === cx.self) {
    if (helpersOnly) r.fail("is for your helpers, not this task itself");
  } else if (!cx.sees(id)) {
    r.fail(`${clip(word, 40)} is not one of your helpers. list_helpers lists them.`);
  }
  if (!cx.tasks.includes(id)) cx.tasks.push(id);
  return id;
}

/** The components of a card. Each takes its arguments in order and gives the tree's node. */
const CARD = {
  Card(a, r) {
    r.max(a, 2);
    return node("Card", { title: r.line(a[0], "the title", LIMITS.title), children: r.children(a[1] ?? [], ["Section", ...LEAVES]) });
  },
  Section(a, r) {
    r.max(a, 2);
    return node("Section", { title: r.line(a[0], "the title", LIMITS.title), children: r.children(a[1] ?? [], LEAVES) });
  },
  Text(a, r) {
    r.max(a, 1);
    return node("Text", { text: r.block(a[0], "the text", LIMITS.text) });
  },
  Stat(a, r) {
    r.max(a, 3);
    const note = r.line(a[2], "the note", LIMITS.cell, { optional: true });
    return node("Stat", { label: r.line(a[0], "the label", LIMITS.stat), value: r.line(a[1], "the value", LIMITS.stat), ...(note ? { note } : {}) });
  },
  Table(a, r) {
    r.max(a, 2);
    const head = r.list(a[0], "columns", LIMITS.columns, { min: 1 });
    if (head.more) r.fail(`a table has at most ${LIMITS.columns} columns`);
    const columns = head.items.map((c, i) => r.line(c, `column ${i + 1}`, LIMITS.cell));
    const body = r.list(a[1] ?? [], "rows", LIMITS.rows);
    const rows = body.items.map((row, i) => {
      if (!Array.isArray(row)) r.fail(`row ${i + 1} is a list of cells in [ ], not ${kindOf(row)}`);
      if (row.length > columns.length) r.fail(`row ${i + 1} has ${row.length} cells for ${columns.length} columns`);
      return columns.map((_c, j) => r.line(row[j], `row ${i + 1}, cell ${j + 1}`, LIMITS.cell, { optional: true }) ?? "");
    });
    return node("Table", { columns, rows, ...(body.more ? { more: body.more } : {}) });
  },
  Steps(a, r) {
    r.max(a, 1);
    const { items, more } = r.list(a[0], "steps", LIMITS.steps, { min: 1 });
    return node("Steps", {
      items: items.map((s, i) => {
        const [text, status] = Array.isArray(s) ? s : [s];
        return { text: r.line(text, `step ${i + 1}`, LIMITS.cell), status: r.oneOf(status, `step ${i + 1}'s status`, ["done", "doing", "todo"], STATUS, "todo") };
      }),
      ...(more ? { more } : {}),
    });
  },
  Callout(a, r) {
    r.max(a, 2);
    return node("Callout", { text: r.block(a[0], "the text", LIMITS.text), tone: r.oneOf(a[1], "the tone", ["info", "ok", "warn", "bad"], TONE, "info") });
  },
  Diff(a, r) {
    r.max(a, 1);
    const { items, more } = r.list(a[0], "files", LIMITS.files, { min: 1 });
    return node("Diff", {
      files: items.map((f, i) => {
        if (!Array.isArray(f)) r.fail(`file ${i + 1} is [path, added, removed], not ${kindOf(f)}`);
        return { path: r.line(f[0], `file ${i + 1}'s path`, LIMITS.cell), added: r.count(f[1] ?? 0, `file ${i + 1}'s added lines`), removed: r.count(f[2] ?? 0, `file ${i + 1}'s removed lines`) };
      }),
      ...(more ? { more } : {}),
    });
  },
  Tests(a, r) {
    r.max(a, 1);
    const { items, more } = r.list(a[0], "tests", LIMITS.tests, { min: 1 });
    return node("Tests", {
      items: items.map((x, i) => {
        if (!Array.isArray(x)) r.fail(`test ${i + 1} is [name, "pass" | "fail" | "skip"], not ${kindOf(x)}`);
        const note = r.line(x[2], `test ${i + 1}'s note`, LIMITS.cell, { optional: true });
        return { name: r.line(x[0], `test ${i + 1}'s name`, LIMITS.cell), status: r.oneOf(x[1], `test ${i + 1}'s result`, ["pass", "fail", "skip"], RESULT), ...(note ? { note } : {}) };
      }),
      ...(more ? { more } : {}),
    });
  },
  Code(a, r) {
    r.max(a, 2);
    let text = r.block(a[0], "the code", LIMITS.code);
    const lines = text.split("\n");
    if (lines.length > LIMITS.codeLines) text = `${lines.slice(0, LIMITS.codeLines).join("\n")}\n…`;
    const lang = r.line(a[1], "the language", 24, { optional: true });
    return node("Code", { text, ...(lang ? { lang } : {}) });
  },
  Link(a, r) {
    r.max(a, 2);
    const url = safeLink(a[1]);
    if (!url) r.fail("the address is an https:// link, without a user name or password");
    return node("Link", { label: r.line(a[0], "the label", LIMITS.option), url });
  },
  TaskTests(a, r, cx) {
    r.max(a, 1);
    return node("TaskTests", { task: taskRef(cx, r, a[0] ?? "self", "the task") });
  },
  HelperStatus(a, r, cx) {
    r.max(a, 1);
    return node("HelperStatus", { task: taskRef(cx, r, a[0], "the helper", { helpersOnly: true }) });
  },
  Compare(a, r, cx) {
    r.max(a, 1);
    const { items, more } = r.list(a[0], "helpers", LIMITS.compare, { min: 2 });
    if (more) r.fail(`compares at most ${LIMITS.compare} helpers`);
    const tasks = items.map((x, i) => taskRef(cx, r, x, `helper ${i + 1}`, { helpersOnly: true }));
    if (new Set(tasks).size !== tasks.length) r.fail("names a helper twice");
    return node("Compare", { tasks });
  },
};

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (s) => DATE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);

/**
 * The app's own words for saying yes to something. A form's choices may not be these: what the
 * person picks in a form goes back to the agent as a message and approves nothing, and it must
 * not read as if it did.
 */
const APPROVAL_WORDS = /^(approve|approved|approve it|allow|allow once|allow always|always allow|allow for this task|deny|merge|merge it|merge as one commit|run it|don'?t run|grant|permit|deliver|send|yes,? merge)$/i;

function rules(r, v, allowed) {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v) || made.has(v)) r.fail(`its rules are an object like {required: true}, not ${kindOf(v)}`);
  for (const k of Object.keys(v)) if (!allowed.includes(k)) r.fail(`has no rule "${clip(k, 24)}": it takes ${allowed.join(", ")}`);
  if (v.required !== undefined && typeof v.required !== "boolean") r.fail("required is true or false");
  return v;
}

function field(type, a, r, extra) {
  const name = typeof a[0] === "string" ? a[0].trim() : "";
  if (!NAME.test(name)) r.fail('its first argument is a short name for the answer, like "start_date": letters, digits and _');
  return node("Field", { type, name, label: r.line(a[1], "the label", LIMITS.label), ...extra });
}

const bound = (r, v, what) => {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) r.fail(`${what} is a number`);
  return v;
};

/** The components of a form: its fields, and nothing that shows. */
const FORM = {
  Form(a, r) {
    r.max(a, 1);
    if (!Array.isArray(a[0]) || !a[0].length) r.fail("takes a list of fields in [ ]");
    if (a[0].length > LIMITS.fields) r.fail(`a form has at most ${LIMITS.fields} fields; ask the rest later`);
    const fields = a[0].map((f, i) => (made.has(f) && f.t === "Field" ? f : r.fail(`field ${i + 1} is ${kindOf(f)}, not a field`)));
    const names = fields.map((f) => f.name.toLowerCase());
    const twice = names.find((n, i) => names.indexOf(n) !== i);
    if (twice) r.fail(`two fields are named ${twice}`);
    return node("Form", { fields });
  },
  TextField(a, r) {
    r.max(a, 3);
    const o = rules(r, a[2], ["required", "max", "long"]);
    const max = bound(r, o.max, "max");
    if (max !== undefined && (!Number.isInteger(max) || max < 1 || max > LIMITS.fieldText)) r.fail(`max is a length from 1 to ${LIMITS.fieldText}`);
    if (o.long !== undefined && typeof o.long !== "boolean") r.fail("long is true or false");
    return field("text", a, r, { required: o.required === true, max: max ?? (o.long ? LIMITS.fieldText : 200), ...(o.long ? { long: true } : {}) });
  },
  NumberField(a, r) {
    r.max(a, 3);
    const o = rules(r, a[2], ["required", "min", "max", "whole"]);
    const min = bound(r, o.min, "min");
    const max = bound(r, o.max, "max");
    if (min !== undefined && max !== undefined && min > max) r.fail("min is above max");
    if (o.whole !== undefined && typeof o.whole !== "boolean") r.fail("whole is true or false");
    return field("number", a, r, { required: o.required === true, ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}), ...(o.whole ? { whole: true } : {}) });
  },
  DateField(a, r) {
    r.max(a, 3);
    const o = rules(r, a[2], ["required", "min", "max"]);
    for (const k of ["min", "max"]) if (o[k] !== undefined && !(typeof o[k] === "string" && validDate(o[k]))) r.fail(`${k} is a date like "2026-12-31"`);
    if (o.min && o.max && o.min > o.max) r.fail("min is after max");
    return field("date", a, r, { required: o.required === true, ...(o.min ? { min: o.min } : {}), ...(o.max ? { max: o.max } : {}) });
  },
  Choice(a, r) {
    r.max(a, 4);
    if (!Array.isArray(a[2]) || a[2].length < 2) r.fail("its third argument is the list of choices, two or more");
    if (a[2].length > LIMITS.options) r.fail(`takes at most ${LIMITS.options} choices`);
    const options = a[2].map((x, i) => r.line(x, `choice ${i + 1}`, LIMITS.option));
    if (new Set(options.map((x) => x.toLowerCase())).size !== options.length) r.fail("lists a choice twice");
    const word = options.find((x) => APPROVAL_WORDS.test(x.replace(/[.!]+$/, "")));
    if (word) r.fail(`"${word}" is one of the app's own words for approving something. A form only asks: what the person picks comes back to you as a message and approves nothing. Say what each choice means instead, like "Use the cache".`);
    const o = rules(r, a[3], ["required", "multi", "max"]);
    if (o.multi !== undefined && typeof o.multi !== "boolean") r.fail("multi is true or false");
    const max = bound(r, o.max, "max");
    if (max !== undefined && (!o.multi || !Number.isInteger(max) || max < 1)) r.fail("max is how many may be picked, with multi: true");
    return field("choice", a, r, { options, required: o.required === true, ...(o.multi ? { multi: true, ...(max !== undefined ? { max: Math.min(max, options.length) } : {}) } : {}) });
  },
};

/** Evaluate a program's `root` with one table of components. */
function build(source, table, rootName, cx) {
  if (typeof source !== "string" || !source.trim()) throw new UiError(`write the ${rootName === "Form" ? "form" : "card"}: \`root = ${rootName}(…)\``);
  if (source.length > LIMITS.source) throw new UiError(`${source.length.toLocaleString("en")} characters is too long: at most ${LIMITS.source.toLocaleString("en")}. Show less, or split it.`);
  // A fence around the whole thing is a habit, not a mistake worth a round trip.
  const text = source.replace(/^\s*```[\w-]*\s*\n/, "").replace(/\n\s*```\s*$/, "");
  const statements = parse(text);
  if (!statements.has("root")) throw new UiError(`there is no \`root = ${rootName}(…)\` line`);
  const done = new Map();
  const open = [];
  const used = new Set(["root"]);
  let count = 0;
  const ev = (e) => {
    if (e.k === "val") return e.v;
    if (e.k === "arr") return e.items.map(ev);
    if (e.k === "obj") {
      const o = Object.create(null);
      for (const [k, v] of e.entries) o[k] = ev(v);
      return { ...o };
    }
    if (e.k === "ref") {
      if (!statements.has(e.name)) throw new UiError(`line ${e.line}: ${e.name} is not defined${table[e.name] ? `: a component is written ${e.name}(…)` : ""}`);
      if (open.includes(e.name)) throw new UiError(`line ${e.line}: ${e.name} refers to itself`);
      used.add(e.name);
      if (!done.has(e.name)) {
        open.push(e.name);
        done.set(e.name, ev(statements.get(e.name)));
        open.pop();
      }
      return done.get(e.name);
    }
    const make = Object.hasOwn(table, e.name) ? table[e.name] : null;
    if (!make) {
      const other = Object.hasOwn(CARD, e.name) || Object.hasOwn(FORM, e.name);
      throw new UiError(`line ${e.line}: ${other ? `${e.name} does not belong in a ${rootName === "Form" ? "form: a form has only fields" : "card: to ask something, use ask_person with a form"}` : `there is no component ${clip(e.name, 40)}`}. The components are: ${Object.keys(table).join(", ")}.`);
    }
    const args = e.args.map(ev);
    return make(args, reader(cx, `${e.name} (line ${e.line})`), cx);
  };
  open.push("root");
  const root = ev(statements.get("root"));
  if (!made.has(root) || root.t !== rootName) throw new UiError(`root is a ${rootName}: \`root = ${rootName}(…)\``);
  // A node used twice is drawn twice: count them as drawn, so a small program cannot stand for a huge card.
  const walk = (n) => {
    if (++count > LIMITS.nodes) throw new UiError(`a card has at most ${LIMITS.nodes} components: show less, or split it`);
    for (const child of n.children ?? n.fields ?? []) walk(child);
  };
  walk(root);
  const unused = [...statements.keys()].filter((n) => !used.has(n));
  if (unused.length) cx.notes.push(`not shown, because nothing refers to ${unused.length === 1 ? "it" : "them"}: ${unused.slice(0, 8).join(", ")}`);
  return JSON.parse(JSON.stringify(root));
}

/**
 * Read a card. `self` is the calling task's id and `sees(id)` whether it may name that task in a
 * live component (its own helpers; main/cards.mjs asks the crew).
 * → { ok: true, root, tasks, notes } or { ok: false, error }
 */
export function readCard(source, { self = null, sees = () => false } = {}) {
  const cx = { self, sees, tasks: [], notes: [] };
  try {
    return { ok: true, root: build(source, CARD, "Card", cx), tasks: cx.tasks, notes: cx.notes };
  } catch (err) {
    if (err instanceof UiError) return { ok: false, error: err.message };
    throw err;
  }
}

/** Read a form. → { ok: true, form: { fields }, notes } or { ok: false, error } */
export function readForm(source) {
  const cx = { self: null, sees: () => false, tasks: [], notes: [] };
  try {
    const root = build(source, FORM, "Form", cx);
    return { ok: true, form: { fields: root.fields.map(({ t: _t, ...f }) => f) }, notes: cx.notes };
  } catch (err) {
    if (err instanceof UiError) return { ok: false, error: err.message };
    throw err;
  }
}

/** The one-line summary a card falls back to: plain, one line, short. Null when there is none. */
export function summaryLine(text) {
  if (typeof text !== "string") return null;
  const line = oneLine(text);
  return line ? clip(line, LIMITS.summary) : null;
}

/** An https address as it would be opened, or null: no other scheme, no user name or password, no control characters. */
export function safeLink(url) {
  if (typeof url !== "string" || url.length > LIMITS.url || /[\u0000- \u007f]/.test(url.trim())) return null;
  let u;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || !u.hostname.includes(".")) return null;
  return u.href;
}

// ── A form's answer ──────────────────────────────────────────────────

/**
 * Check what the person filled in against the form the board holds (never one the page sends).
 * → { ok: true, values } with one entry per field, or { ok: false, errors: { field: reason } }
 */
export function checkAnswers(form, input) {
  const given = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const values = {};
  const errors = {};
  for (const f of form?.fields ?? []) {
    const raw = Object.hasOwn(given, f.name) ? given[f.name] : undefined;
    const empty = raw === undefined || raw === null || raw === "" || (Array.isArray(raw) && !raw.length);
    if (empty) {
      if (f.required) errors[f.name] = "needs an answer";
      values[f.name] = f.type === "choice" && f.multi ? [] : null;
      continue;
    }
    if (f.type === "text") {
      const text = typeof raw === "string" ? clean(raw).trim() : "";
      if (!text) errors[f.name] = f.required ? "needs an answer" : "is text";
      else if (text.length > f.max) errors[f.name] = `is at most ${f.max} characters`;
      values[f.name] = text || null;
    } else if (f.type === "number") {
      const n = typeof raw === "number" ? raw : typeof raw === "string" && /^-?\d+(\.\d+)?$/.test(raw.trim()) ? Number(raw) : NaN;
      if (!Number.isFinite(n)) errors[f.name] = "is a number";
      else if (f.whole && !Number.isInteger(n)) errors[f.name] = "is a whole number";
      else if (f.min !== undefined && n < f.min) errors[f.name] = `is at least ${f.min}`;
      else if (f.max !== undefined && n > f.max) errors[f.name] = `is at most ${f.max}`;
      values[f.name] = Number.isFinite(n) ? n : null;
    } else if (f.type === "date") {
      const d = typeof raw === "string" ? raw.trim() : "";
      if (!validDate(d)) errors[f.name] = "is a date";
      else if (f.min && d < f.min) errors[f.name] = `is ${f.min} or later`;
      else if (f.max && d > f.max) errors[f.name] = `is ${f.max} or earlier`;
      values[f.name] = validDate(d) ? d : null;
    } else if (f.multi) {
      const picks = Array.isArray(raw) ? [...new Set(raw)] : [raw];
      if (!picks.every((p) => f.options.includes(p))) errors[f.name] = "is one of the choices";
      else if (f.max !== undefined && picks.length > f.max) errors[f.name] = `takes at most ${f.max}`;
      values[f.name] = f.options.filter((o) => picks.includes(o));
    } else {
      if (!f.options.includes(raw)) errors[f.name] = "is one of the choices";
      values[f.name] = f.options.includes(raw) ? raw : null;
    }
  }
  if (!Object.keys(errors).length && answerText(form, values).length > LIMITS.answer) {
    for (const f of form.fields) if (f.type === "text" && values[f.name]) errors[f.name] = "the answers together are too long for one message: shorten the text";
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, values };
}

/** An answer as the person reads it back: one row per field. */
export function answerRows(form, values) {
  return form.fields.map((f) => {
    const v = values[f.name];
    return { label: f.label, value: v === null || v === undefined || (Array.isArray(v) && !v.length) ? "" : Array.isArray(v) ? v.join(", ") : String(v) };
  });
}

/** The answer as the agent gets it: a line per field to read, then the same as one line of JSON, keyed by field name. */
export function answerText(form, values) {
  const rows = answerRows(form, values).map((r) => `- ${r.label}: ${r.value ? r.value.replace(/\n/g, "\n  ") : "(left empty)"}`);
  return `My answers:\n${rows.join("\n")}\n\nThe same as JSON, by field name:\n${JSON.stringify(values)}`;
}

// ── What the agent is told ───────────────────────────────────────────

const SYNTAX = "OpenUI Lang: one `name = Component(…)` per line, positional arguments, strings in double quotes, lists in [ ]; another line's name can be used as a value.";

/** In show_ui's description, sent with every request: every component by name, the common ones with their arguments. */
export const CARD_SPEC = [
  'OpenUI Lang, a `name = X()` line each, from `root = Card("Title", [a, b])`.',
  'Section(title, [..]) Text Stat(label, value, note?) Table([heads], [[cells]]) Steps([[text, "done"|"doing"|"todo"]]) Callout(text, "ok"|"warn"|"bad") Diff Tests Code Link.',
  'Live: TaskTests("self") HelperStatus("task:id") Compare(["task:a", "task:b"]).',
].join(" ");

/** In ask_person's description. */
export const FORM_SPEC = 'Optional `form`, OpenUI Lang: `root = Form([a, b])`, each TextField|NumberField|DateField(name, label, {required?}) or Choice(name, label, [choices], {multi?}). Answers come back by name.';

/** Every component with all its arguments: given with the first refusal, not with every request. */
const CARD_REFERENCE = [
  `${SYNTAX} Start with \`root = Card(title, [children])\`.`,
  'Section(title, [children]) Text(text) Stat(label, value, note?) Table([headers], [[cells]]) Steps([[text, "done"|"doing"|"todo"]]) Callout(text, "info"|"ok"|"warn"|"bad") Diff([[path, added, removed]]) Tests([[name, "pass"|"fail"|"skip"]]) Code(text) Link(label, "https://…")',
  'Live, drawn by the board for this task ("self") or your helpers: TaskTests("task:id") HelperStatus("task:id") Compare(["task:a", "task:b"])',
].join("\n");

const FORM_REFERENCE = `${SYNTAX} \`root = Form([fields])\` with TextField(name, label, {required?, max?, long?}) NumberField(name, label, {required?, min?, max?, whole?}) DateField(name, label, {required?, min?, max?}) Choice(name, label, [choices], {required?, multi?, max?}). The answers come back by field name.`;

/** Given with the first refusal in a task, not with every request: the limits and one worked card. */
export const CARD_HELP = [
  "How a card is written:",
  CARD_REFERENCE,
  `Limits: ${LIMITS.source.toLocaleString("en")} characters, ${LIMITS.nodes} components, a Section only inside the Card, ${LIMITS.rows} table rows of ${LIMITS.columns} columns, ${LIMITS.codeLines} lines of code. Text is plain: no markdown, no HTML, no images. Diff and Tests show the figures you give, marked as yours; TaskTests shows the board's own check.`,
  "An example:",
  'root = Card("Cache layer: where it stands", [facts, steps, note])',
  'facts = Section("So far", [Stat("Files changed", 4), Stat("Tests", "31/31", "by my own run"), TaskTests("self")])',
  'steps = Steps([["Add the cache", "done"], ["Invalidate on write", "doing"], ["Docs", "todo"]])',
  'note = Callout("The TTL is a guess: 60 seconds.", "warn")',
].join("\n");

export const FORM_HELP = [
  "How a form is written:",
  FORM_REFERENCE,
  `Limits: ${LIMITS.fields} fields, ${LIMITS.options} choices each. A form asks; it cannot approve, allow or merge anything, and its choices may not be worded as if it did.`,
  "An example:",
  "root = Form([where, ttl, when])",
  'where = Choice("store", "Where should the cache live?", ["In memory", "Redis", "On disk"], {required: true})',
  'ttl = NumberField("ttl_seconds", "Seconds before an entry expires", {min: 1, max: 86400, whole: true})',
  'when = DateField("ship_by", "Ship by")',
].join("\n");

/**
 * About how many tokens a text costs a model. No tokenizer is shipped: this is characters / 3.2.
 * Measured against a published BPE tokenizer the specs here come to 3.5 to 3.8 characters a
 * token (the card spec: 177 tokens, 195 by this), so a budget kept by this is kept with a
 * tenth to spare for a tokenizer that cuts finer.
 */
export const approxTokens = (text) => Math.ceil(String(text).length / 3.2);

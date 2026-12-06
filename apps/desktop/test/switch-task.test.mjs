/**
 * The facts a switch is written from: which prompts count as the person's
 * own, how git's output reads, and when CLAUDE.md needs the one line that
 * lets Claude Code read AGENTS.md.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { needsQueue } from "../main/needs.mjs";
import { importsAgents, parseChanges, parseCommits, personPrompts, steeringCheck, turnsSince } from "../main/switch-task.mjs";

const ev = (kind, payload, ts = "2026-12-06T10:00:00Z") => ({ kind, payload, ts });

test("the person's prompts are the ones they typed: the first, each reply, each mid-turn message; not another agent's, CI's, a teammate's or a handoff's", () => {
  const events = [
    ev("started", { prompt: "Fix the ack bug" }),
    ev("prompted", { prompt: "add a test" }),
    ev("prompted", { prompt: "message from another agent", from: "inbox" }),
    ev("prompted", { prompt: "CI failed: ...", from: "ci" }),
    ev("prompted", { prompt: "the handoff text", from: "switch" }),
    ev("steer", { how: "now", prompt: "also keep the API" }),
    ev("started", { prompt: "a teammate's words, fenced", handoffFrom: "Riya" }),
    ev("turn", { reply: "not a prompt" }),
    ev("prompted", { prompt: "   " }),
  ];
  assert.deepEqual(personPrompts(events), ["Fix the ack bug", "add a test", "also keep the API"]);
});

test("turns since the switch are counted from the record", () => {
  const events = [ev("turn", {}, "2026-12-06T09:00:00Z"), ev("turn", {}, "2026-12-06T11:00:00Z"), ev("turn", {}, "2026-12-06T12:00:00Z")];
  assert.equal(turnsSince(events, "2026-12-06T10:00:00Z"), 2);
  assert.equal(turnsSince(events, null), 0);
});

test("git's numstat and name-status read into one row per file, with binary and deleted files named", () => {
  const files = parseChanges("3\t1\tsrc/a.ts\n-\t-\tlogo.png\n0\t12\told.txt\n", "M\tsrc/a.ts\nA\tlogo.png\nD\told.txt\n");
  assert.deepEqual(files.map((f) => [f.path, f.added, f.removed, f.binary, f.status]), [
    ["src/a.ts", 3, 1, false, "modified"],
    ["logo.png", 0, 0, true, "added"],
    ["old.txt", 0, 12, false, "deleted"],
  ]);
  assert.deepEqual(parseCommits("abc\tfirst: with a tab\tinside\ndef\tsecond\n"), [{ sha: "abc", subject: "first: with a tab\tinside" }, { sha: "def", subject: "second" }]);
});

test("CLAUDE.md is fixed by one line, only when AGENTS.md exists and the line is missing", () => {
  // No AGENTS.md: nothing to offer.
  assert.equal(steeringCheck({ agents: null, claude: null }), null);
  // CLAUDE.md missing: create it with just the import.
  const created = steeringCheck({ agents: "# Rules\n", claude: null });
  assert.equal(created.action, "create");
  assert.equal(created.after, "@AGENTS.md\n");
  assert.match(created.diff, /^--- \/dev\/null\n\+\+\+ b\/CLAUDE\.md\n@@ -0,0 \+1 @@\n\+@AGENTS\.md\n$/);
  // CLAUDE.md present without the import: the line goes on top, the rest untouched.
  const added = steeringCheck({ agents: "# Rules\n", claude: "# Mine\nUse tabs.\n" });
  assert.equal(added.action, "prepend");
  assert.equal(added.after, "@AGENTS.md\n\n# Mine\nUse tabs.\n");
  assert.match(added.diff, /^\+@AGENTS\.md$/m);
  // Already imported, a symlink, or a file that only names AGENTS.md in a code example: judged correctly.
  assert.equal(steeringCheck({ agents: "x", claude: "@AGENTS.md\n# more" }), null);
  assert.equal(steeringCheck({ agents: "x", claude: "# Mine\n\n@./AGENTS.md\n" }), null);
  assert.equal(steeringCheck({ agents: "x", claude: "# Mine", claudeIsLink: true }), null);
  assert.equal(importsAgents("Use `@AGENTS.md` to import.\n```\n@AGENTS.md\n```\n"), false);
  assert.equal(importsAgents("See AGENTS.md for rules."), false);
  assert.ok(steeringCheck({ agents: "x", claude: "See AGENTS.md for rules." }));
  // An empty CLAUDE.md becomes just the line.
  assert.equal(steeringCheck({ agents: "x", claude: "" }).after, "@AGENTS.md\n");
});

test("a limit hit shows in Needs you as an info item with no approval to give; 'back' stays off the queue", () => {
  const task = { id: "t1", name: "Fix the queue", agent: "claude", agentLabel: "Claude Code", status: "done", attention: { tier: 3, reason: "done", since: "2026-12-06T10:00:00Z" }, doneAt: "2026-12-06T10:00:00Z", cwd: "/work/queue", queue: [], evidence: {} };
  const out = { kind: "out", to: "codex", choices: [{ id: "codex", label: "Codex", limited: false }], text: "Claude Code is out until 15:45 · Continue with Codex" };
  const [item] = needsQueue({ sessions: [{ ...task, switchOffer: out }] });
  assert.equal(item.kind, "switch");
  assert.equal(item.title, "Claude Code is out until 15:45 · Continue with Codex");
  assert.deepEqual(item.actions, []);
  assert.deepEqual(item.switch, { kind: "out", to: "codex", toLabel: "Codex" });
  assert.deepEqual(needsQueue({ sessions: [{ ...task, switchOffer: { ...out, kind: "back" } }] }), []);
  assert.deepEqual(needsQueue({ sessions: [task] }), []);
});

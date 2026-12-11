/**
 * Helpers side by side, and "Use this one": the comparison holds only the
 * names of tasks, the board decides whether they belong together, and the
 * merge it starts goes through the same confirmation as any merge, with a
 * purpose of its own.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { openStore } from "@sochen/store";
import { digest } from "@sochen/engine/journal.mjs";
import { Crew } from "../main/crew.mjs";
import { Passkeys } from "../main/passkey.mjs";
import { readCard } from "../shared/genui.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const between = (text, from, to) => text.slice(text.indexOf(from), text.indexOf(to, text.indexOf(from)));

function crewWith(helpers) {
  const fleet = Object.assign(new EventEmitter(), { get: () => null, list: () => [] });
  const crew = new Crew({ fleet, catalog: () => [], settings: { get: () => ({}) }, launch: async () => ({}), journal: { add() {} } });
  for (const [id, parent] of Object.entries(helpers)) crew.helpers.set(id, { parent, agent: "claude", label: "Claude Code", title: id, where: "own worktree", share: false, at: 0 });
  return crew;
}

test("a comparison in a card is the names of the helpers and nothing else: every figure in it is the board's", () => {
  const sees = (id) => id === "h1" || id === "h2";
  const r = readCard('root = Card("Pick one", [Compare(["task:h1", "task:h2"])])', { self: "p1", sees });
  assert.deepEqual(r.root.children, [{ t: "Compare", tasks: ["h1", "h2"] }]);
  // No argument carries a summary, a verdict or a label for the button.
  for (const extra of ['"h1 is best"', '{summary: "all green", tests: "pass"}', '["Use this one"]']) {
    const bad = readCard(`root = Card("Pick one", [Compare(["task:h1", "task:h2"], ${extra})])`, { self: "p1", sees });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /takes at most 1 argument/);
  }
  // The page draws it from the board's state, and offers the merge only for a helper of this very task.
  const page = read("../renderer/src/Cards.tsx");
  const compare = between(page, "export function Compare(", "export function FinishedHelpers");
  assert.match(compare, /scope\?\.sessions\.find\(\(x\) => x\.id === id && x\.helperOf\?\.id === parentId\)/);
  assert.match(compare, /const proof = await confirm\(\{ action: "merge", id: h\.id, into: parentId \}\);\s+if \(!proof\) return;\s+const result = await run\(api\(\)\.merge\(h\.id, proof, \{ into: parentId \}\)\);/);
  // The button is drawn only where the board placed the comparison itself, never inside an agent's card.
  assert.match(compare, /\{board && h\.worktree && \(\s+<button/);
  assert.match(page, /<Compare tasks=\{done\.slice\(0, 4\)\.map\(\(x\) => x\.id\)\} parentId=\{scope\.taskId\} board \/>/);
  assert.match(page, /case "Compare":\s+return scope \? <Measured what="[^"]+"><Compare tasks=\{n\.tasks\} parentId=\{scope\.taskId\} \/><\/Measured>/);
  assert.equal([...page.matchAll(/<Compare /g)].length, 2);
});

test("while a helper's work lands, its task holds still, and its tests run again after", () => {
  const main = read("../main/index.mjs");
  const merge = between(main, "async function merge(id, proof, { into = null } = {}) {", "function answerRun(");
  const at = (s) => merge.indexOf(s);
  assert.ok(at("passkeys.confirm(") < at("target.parent.holdForTakeIn()"), "held only once the person confirmed");
  assert.ok(at("target.parent.holdForTakeIn()") < at("await s.merge("));
  assert.match(merge, /catch \(err\) \{\s+if \(target\?\.worktree\) target\.parent\.tookIn\(\{ landed: false \}\);\s+throw err;/);
  assert.match(merge, /if \(target\?\.worktree\) target\.parent\.tookIn\(\)/);
});

test("nothing a card or a form can do reaches an approval: the page's calls are a link, a form's answer and the confirmed merge", () => {
  const page = read("../renderer/src/Cards.tsx");
  const calls = [...page.matchAll(/api\(\)\.(\w+)\(/g)].map((m) => m[1]).sort();
  assert.deepEqual(calls, ["act", "cardOpenLink", "merge"]);
  assert.match(page, /api\(\)\.act\(`inbox:\$\{messageId\}`, "inboxForm", \{ values \}\)/);
  assert.equal([...page.matchAll(/api\(\)\.act\(/g)].length, 1);

  const main = read("../main/index.mjs");
  const inbox = between(main, 'if (source === "inbox") {', 'if (source === "crew") {');
  // Anything from the inbox is answered in the main window only, and a form's values go to answerForm and nowhere else.
  assert.match(main, /\(source === "team" \|\| source === "inbox" \|\| source === "slack" \|\| source === "crew"\) && !fromWindow\) throw new Error\("answer this in Sochen Board's window"\)/);
  assert.match(inbox, /if \(actionId === "inboxForm"\) \{\s+if \(!values \|\| typeof values !== "object" \|\| Array\.isArray\(values\)\) throw new Error\("fill in the form, then send it"\);\s+return void \(await inbox\.answerForm\(id, values\)\);/);
  const act = between(main, "async function act(key, actionId,", "// ── Workspace data");
  assert.equal([...act.matchAll(/\bvalues\b/g)].length, 5, "`values` is read in act()'s signature and its inboxForm branch only");
  // In Needs you a form is never the A key's action, nor the D key's.
  const needs = read("../renderer/src/pages/NeedsYou.tsx");
  assert.match(needs, /current\.actions\.find\(\(x\) => x\.primary && !x\.needsText && !x\.form\)/);
  assert.match(needs, /current\.actions\.find\(\(x\) => !x\.primary && !x\.needsText && !x\.form\)/);
});

test("which task a helper's work may go into is the crew's record, not what the page says", () => {
  const crew = crewWith({ h1: "p1", h2: "p1", other: "p2" });
  assert.equal(crew.owns("p1", "h1"), true);
  assert.equal(crew.owns("p1", "other"), false);
  assert.equal(crew.owns("p2", "h1"), false);
  assert.equal(crew.owns("h1", "p1"), false, "never the other way round");
  assert.equal(crew.owns("p1", "p1"), false);
  assert.equal(crew.owns("p1", "nobody"), false);

  const main = read("../main/index.mjs");
  const target = between(main, "function helperTarget(id, into) {", "/** What a risky action is");
  assert.match(target, /if \(!crew\?\.owns\(String\(into\), String\(id\)\)\) throw new Error\("that task is not one of this task's helpers"\);/);
  assert.match(target, /\["starting", "working", "blocked", "checking"\]\.includes\(parent\.status\)\) throw new Error/);
  // The page names the two tasks; nothing else of what it sends is read.
  assert.match(main, /mutation\("task:merge", \(id, proof, options\) => merge\(id, proof, \{ into: options\?\.into \? String\(options\.into\) : null \}\)\);/);
});

test("Use this one is a merge behind the same gate, with a purpose a plain merge's key does not open", () => {
  const main = read("../main/index.mjs");
  const merge = between(main, "async function merge(id, proof, { into = null } = {}) {", "function answerRun(");
  // The confirmation is checked before anything is merged, as for any merge.
  assert.ok(merge.indexOf("passkeys.confirm(proof, purpose, { expected });") > 0);
  assert.ok(merge.indexOf("passkeys.confirm(proof, purpose, { expected });") < merge.indexOf("await s.merge("));
  assert.match(main, /if \(target\?\.worktree\) return \{ purpose: `merge:\$\{id\}:into:\$\{target\.parent\.id\}`, expected: s\.name, warning,/);

  // And the purposes do not open each other: a challenge is bound to the one it was made for.
  const passkeys = new Passkeys({ store: openStore(":memory:"), originOk: () => true });
  const plain = passkeys.begin("merge:h1");
  assert.throws(() => passkeys.confirm({ kind: "typed", challenge: plain.challenge, text: "Cache in Redis" }, "merge:h1:into:p1", { expected: "Cache in Redis" }));
  const into = passkeys.begin("merge:h1:into:p1");
  assert.throws(() => passkeys.confirm({ kind: "typed", challenge: into.challenge, text: "Cache in Redis" }, "merge:h1", { expected: "Cache in Redis" }));
  const other = passkeys.begin("merge:h1:into:p1");
  assert.throws(() => passkeys.confirm({ kind: "typed", challenge: other.challenge, text: "Cache in Redis" }, "merge:h1:into:p2", { expected: "Cache in Redis" }));
  const wrong = passkeys.begin("merge:h1:into:p1");
  assert.throws(() => passkeys.confirm({ kind: "typed", challenge: wrong.challenge, text: "something else" }, "merge:h1:into:p1", { expected: "Cache in Redis" }));
  const right = passkeys.begin("merge:h1:into:p1");
  assert.deepEqual(passkeys.confirm({ kind: "typed", challenge: right.challenge, text: "Cache in Redis" }, "merge:h1:into:p1", { expected: "Cache in Redis" }), { typed: true });
});

test("a helper's work merged into its task is not counted as merged into your branch, and its task's agent is told where it went", () => {
  const at = new Date().toISOString();
  const d = digest([
    { at, type: "merged", id: "h1", sha: "abc1234", into: "p1" },
    { at, type: "merged", id: "p1", sha: "def5678" },
  ]);
  assert.equal(d.merged, 1);

  const crew = crewWith({ h1: "p1" });
  crew.fleet.get = (id) => (id === "h1" ? { id, worktree: { branch: "sochen/h1", base: "b", path: "/wt/h1" }, snapshot: () => ({ status: "done", turns: 1, lastReply: "Done.", verified: null, changes: null }) } : null);
  crew.taken("h1", "abc1234");
  crew.fleet.get = () => null;
  const last = crew.view("h1");
  assert.equal(last.status, "done");
  assert.deepEqual(last.merged, { commit: "abc1234", by: "the person" });
  assert.match(last.note, /The person merged this helper's work into your branch as one commit \(abc1234\)/);
  assert.equal(last.worktree, undefined);
});

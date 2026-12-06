/**
 * When the board offers to move a task to another agent, and in which mode:
 * a limit hit offers "continue with", the reset offers "switch back", and a
 * switch never loosens the task's mode. Pure functions of the plan limits'
 * view and the agent list.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { NO_ASK_NOTE, limitedNow, permissionOptions, permissionRefusal, switchOffer, switchTargets } from "../src/switch-agent.mjs";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const later = (ms) => new Date(NOW + ms).toISOString();

const modes = (...ids) => ids.map((id) => ({ id }));
const catalog = [
  { id: "claude", label: "Claude Code", driver: "claude", available: true, assistant: false, use: "any", permissions: modes("ask", "edits", "read-only") },
  { id: "codex", label: "Codex", driver: "codex-exec", available: true, assistant: false, use: "any", permissions: modes("edits", "read-only") },
  { id: "claude-acp", label: "Claude Code (ACP)", driver: "acp", available: true, assistant: false, use: "any", permissions: modes("ask") },
  { id: "kiro", label: "Kiro", driver: "acp", available: true, assistant: false, use: "interactive", permissions: modes("ask") },
  { id: "goose", label: "Goose", driver: "acp", available: false, assistant: false, use: "any", permissions: modes("ask") },
];
const task = (over = {}) => ({ id: "t1", agent: "claude", agentLabel: "Claude Code", status: "done", permission: "edits", switchedFrom: null, ...over });
const hit = (resetsAt = later(3_600_000), window = "five_hour") => ({ hit: { at: later(-60_000), source: "claude-stream", window, resetsAt, text: null } });

test("a limit hit offers 'Continue with <other agent>', with the reset time", () => {
  const offer = switchOffer({ task: task(), catalog, limits: { claude: hit() }, now: NOW });
  assert.equal(offer.kind, "out");
  assert.equal(offer.to, "codex");
  assert.match(offer.text, /^Claude Code is out until \d\d:\d\d · Continue with Codex$/);
  assert.equal(offer.until, later(3_600_000));
});

test("only agents set up here that may run for the task are offered; never the same vendor or a driven-by-you agent", () => {
  const targets = switchTargets({ task: task(), catalog, limits: {}, now: NOW });
  // Not Kiro (you drive it), not Goose (not set up), not Claude Code's ACP adapter (same vendor, same limit).
  assert.deepEqual(targets.map((t) => t.id), ["codex"]);
});

test("an agent that is not itself at a limit comes first", () => {
  const more = [...catalog, { id: "gemini", label: "Gemini CLI", driver: "acp", available: true, assistant: false, use: "any", permissions: modes("ask") }];
  const limits = { claude: hit(), codex: hit(later(7_200_000)) };
  const read = (over) => switchTargets({ task: task({ permission: "ask", ...over }), catalog: more, limits, now: NOW }).map((t) => [t.id, t.limited]);
  assert.deepEqual(read(), [["gemini", false], ["codex", true]]);
});

test("a limit with no reset time says so, and a limit already past offers nothing", () => {
  const unknown = switchOffer({ task: task(), catalog, limits: { claude: hit(null) }, now: NOW });
  assert.match(unknown.text, /^Claude Code reached its 5-hour limit and did not say when it resets · Continue with Codex$/);
  assert.equal(switchOffer({ task: task(), catalog, limits: { claude: hit(later(-1000)) }, now: NOW }), null);
  assert.equal(limitedNow({ claude: hit() }, "claude", NOW), true);
  assert.equal(limitedNow({ claude: hit(later(-1)) }, "claude", NOW), false);
});

test("no offer when nothing is limited, or when no other agent is available", () => {
  assert.equal(switchOffer({ task: task(), catalog, limits: {}, now: NOW }), null);
  assert.equal(switchOffer({ task: task(), catalog: [catalog[0]], limits: { claude: hit() }, now: NOW }), null);
});

test("workflow steps, terminal sessions and assistants are never offered a switch", () => {
  for (const over of [{ step: { runId: "r" } }, { external: true }, { assistant: true }]) {
    assert.equal(switchOffer({ task: task(over), catalog, limits: { claude: hit() }, now: NOW }), null);
  }
});

test("after the switch, once the first agent's reset passes, 'Switch back' is offered", () => {
  const moved = task({ agent: "codex", agentLabel: "Codex", switchedFrom: { agent: "claude", label: "Claude Code", at: later(-1000), limit: { window: "five_hour", resetsAt: later(3_600_000) } } });
  // Before the reset: nothing to offer.
  assert.equal(switchOffer({ task: moved, catalog, limits: { claude: hit() }, now: NOW }), null);
  // After it (the hit's time has passed): the quiet offer.
  const after = switchOffer({ task: moved, catalog, limits: { claude: hit() }, now: NOW + 3_700_000 });
  assert.equal(after.kind, "back");
  assert.equal(after.to, "claude");
  assert.equal(after.text, "Claude Code is back · Switch back");
  // Or as soon as the agent reports allowed again (the hit is cleared).
  assert.equal(switchOffer({ task: moved, catalog, limits: { claude: { hit: null } }, now: NOW }).kind, "back");
  // Set aside by the person: not asked again.
  assert.equal(switchOffer({ task: moved, catalog, limits: {}, now: NOW, dismissed: new Set(["back:t1:claude"]) }), null);
});

test("a switch the person chose without a limit has no 'Switch back'", () => {
  const moved = task({ agent: "codex", agentLabel: "Codex", switchedFrom: { agent: "claude", label: "Claude Code", at: later(-1000), limit: null } });
  assert.equal(switchOffer({ task: moved, catalog, limits: {}, now: NOW }), null);
});

test("if the agent the task is now on is itself out, the offer is to continue elsewhere, the first agent included once it is back", () => {
  const moved = task({ agent: "codex", agentLabel: "Codex", permission: "edits", switchedFrom: { agent: "claude", label: "Claude Code", at: later(-1000), limit: { window: "five_hour", resetsAt: later(-5) } } });
  const offer = switchOffer({ task: moved, catalog, limits: { codex: hit(later(600_000), null) }, now: NOW });
  assert.equal(offer.kind, "out");
  assert.equal(offer.to, "claude");
});

test("the mode only stays or tightens: ask to Codex is offered only as 'as it was, in the sandbox', with the plain note, or read-only", () => {
  const codex = catalog[1];
  const opts = permissionOptions({ current: "ask", driver: codex.driver, modes: ["edits", "read-only"] });
  assert.deepEqual(opts.map((o) => o.id), ["ask", "read-only"]);
  assert.equal(opts[0].noAsk, true);
  assert.equal(opts[0].note, NO_ASK_NOTE);
  assert.match(NO_ASK_NOTE, /Codex doesn't ask before editing; it works inside its sandbox/);
  // Edits stays edits; read-only stays read-only and offers nothing looser.
  assert.deepEqual(permissionOptions({ current: "edits", driver: "codex-exec", modes: ["edits", "read-only"] }).map((o) => o.id), ["edits", "read-only"]);
  assert.deepEqual(permissionOptions({ current: "read-only", driver: "codex-exec", modes: ["edits", "read-only"] }).map((o) => o.id), ["read-only"]);
  // An ACP agent can only ask: a read-only task cannot go there, an edits task goes there stricter.
  assert.deepEqual(permissionOptions({ current: "read-only", driver: "acp", modes: ["ask"] }), []);
  assert.deepEqual(permissionOptions({ current: "edits", driver: "acp", modes: ["ask"] }).map((o) => o.id), ["ask"]);
});

test("refusals: a looser mode, and Codex without the person having seen it does not ask", () => {
  const base = { driver: "codex-exec", modes: ["edits", "read-only"] };
  assert.match(permissionRefusal({ ...base, current: "ask", permission: "edits" }), /never makes it looser/);
  assert.match(permissionRefusal({ ...base, current: "read-only", permission: "edits" }), /never makes it looser/);
  assert.match(permissionRefusal({ ...base, current: "ask", permission: "ask" }), /Codex doesn't ask before editing/);
  assert.equal(permissionRefusal({ ...base, current: "ask", permission: "ask", ack: true }), null);
  assert.equal(permissionRefusal({ ...base, current: "ask", permission: "read-only" }), null);
  assert.equal(permissionRefusal({ ...base, current: "edits", permission: "edits" }), null);
});

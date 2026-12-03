/**
 * Plans and limits as the page shows them: only what each agent reports,
 * labelled with where it came from; "not reported" where it says nothing;
 * the app's own counts from the journal; the person's caps; and the
 * notices for a limit reached and reset.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanCaps, limitsView, measuredUse, meterOf, reportsOf, withCap } from "../main/plan-limits.mjs";
import { NotificationGate, itemOf, limitItemOf } from "../main/notify-policy.mjs";

const NOW = new Date(2026, 11, 3, 10, 0, 0).getTime();
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).toISOString();

const CATALOG = [
  { id: "claude", label: "Claude Code", driver: "claude", available: true, assistant: false },
  { id: "codex", label: "Codex", driver: "codex-exec", available: true, assistant: false },
  { id: "copilot", label: "GitHub Copilot CLI", driver: "acp", available: true, assistant: false },
  { id: "kiro", label: "Kiro", driver: "acp", available: false, assistant: false },
];

const LIMITS = {
  claude: {
    windows: { at: at(3, 9, 50), source: "claude-stream", status: "allowed", limiting: "five_hour", windows: [{ id: "five_hour", label: "5-hour window", usedPct: 41, resetsAt: at(3, 12), status: "allowed", current: true }, { id: "seven_day", label: "Weekly", usedPct: 20, resetsAt: at(7, 9), status: "allowed", current: true }] },
    hit: null,
    context: null,
    paused: null,
  },
  codex: {
    windows: null,
    hit: { at: at(3, 9), source: "codex-error", window: null, resetsAt: at(3, 11), text: "You’ve hit your usage limit." },
    context: null,
    paused: { kind: "limit", until: at(3, 11), reason: "Codex reached its usage limit; it resets at 11:00" },
  },
};

const EVENTS = [
  { at: at(3, 9), type: "turn", agent: "Claude Code", agentId: "claude", ms: 60_000, tokens: { input: 1000, output: 200 } },
  { at: at(3, 9, 30), type: "step-turn", agentId: "claude", ms: 120_000 },
  { at: at(1, 9), type: "turn", agent: "Codex", ms: 30_000 }, // before turns carried the id: matched by label
  { at: at(1, 9), type: "plan-usage", agent: "claude" }, // not a turn
  { at: new Date(2026, 10, 20, 9).toISOString(), type: "turn", agentId: "claude", ms: 999 }, // older than a week
];

test("each agent says what it reports; nothing is invented for one that reports nothing", () => {
  const { agents } = limitsView({ catalog: CATALOG, limits: LIMITS, events: EVENTS, caps: {}, now: NOW });
  assert.deepEqual(agents.map((a) => a.id), ["claude", "codex", "copilot"], "set-up agents, not the missing one");
  const [claude, codex, copilot] = agents;
  assert.equal(claude.plan.sourceLabel, "reported by Claude Code (its stream-json rate_limit_event)");
  assert.deepEqual(claude.plan.windows.map((w) => [w.id, w.usedPct, w.cap]), [["five_hour", 41, null], ["seven_day", 20, null]]);
  assert.equal(codex.plan, null);
  assert.equal(codex.reports.windows, false);
  assert.match(codex.reports.text, /not its plan's windows/);
  assert.equal(codex.hit.sourceLabel, "from Codex's error message");
  assert.equal(codex.paused.until, at(3, 11));
  assert.equal(copilot.plan, null);
  assert.equal(copilot.hit, null);
  assert.match(copilot.reports.text, /nothing standard about plan limits/);
  assert.equal(reportsOf("claude").windows, true);
});

test("usage credits paying past a limit are shown as such, with nothing paused", () => {
  const limits = { claude: { ...LIMITS.claude, windows: { ...LIMITS.claude.windows, status: "rejected", overage: true } } };
  const [claude] = limitsView({ catalog: CATALOG, limits, now: NOW }).agents;
  assert.equal(claude.plan.overage, true);
  assert.equal(claude.paused, null);
});

test("the app's own counts: today and the last 7 days, tasks and workflow steps, tokens only where reported", () => {
  const used = measuredUse(EVENTS, { now: NOW, labels: { Codex: "codex" } });
  assert.deepEqual(used.claude.today, { turns: 2, agentMs: 180_000, input: 1000, output: 200, tokenTurns: 1 });
  assert.deepEqual(used.claude.week, used.claude.today);
  assert.deepEqual(used.codex.today, { turns: 0, agentMs: 0, input: 0, output: 0, tokenTurns: 0 });
  assert.equal(used.codex.week.turns, 1);
  const { agents } = limitsView({ catalog: CATALOG, limits: LIMITS, events: EVENTS, now: NOW });
  assert.equal(agents[0].measured.sourceLabel, "measured by Sochen Board on this computer");
});

test("caps: whole percents from 1 to 100, on named windows only", () => {
  assert.deepEqual(cleanCaps({ claude: { five_hour: 80, seven_day: 101, "bad window": 50, seven_day_opus: 2.5 }, "": { five_hour: 1 }, codex: "x" }), { claude: { five_hour: 80 } });
  let caps = withCap({}, "claude", "five_hour", 80);
  caps = withCap(caps, "claude", "seven_day", 90);
  assert.deepEqual(caps, { claude: { five_hour: 80, seven_day: 90 } });
  caps = withCap(caps, "claude", "five_hour", null);
  caps = withCap(caps, "claude", "seven_day", null);
  assert.deepEqual(caps, {});
  const { agents } = limitsView({ catalog: CATALOG, limits: LIMITS, caps: { claude: { five_hour: 80 } }, now: NOW });
  assert.equal(agents[0].plan.windows[0].cap, 80);
});

test("the sidebar's meter: the fullest current window, and pauses; nothing for an agent that reports nothing", () => {
  const view = limitsView({ catalog: CATALOG, limits: LIMITS, events: EVENTS, now: NOW });
  assert.deepEqual(meterOf(view, NOW), [
    { id: "claude", label: "Claude Code", window: { id: "five_hour", label: "5-hour window", usedPct: 41, resetsAt: at(3, 12) }, paused: null },
    { id: "codex", label: "Codex", window: null, paused: { kind: "limit", until: at(3, 11) } },
  ]);
  // A window whose reset has passed is stale: not shown as current use.
  assert.deepEqual(meterOf(view, Date.parse(at(8, 10))).map((m) => m.id), ["codex"]);
});

test("a limit reached and its reset are told once each, and wait in the digest in quiet hours", () => {
  const told = new Set();
  const settings = { notify: true, quietHours: { on: false, from: "22:00", to: "08:00" }, mutedProjects: [] };
  const gate = new NotificationGate({ wasNotified: (k) => told.has(k), record: (k) => told.add(k), getSettings: () => settings, now: () => new Date(NOW) });
  const hit = limitItemOf({ type: "hit", agent: "claude", label: "Claude Code", resetsAt: at(3, 12), at: at(3, 10), when: () => "12:00" });
  assert.equal(hit.route, "accounts");
  assert.match(hit.body, /resets at 12:00, as Claude Code reports it/);
  assert.equal(gate.decide(hit), "toast");
  assert.equal(gate.decide({ ...hit }), "skip", "the same hit again");
  const unknown = limitItemOf({ type: "hit", agent: "codex", label: "Codex", resetsAt: null, at: at(3, 10) });
  assert.match(unknown.body, /did not say when it resets.*Resume now/);
  const reset = limitItemOf({ type: "reset", agent: "claude", label: "Claude Code", resetsAt: at(3, 12), at: at(3, 12) });
  assert.equal(reset.title, "Claude Code's limit has reset");
  settings.quietHours = { on: true, from: "09:00", to: "11:00" };
  assert.equal(gate.decide(reset), "digest");
  settings.quietHours.on = false;
  settings.notify = false;
  assert.equal(gate.decide(limitItemOf({ type: "reset", agent: "codex", label: "Codex", at: at(3, 10) })), "digest", "notifications off");
});

test("a task held for its agent's limit is not told again per task; a cap hold still is", () => {
  const base = { id: "t1", name: "fix", agentLabel: "Claude Code", status: "done", turns: 2, repo: "/r", stopReason: "error" };
  assert.equal(itemOf({ ...base, held: { reason: "limit", limit: true, kind: "limit" } }), null);
  assert.equal(itemOf({ ...base, held: null, limit: { kind: "limit", until: null } }), null);
  const cap = itemOf({ ...base, stopReason: "end_turn", held: { reason: "Claude Code is at 82%…", limit: true, kind: "cap" } });
  assert.equal(cap.kind, "held");
});

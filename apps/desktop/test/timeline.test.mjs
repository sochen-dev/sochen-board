/**
 * The timeline: clips come only from events, a live turn runs to now,
 * and the view keeps "now" near the right edge for the queued steps.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { NOW_AT, buildTimeline, clipsOf, windowFor } from "../main/timeline.mjs";

const at = (hhmm) => `2026-11-26T${hhmm}:00.000Z`;
const ms = (hhmm) => Date.parse(at(hhmm));
const ev = (hhmm, kind, payload = {}) => ({ ts: at(hhmm), kind, payload });

test("turns, waits and holds come from the events that start and end them", () => {
  const clips = clipsOf([
    ev("09:00", "started", { prompt: "go" }),
    ev("09:10", "permission", { title: "npm install" }),
    ev("09:12", "answered"),
    ev("09:20", "turn", { verdict: "green", counts: { passed: 18, total: 18 } }),
    ev("09:21", "queue-sent"),
    ev("09:30", "turn", { verdict: "red" }),
    ev("09:30", "held", { reason: "tests red" }),
  ], { now: ms("10:00"), live: { status: "done", held: { reason: "tests red" } } });
  assert.deepEqual(clips.map((c) => [c.kind, c.from, c.to, c.label ?? null]), [
    ["turn", ms("09:00"), ms("09:10"), null],
    ["wait", ms("09:10"), ms("09:12"), "npm install"],
    ["turn", ms("09:12"), ms("09:20"), "18/18"],
    ["turn", ms("09:21"), ms("09:30"), "red"],
    ["held", ms("09:30"), null, "next step held"],
  ]);
});

test("a turn still running is open-ended only while the task is really working", () => {
  const events = [ev("09:00", "started")];
  assert.equal(clipsOf(events, { now: ms("09:30"), live: { status: "working" } })[0].to, null);
  assert.equal(clipsOf(events, { now: ms("09:30"), live: null })[0].to, ms("09:30"), "an app restart left it unfinished: it ends at now, never open");
});

test("the view puts now at 88% and ticks inside it", () => {
  const now = ms("10:42");
  const view = windowFor({ zoom: "1h", now });
  assert.equal(view.start, now - 3_600_000);
  assert.ok(Math.abs((view.now - view.start) / (view.end - view.start) - NOW_AT) < 1e-9);
  assert.ok(view.ticks.every((x) => x >= view.start && x <= now));
  assert.ok(view.ticks.length >= 3 && view.ticks.length <= 8);
  const since = windowFor({ zoom: "since", now, sinceLeft: at("09:52") });
  assert.equal(since.start, ms("09:47"));
});

test("rows group under their agent, with the plan's step on the live clip and queued steps counted", () => {
  const now = ms("10:00");
  const sessions = [
    { id: "a", name: "Flaky checkout", agent: "claude", agentLabel: "Claude Code", cwd: "/w", status: "working", turns: 3, turnStartedAt: at("09:40"), queue: ["open a PR"], plan: [{ content: "x", status: "completed" }, { content: "y", status: "completed" }, { content: "z", status: "in_progress" }], attention: { tier: 2, reason: "Edit a.ts" }, evidence: {} },
    { id: "b", name: "Rate limits", agent: "codex", agentLabel: "Codex", cwd: "/w", status: "done", turns: 1, queue: [], held: { reason: "tests red" }, attention: { tier: 0, reason: "next prompt held" }, evidence: {} },
    { id: "c", name: "From a terminal", agent: "claude", agentLabel: "Claude Code", cwd: "/w", status: "working", external: true, turns: 1, turnStartedAt: at("09:50"), queue: [], attention: { tier: 2, reason: "working" }, evidence: {} },
  ];
  const events = new Map([["a", [ev("09:40", "prompted")]], ["b", [ev("09:30", "started"), ev("09:45", "turn", { verdict: "red" }), ev("09:45", "held")]]]);
  const tl = buildTimeline({ sessions, events, now, zoom: "1h", done: [{ taskId: "z", name: "Docs", at: at("09:35") }] });
  assert.deepEqual(tl.groups.map((g) => [g.label, g.rows.map((r) => r.taskId), g.working, g.needs]), [
    ["Claude Code", ["a", "c"], 2, 0],
    ["Codex", ["b"], 0, 1],
  ]);
  const a = tl.groups[0].rows[0];
  assert.equal(a.clips.at(-1).label, "step 3 of 3");
  assert.equal(a.queued, 1);
  assert.equal(a.owner, "you");
  const c = tl.groups[0].rows[1];
  assert.equal(c.external, true);
  assert.equal(c.clips[0].from, ms("09:50"), "no events: its current turn still shows");
  assert.equal(c.clips[0].label, "turn 1 · 10m");
  assert.equal(tl.groups[1].rows[0].mark, "failed");
  assert.deepEqual(tl.done.map((d) => d.taskId), ["z"]);
});

test("teammates' live tasks get their own groups, and overlapping rows say with whom", () => {
  const now = ms("10:00");
  const sessions = [
    { id: "a", name: "Retry with backoff", agent: "claude", agentLabel: "Claude Code", cwd: "/w", status: "working", turns: 1, turnStartedAt: at("09:40"), queue: [], attention: { tier: 2, reason: "working" }, evidence: {} },
  ];
  const teammates = [
    { key: "BOB", name: "Bob", tasks: [
      { id: "1", title: "Retry jitter", agent: "Codex", status: "working", paths: ["src/retry.mjs"], gate: null, branch: "sochen/jitter", repo: "api", repoTag: "T", since: at("09:45") },
      { id: "2", title: "Finished earlier", agent: "Codex", status: "stopped", paths: [], gate: null, branch: null, repo: "api", repoTag: "T", since: at("08:00") },
    ] },
    { key: "EVE", name: "Eve", tasks: [] },
  ];
  const overlaps = new Map([
    ["a", [{ key: "BOB:1", owner: "Bob", mine: false, title: "Retry jitter", agent: "Codex", paths: ["src/retry.mjs"] }]],
    ["BOB:1", [{ key: "a", owner: "you", mine: true, title: "Retry with backoff", agent: "Claude Code", paths: ["src/retry.mjs"] }]],
  ]);
  const tl = buildTimeline({ sessions, events: new Map(), now, zoom: "1h", teammates, overlaps });
  assert.deepEqual(tl.groups.map((g) => [g.label, Boolean(g.teammate), g.rows.map((r) => r.name)]), [
    ["Claude Code", false, ["Retry with backoff"]],
    ["Bob", true, ["Retry jitter"]],
  ]);
  const mine = tl.groups[0].rows[0];
  const theirs = tl.groups[1].rows[0];
  assert.equal(mine.owner, "you");
  assert.equal(theirs.owner, "Bob");
  assert.deepEqual(mine.overlaps.map((o) => o.owner), ["Bob"]);
  assert.deepEqual(theirs.overlaps.map((o) => o.owner), ["you"]);
  assert.deepEqual(theirs.clips.map((c) => [c.from, c.to]), [[ms("09:45"), null]]);
});

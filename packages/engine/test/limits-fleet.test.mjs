/**
 * Limits drive the queue: with the fake agents emitting the documented
 * usage and limit events, a task's Then… steps wait for the reset, then
 * go on; never a quick loop of retries.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fleet, LIMIT_RESUME_PROMPT, THROTTLE_RESUME_PROMPT } from "../src/fleet.mjs";

const FAKE_CLAUDE = `node ${join(import.meta.dirname, "fake-claude-stream.mjs")}`;
const FAKE_CODEX = `node ${join(import.meta.dirname, "fake-codex-exec.mjs")}`;
const FAKE_ACP = `node ${join(import.meta.dirname, "fake-acp-agent.mjs")}`;
process.env.SOCHEN_CLAUDE = FAKE_CLAUDE;

const fleets = [];
after(async () => {
  for (const f of fleets) {
    f.limits.close();
    await f.closeAll();
  }
});

const until = (fn, ms = 10_000) =>
  new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const v = fn();
      if (v) return resolve(v);
      if (Date.now() - t0 > ms) return reject(new Error("timed out waiting"));
      setTimeout(tick, 20);
    };
    tick();
  });

/** A fleet whose limit holds follow resets closely: no floor, a short slack. */
function fleetFor(options = {}) {
  const fleet = new Fleet({ record: false, limitTiming: { floorMs: 0, slackMs: 100 }, ...options });
  fleets.push(fleet);
  return fleet;
}

async function task(fleet, agent, { queue = [] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "sochen-limits-"));
  const s = fleet.get(fleet.launch({ agent, cwd: dir, name: "limits", verify: false, by: "person", queue }).id);
  const events = [];
  s.on("event", (e) => events.push(e));
  await until(() => s.status === "idle");
  return { s, events };
}

const prompts = (s) => s.builder.cells.map((c) => c.prompt);

test("Claude Code's usage report reaches the fleet's limits, labelled with where it came from", async () => {
  const fleet = fleetFor();
  const { s, events } = await task(fleet, "claude");
  s.prompt("usage:42 then reply");
  await until(() => s.status === "done");
  const view = fleet.limits.view().claude;
  assert.equal(view.windows.source, "claude-stream");
  assert.deepEqual(view.windows.windows.map((w) => [w.id, w.usedPct]), [["five_hour", 42], ["seven_day", 21]]);
  assert.equal(view.hit, null);
  const turn = events.find((e) => e.type === "turn");
  assert.equal(turn.agentId, "claude");
  assert.deepEqual(turn.tokens, { input: 0, output: 20 });
  assert.equal(turn.limit, undefined);
});

test("a limit hit holds the Then… queue until the reset, continues the cut turn, then sends the queue", async () => {
  const fleet = fleetFor();
  const { s, events } = await task(fleet, "claude", { queue: ["reply: and then this"] });
  const hits = [];
  fleet.limits.on("hit", (agent, hit) => hits.push([agent, hit.window]));
  s.prompt("limit-once:2 do the work");
  await until(() => s.held);
  assert.equal(s.held.limit, true);
  assert.ok(s.held.until, "it waits for the reset the agent named");
  assert.match(s.held.reason, /Claude Code reached its 5-hour limit; it resets at/);
  assert.deepEqual(hits, [["claude", "five_hour"]]);
  assert.equal(s.snapshot().limit.kind, "limit");
  const turn = events.find((e) => e.type === "turn");
  assert.equal(turn.limit.window, "five_hour");
  // Nothing goes out before the reset.
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(s.builder.cells.length, 1);
  // After it: the cut turn goes on first, then the queue.
  await until(() => prompts(s).length === 3 && s.status === "done", 10_000);
  assert.deepEqual(prompts(s), ["limit-once:2 do the work", LIMIT_RESUME_PROMPT, "reply: and then this"]);
  assert.equal(s.held, null);
  assert.ok(events.some((e) => e.type === "limit-resumed"));
});

test("another task on the same agent waits too: a limit is the agent's, not one task's", async () => {
  const fleet = fleetFor();
  const first = await task(fleet, "claude", { queue: ["reply: after resume"] });
  const second = await task(fleet, "claude", { queue: ["reply: next"] });
  first.s.prompt("limit-hit:30 refused");
  await until(() => first.s.held);
  second.s.prompt("reply: green turn");
  await until(() => second.s.status === "done");
  assert.equal(second.s.held.limit, true);
  assert.match(second.s.held.reason, /reached its 5-hour limit/);
  assert.equal(second.s.builder.cells.length, 1, "its queued step waits");
  // The person's own prompt is never held.
  second.s.sendNext();
  await until(() => second.s.builder.cells.length === 2 && second.s.status === "done");
  // Resume now: the hit is set aside and held tasks carry on.
  assert.equal(fleet.resumeAgent("claude"), 1);
  await until(() => prompts(first.s).length === 2);
  assert.equal(prompts(first.s)[1], LIMIT_RESUME_PROMPT);
  assert.equal(fleet.limits.pausedFor("claude"), null);
});

test("a limit with no reset time, or one too close to trust, is never retried by itself", async () => {
  const fleet = fleetFor({ limitTiming: { floorMs: 60_000, slackMs: 100 } });
  const { s } = await task(fleet, "claude", { queue: ["reply: queued"] });
  // Resets in 2 s: closer than the floor, so the app does not wait on it by itself.
  s.prompt("limit-hit:2 refused");
  await until(() => s.held);
  assert.equal(s.held.limit, true);
  assert.equal(s.held.until, null);
  await new Promise((r) => setTimeout(r, 2_500));
  // The limits saying the pause ended does not send it either.
  fleet.limits.emit("reset", "claude", { kind: "limit" });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(s.builder.cells.length, 1, "no retry on its own");
  assert.equal(s.resumeAfterLimit(), false);
  assert.equal(s.held.limit, true);
});

test("hit again right after a reset, the next wait grows: never a quick loop", async () => {
  const fleet = fleetFor({ limitTiming: { floorMs: 0, slackMs: 50, backoffMs: 1_500 } });
  const { s } = await task(fleet, "claude", { queue: ["reply: queued"] });
  const waits = [];
  s.on("event", (e) => {
    if (e.type === "held" && e.limit) waits.push(Date.parse(e.until) - Date.now());
  });
  s.prompt("limit-sticky:2 refused every time");
  await until(() => waits.length === 3, 15_000);
  s.clearLimitTimer();
  assert.ok(waits[0] <= 2_000, `the first wait is the agent's own reset (${waits[0]} ms)`);
  assert.ok(waits[1] >= 1_400, `then at least the backoff (${waits[1]} ms)`);
  assert.ok(waits[2] >= 2_900, `then double it (${waits[2]} ms)`);
  assert.equal(prompts(s).length, 3, "one prompt per wait, no more");
});

test("a short throttle (not the plan's limit) is retried after a short wait, as the app's own retry, then gives up to the person", async () => {
  const fleet = fleetFor({ limitTiming: { floorMs: 0, slackMs: 20, throttleMs: 150 } });
  const { s, events } = await task(fleet, "claude", { queue: ["reply: queued"] });
  s.prompt("throttle:2 go");
  await until(() => prompts(s).length === 4 && s.status === "done", 15_000);
  assert.deepEqual(prompts(s).slice(1), [THROTTLE_RESUME_PROMPT, THROTTLE_RESUME_PROMPT, "reply: queued"]);
  const holds = events.filter((e) => e.type === "held");
  assert.ok(holds.every((h) => h.limit && h.retry), "each hold is the app's own retry, and says so");
  assert.equal(fleet.limits.pausedFor("claude"), null, "a throttle never pauses the agent");
  assert.ok(events.filter((e) => e.type === "turn").slice(0, 2).every((t) => t.throttled && !t.limit));
  // Throttled again and again: after a few tries it is the person's call.
  const more = await task(fleet, "claude", { queue: ["reply: never"] });
  more.s.prompt("throttle:20 go");
  await until(() => more.s.held && !more.s.held.limit, 20_000);
  assert.match(more.s.held.reason, /rate limited 6 times in a row/);
});

test("a prompt the person sends while the agent waits for a limit (CI's failure) waits too, and goes first after the reset", async () => {
  const fleet = fleetFor();
  const first = await task(fleet, "claude", { queue: ["reply: queued step"] });
  first.s.prompt("limit-once:2 cut short");
  await until(() => first.s.held?.limit);
  assert.equal(first.s.deferForLimit("reply: CI broke on your push"), true);
  assert.deepEqual(first.s.snapshot().waitingForLimit, ["reply: CI broke on your push"]);
  assert.equal(prompts(first.s).length, 1, "not sent into the limit");
  await until(() => prompts(first.s).length === 4 && first.s.status === "done", 15_000);
  assert.deepEqual(prompts(first.s).slice(1), [LIMIT_RESUME_PROMPT, "reply: CI broke on your push", "reply: queued step"]);
  // Another task on the same agent, done and not held itself: the send waits, and the task now says why.
  const fleet2 = fleetFor();
  const a = await task(fleet2, "claude");
  const b = await task(fleet2, "claude");
  b.s.prompt("reply: done already");
  await until(() => b.s.status === "done");
  a.s.prompt("limit-hit:600 refused");
  await until(() => a.s.status === "done");
  assert.equal(b.s.deferForLimit("reply: CI broke"), true);
  assert.equal(b.s.held.limit, true);
  fleet2.resumeAgent("claude");
  await until(() => prompts(b.s).length === 2);
  assert.equal(prompts(b.s)[1], "reply: CI broke");
  // Nothing holds the agent: it is not deferred (the caller sends it as usual).
  await until(() => b.s.status === "done");
  assert.equal(b.s.deferForLimit("reply: again"), false);
});

test("a limit with no reset time ends with the agent's next good turn", async () => {
  process.env.SOCHEN_CODEX = FAKE_CODEX;
  const fleet = fleetFor();
  const { s } = await task(fleet, "codex", { queue: ["then go on"] });
  s.prompt("limit-later now");
  await until(() => s.held);
  assert.equal(s.held.until, null, "no time is made up for it");
  assert.equal(s.snapshot().held.retry, undefined);
  assert.ok(fleet.limits.pausedFor("codex"));
  // The person's own prompt goes, and works: the hit is over.
  s.sendNext();
  await until(() => s.status === "done" && prompts(s).length === 2);
  assert.equal(fleet.limits.pausedFor("codex"), null);
});

test("the person's soft cap holds the queue at a window the agent reports", async () => {
  const fleet = fleetFor();
  fleet.limits.caps = () => ({ claude: { five_hour: 80 } });
  const { s } = await task(fleet, "claude", { queue: ["reply: next"] });
  s.prompt("usage:85 green turn");
  await until(() => s.status === "done");
  assert.equal(s.held.limit, true);
  assert.equal(s.held.kind, "cap");
  assert.match(s.held.reason, /85% of its 5-hour limit, at or over your 80% cap/);
  // Raising the cap lets it go on, by the person's Resume now.
  fleet.limits.caps = () => ({ claude: { five_hour: 90 } });
  fleet.resumeAgent("claude");
  await until(() => prompts(s).length === 2);
  assert.equal(prompts(s)[1], "reply: next");
});

test("Resume now with the person's cap still over: the task waits for the cap, and goes on once the cap is lifted", async () => {
  const fleet = fleetFor();
  let caps = { claude: { five_hour: 80 } };
  fleet.limits.caps = () => caps;
  const { s } = await task(fleet, "claude", { queue: ["reply: next"] });
  s.prompt("limit-hit:600 refused");
  await until(() => s.held);
  assert.equal(s.held.kind, "limit");
  assert.equal(fleet.resumeAgent("claude"), 0, "the hit is set aside, but the 5-hour window is at 100%, over the cap");
  assert.equal(s.held.kind, "cap");
  assert.match(s.held.reason, /100% of its 5-hour limit, at or over your 80% cap/);
  caps = {};
  fleet.limits.check();
  await until(() => prompts(s).length === 3);
  assert.deepEqual(prompts(s).slice(1), [LIMIT_RESUME_PROMPT, "reply: next"]);
});

test("Codex: tokens per turn from its thread totals, and a refusal read from its error", async () => {
  process.env.SOCHEN_CODEX = FAKE_CODEX;
  const fleet = fleetFor();
  const { s, events } = await task(fleet, "codex", { queue: ["then go on"] });
  s.prompt("first");
  await until(() => events.filter((e) => e.type === "turn").length === 2);
  const turns = events.filter((e) => e.type === "turn");
  assert.deepEqual(turns.map((t) => t.tokens), [{ input: 120, output: 9 }, { input: 120, output: 9 }], "a resumed run's total grew by the turn's own");
  s.prompt("limit-later now");
  await until(() => s.status === "done" && s.builder.cells.length === 3);
  const hit = fleet.limits.view().codex.hit;
  assert.equal(hit.source, "codex-error");
  assert.equal(hit.resetsAt, null);
  assert.equal(fleet.limits.view().codex.windows, null, "Codex reports no plan windows");
});

test("ACP: usage_update is kept as the agent's context and cost; a limit is read from its error", async () => {
  const fleet = fleetFor();
  const { s } = await task(fleet, FAKE_ACP);
  s.prompt("usage please");
  await until(() => s.status === "done");
  const ctx = fleet.limits.view()[FAKE_ACP].context;
  assert.deepEqual([ctx.used, ctx.size, ctx.cost.amount, ctx.source], [53000, 200000, 0.05, "acp-usage"]);
  s.prompt("limit-error now");
  await until(() => s.status === "done" && s.builder.cells.length === 2);
  const hit = fleet.limits.view()[FAKE_ACP].hit;
  assert.equal(hit.source, "agent-error");
  assert.ok(Date.parse(hit.resetsAt) > Date.now() + 3_600_000, "in 2 hours, as its text says");
});

/**
 * Plan usage and limits: reading what each agent reports, conservatively,
 * and deciding when automation waits.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { PlanLimits, claudeWindows, fallbackRefusal, limitFromText, parseReset, readLimitFrame, vendorOf, whenText } from "../src/plan-limits.mjs";
import { policyFor } from "../src/agent-policy.mjs";

// 3 Dec 2026, 10:00 on this computer's clock.
const NOW = new Date(2026, 11, 3, 10, 0, 0).getTime();
const local = (d, h, m = 0) => new Date(2026, 11, d, h, m, 0).toISOString();
const unix = (iso) => Math.round(Date.parse(iso) / 1000);

test("Claude Code's rate_limit_event becomes its windows, as fractions turned into percents", () => {
  const five = local(3, 14);
  const week = local(7, 9);
  const [obs, more] = readLimitFrame("claude", "a2c", {
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      resetsAt: unix(five),
      rateLimitType: "five_hour",
      unifiedWindows: { five_hour: { utilization: 0.28, resetsAt: unix(five), status: "allowed" }, seven_day: { utilization: 0.351, resetsAt: unix(week), status: "allowed_warning" } },
    },
  }, NOW);
  assert.equal(more, undefined, "allowed: no limit hit");
  assert.equal(obs.type, "windows");
  assert.equal(obs.source, "claude-stream");
  assert.deepEqual(obs.windows.map((w) => [w.id, w.usedPct, w.resetsAt, w.status]), [["five_hour", 28, five, "allowed"], ["seven_day", 35.1, week, "allowed_warning"]]);
  assert.equal(obs.windows[0].label, "5-hour window");
});

test("an older rate_limit_event (no unifiedWindows) gives the one window that limits now", () => {
  const w = claudeWindows({ status: "allowed_warning", utilization: 0.9, resetsAt: unix(local(3, 12)) }, NOW);
  assert.deepEqual(w.map((x) => [x.id, x.usedPct, x.status]), [["current", 90, "allowed_warning"]]);
});

test("a rejected status is a limit hit; a rejected window alone is not", () => {
  const reset = local(3, 15, 45);
  const hit = readLimitFrame("claude", "a2c", { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: unix(reset), rateLimitType: "five_hour" } }, NOW);
  assert.deepEqual(hit.find((o) => o.type === "limit"), { type: "limit", source: "claude-stream", window: "five_hour", resetsAt: reset, text: null });
  const window = readLimitFrame("claude", "a2c", { type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { seven_day_opus: { utilization: 1, resetsAt: unix(reset), status: "rejected" } } } }, NOW);
  assert.equal(window.some((o) => o.type === "limit"), false);
});

test("junk in a rate_limit_event is dropped, never invented", () => {
  assert.deepEqual(readLimitFrame("claude", "a2c", { type: "rate_limit_event" }, NOW), []);
  assert.deepEqual(readLimitFrame("claude", "a2c", { type: "rate_limit_event", rate_limit_info: "x" }, NOW), []);
  const odd = readLimitFrame("claude", "a2c", { type: "rate_limit_event", rate_limit_info: { status: "weird", utilization: -1, resetsAt: "soon", unifiedWindows: { "five hour; drop": { utilization: 0.5 }, five_hour: { utilization: "half", resetsAt: 99 } } } }, NOW);
  assert.deepEqual(odd, []);
  // A reset years away is not believed.
  assert.deepEqual(claudeWindows({ unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: unix(local(3, 12)) + 400 * 86400 } } }, NOW).map((w) => w.resetsAt), [null]);
});

test("only frames from the agent count", () => {
  assert.deepEqual(readLimitFrame("claude", "c2a", { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: unix(local(3, 11)) } }, NOW), []);
});

test("Claude Code's refusal: the 2.1 api_error with its rate_limit_info, or only the text", () => {
  const reset = local(3, 15, 45);
  const [full] = readLimitFrame("claude", "a2c", {
    type: "assistant",
    error: "rate_limit",
    is_api_error_message: true,
    api_error: "usage_limit_reached",
    api_error_params: { rate_limit_info: { status: "rejected", resetsAt: unix(reset), rateLimitType: "seven_day" } },
    message: { content: [{ type: "text", text: "You've hit your weekly limit · resets Mon 12:00am" }] },
  }, NOW);
  assert.equal(full.window, "seven_day");
  assert.equal(full.resetsAt, reset);
  const [text] = readLimitFrame("claude", "a2c", { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your session limit · resets 3:45pm" }] } }, NOW);
  assert.deepEqual([text.window, text.resetsAt, text.source], ["five_hour", reset, "claude-error"]);
  // A reply that only talks about limits is the agent's words, not its error.
  assert.deepEqual(readLimitFrame("claude", "a2c", { type: "assistant", message: { content: [{ type: "text", text: "You've hit your session limit · resets 3:45pm" }] } }, NOW), []);
  // A temporary throttle is not a plan limit.
  assert.deepEqual(readLimitFrame("claude", "a2c", { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "Server is temporarily limiting requests (not your usage limit) · Rate limited" }] } }, NOW), []);
});

test("a result carries the turn's tokens, and an error result's text may say a limit was hit", () => {
  const obs = readLimitFrame("claude", "a2c", { type: "result", is_error: true, result: "You've hit your Opus limit · resets 3pm", usage: { input_tokens: 2, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: 4 } }, NOW);
  assert.deepEqual(obs[0], { type: "tokens", source: "claude-stream", input: 112, output: 4 });
  assert.equal(obs[1].window, "seven_day_opus");
  assert.equal(obs[1].resetsAt, local(3, 15));
});

test("Codex: tokens are the thread's total; its refusal is read from the error message", () => {
  assert.deepEqual(readLimitFrame("codex-exec", "a2c", { type: "turn.completed", usage: { input_tokens: 120, output_tokens: 9 } }, NOW), [{ type: "tokens", source: "codex-json", total: true, input: 120, output: 9 }]);
  const [hit] = readLimitFrame("codex-exec", "a2c", { type: "turn.failed", error: { message: "You’ve hit your usage limit. Visit https://example.invalid/usage to purchase more credits or try again at 3:45 PM." } }, NOW);
  assert.deepEqual([hit.source, hit.window, hit.resetsAt], ["codex-error", null, local(3, 15, 45)]);
  const [dated] = readLimitFrame("codex-exec", "a2c", { type: "error", message: "You’ve hit your usage limit. Upgrade to Plus to continue using Codex (https://example.invalid/plus), or try again at Dec 5th, 2026 9:05 AM." }, NOW);
  assert.equal(dated.resetsAt, local(5, 9, 5));
  const [later] = readLimitFrame("codex-exec", "a2c", { type: "error", message: "You’ve hit your usage limit. To get more access now, send a request to your admin or try again later." }, NOW);
  assert.equal(later.resetsAt, null, "no reset time is made up");
  // The API's error JSON nested in the message.
  const [nested] = readLimitFrame("codex-exec", "a2c", { type: "error", message: JSON.stringify({ error: { message: "You’ve hit your usage limit. Try again at 11:30 AM." } }) }, NOW);
  assert.equal(nested.resetsAt, local(3, 11, 30));
  assert.deepEqual(readLimitFrame("codex-exec", "a2c", { type: "error", message: "stream disconnected before completion; retrying 1/5" }, NOW), []);
});

test("ACP: the standard usage_update is context and cost, never a plan window", () => {
  const msg = { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "usage_update", used: 53000, size: 200000, cost: { amount: 0.045, currency: "USD" } } } };
  assert.deepEqual(readLimitFrame("acp", "a2c", msg, NOW), [{ type: "context", source: "acp-usage", used: 53000, size: 200000, cost: { amount: 0.045, currency: "USD" } }]);
  assert.deepEqual(readLimitFrame("acp", "a2c", { method: "session/update", params: { update: { sessionUpdate: "usage_update", used: "lots" } } }, NOW), []);
  assert.deepEqual(readLimitFrame("acp", "a2c", { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk" } } }, NOW), []);
});

test("limit text: plain hits only, and their reset only when it is stated", () => {
  const yes = [
    ["You've hit your session limit · resets 3:45pm", "five_hour", local(3, 15, 45)],
    ["You’ve hit your weekly limit · resets Mon 12:00am (Europe/London)", "seven_day", local(7, 0)],
    ["You've hit your Sonnet limit · resets 3pm", "seven_day_sonnet", local(3, 15)],
    ["You've hit your monthly spend limit", "spend", null],
    ["Usage limit reached, try again in 2 hours", null, new Date(NOW + 7_200_000).toISOString()],
    ["Error: quota exceeded. Resets at 2026-12-03T18:00:00Z", null, "2026-12-03T18:00:00.000Z"],
    ["Your workspace is out of credits. Add credits to continue.", "spend", null],
  ];
  for (const [text, window, resetsAt] of yes) {
    const hit = limitFromText(text, NOW);
    assert.ok(hit, text);
    assert.equal(hit.window, window, text);
    assert.equal(hit.resetsAt, resetsAt, text);
  }
  const no = [
    "Context limit reached · /compact or /clear to continue",
    "API Error: Rate limited, retrying in 5 seconds",
    "Request rejected (429)",
    "The file is over the 2MiB size limit",
    "prompt is too long: 210000 tokens > 200000 maximum",
    "",
    "x".repeat(5000),
  ];
  for (const text of no) assert.equal(limitFromText(text, NOW), null, text);
});

test("reset times: past clock times mean tomorrow; nonsense is null", () => {
  // 9am today is past at 10:00, so it is tomorrow's.
  assert.equal(new Date(parseReset("resets 9am", NOW)).toISOString(), local(4, 9));
  assert.equal(parseReset("resets 25:99", NOW), null);
  assert.equal(parseReset("try again at 13:61 PM", NOW), null);
  assert.equal(parseReset("resets whenever", NOW), null);
  assert.equal(parseReset("try again at Dec 5th, 2099 9:05 AM", NOW), null, "too far away to believe");
  assert.equal(whenText(local(3, 15, 45), NOW), "15:45");
  assert.equal(whenText(local(7, 0), NOW), "Mon 00:00");
});

function limits({ caps = {}, now = NOW } = {}) {
  let clock = now;
  const timers = [];
  const l = new PlanLimits({
    now: () => clock,
    caps: () => caps,
    label: (a) => ({ claude: "Claude Code", codex: "Codex" })[a] ?? a,
    setTimer: (fn, ms) => {
      const t = { fn, at: clock + ms };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => timers.splice(timers.indexOf(t), 1),
  });
  const advance = (ms) => {
    clock += ms;
    for (const t of [...timers].sort((a, b) => a.at - b.at)) {
      if (t.at <= clock && timers.includes(t)) {
        timers.splice(timers.indexOf(t), 1);
        t.fn();
      }
    }
  };
  return { l, advance, timers };
}

test("a hit pauses automation until its reset, then says so once", () => {
  const { l, advance } = limits();
  const seen = [];
  l.on("hit", (agent) => seen.push(["hit", agent]));
  l.on("reset", (agent, was) => seen.push(["reset", agent, was.kind]));
  const records = [];
  l.on("record", (r) => records.push(r.type));
  l.observe("claude", { type: "limit", source: "claude-error", window: "five_hour", resetsAt: local(3, 11), text: "You've hit your session limit · resets 11am" });
  const p = l.pausedFor("claude");
  assert.equal(p.kind, "limit");
  assert.equal(p.until, local(3, 11));
  assert.match(p.reason, /Claude Code reached its 5-hour limit; it resets at 11:00/);
  assert.equal(l.pausedFor("codex"), null, "another agent is not paused");
  // The same hit, said again by the result: one record, one notice.
  l.observe("claude", { type: "limit", source: "claude-error", window: "five_hour", resetsAt: local(3, 11), text: "again" });
  assert.deepEqual(records, ["limit-hit"]);
  advance(3_600_000 + 6_000);
  assert.equal(l.pausedFor("claude"), null);
  assert.deepEqual(seen, [["hit", "claude"], ["reset", "claude", "limit"]]);
});

test("a hit with no reset time waits for the person, or for the agent to work again", () => {
  const { l } = limits();
  l.observe("codex", { type: "limit", source: "codex-error", window: null, resetsAt: null, text: "try again later" });
  assert.equal(l.pausedFor("codex").until, null);
  assert.match(l.pausedFor("codex").reason, /did not say when it resets/);
  l.clear("codex");
  assert.equal(l.pausedFor("codex"), null);
  l.observe("claude", { type: "limit", source: "claude-error", resetsAt: null }, {});
  l.observe("claude", { type: "windows", source: "claude-stream", status: "allowed", windows: [], at: new Date(NOW + 1000).toISOString() });
  assert.equal(l.pausedFor("claude"), null, "it answered again, allowed");
});

test("a hit whose reset has already passed changes nothing", () => {
  const { l } = limits();
  assert.equal(l.observe("claude", { type: "limit", source: "claude-error", resetsAt: local(3, 9) }), null);
  assert.equal(l.pausedFor("claude"), null);
});

test("soft caps: only on windows the agent reports, only while they are current", () => {
  const caps = { claude: { five_hour: 80 }, codex: { five_hour: 50 } };
  const { l, advance } = limits({ caps });
  l.observe("claude", { type: "windows", source: "claude-stream", status: "allowed", windows: [{ id: "five_hour", usedPct: 79, resetsAt: local(3, 12), status: "allowed" }] });
  assert.equal(l.pausedFor("claude"), null, "under the cap");
  l.observe("claude", { type: "windows", source: "claude-stream", status: "allowed_warning", windows: [{ id: "five_hour", usedPct: 82, resetsAt: local(3, 12), status: "allowed_warning" }] });
  const p = l.pausedFor("claude");
  assert.equal(p.kind, "cap");
  assert.equal(p.until, local(3, 12));
  assert.match(p.reason, /82% of its 5-hour limit, at or over your 80% cap/);
  // Codex reports no windows: its cap never applies.
  assert.equal(l.pausedFor("codex"), null);
  advance(2 * 3_600_000 + 6_000);
  assert.equal(l.pausedFor("claude"), null, "the window reset");
});

test("restore from the journal, quietly, oldest first", () => {
  const { l } = limits();
  const said = [];
  l.on("hit", () => said.push("hit"));
  l.restore([
    { type: "plan-usage", agent: "claude", at: local(3, 9), source: "claude-stream", status: "allowed", windows: [{ id: "five_hour", usedPct: 40, resetsAt: local(3, 12) }] },
    { type: "limit-hit", agent: "codex", at: local(3, 9), source: "codex-error", resetsAt: local(3, 13) },
    { type: "limit-hit", agent: "claude", at: local(3, 9), source: "claude-error", resetsAt: null },
    { type: "limit-cleared", agent: "claude", at: local(3, 9, 30) },
  ]);
  assert.deepEqual(said, []);
  assert.equal(l.pausedFor("codex").until, local(3, 13));
  assert.equal(l.pausedFor("claude"), null);
  assert.equal(l.view().claude.windows.windows[0].usedPct, 40);
});

test("fallbacks: another vendor's agent that may run on its own, never another account of the same vendor", () => {
  const label = (a) => a;
  assert.equal(fallbackRefusal(["claude"], "codex", { policyOf: policyFor, label }), null);
  assert.equal(fallbackRefusal(["codex"], "copilot", { policyOf: policyFor, label }), null);
  assert.match(fallbackRefusal(["claude"], "claude", { policyOf: policyFor, label }), /different one/);
  assert.match(fallbackRefusal(["claude"], "claude-acp", { policyOf: policyFor, label }), /same vendor/);
  assert.match(fallbackRefusal(["codex"], "codex-acp", { policyOf: policyFor, label }), /same vendor/);
  assert.match(fallbackRefusal(["claude"], "opencode", { policyOf: policyFor, label }), /cannot tell/);
  assert.match(fallbackRefusal(["claude"], "qwen", { policyOf: policyFor, label }), /only when you drive it/);
  assert.match(fallbackRefusal(["claude"], "node ./my-agent.mjs", { policyOf: policyFor, label }), /not an agent Sochen Board knows/);
  assert.equal(vendorOf("claude"), vendorOf("claude-acp"));
});

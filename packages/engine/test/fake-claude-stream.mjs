/**
 * A fake `claude -p --input-format stream-json --output-format stream-json`
 * for testing the native driver without spending tokens. Emits the real
 * message shapes: system/init, assistant (text + tool_use), user
 * (tool_result), result. The prompt text picks the scenario:
 *
 *   "fail"         the test run comes back red
 *   "slow"         the turn takes a while (for cancel tests)
 *   "steps"        three tool calls, 300 ms each, before the test run (for
 *                  messages sent mid-turn)
 *   "late"         messages written during the turn are not taken in it
 *                  (as when one arrives while the result is on its way)
 *   "edit"         an Edit tool call with old_string/new_string (a diff)
 *   "flags"        the reply is the arguments it was started with
 *   "write:<file>" it writes <file> in its folder, as a Write tool call
 *   "reply:"       the reply is "Done: <the prompt>", to tell turns apart
 *   "crash-now"    the process exits with code 3 mid-turn
 *
 * Plan usage and limits, in the shapes Claude Code 2.1 sends them on a
 * subscription login (a `rate_limit_event` after the request; a refused
 * one is an assistant message with `error: "rate_limit"`, the 2.1
 * `api_error: "usage_limit_reached"` and its `rate_limit_info`, and a
 * result with `is_error`):
 *   "usage:<n>"        the 5-hour window is at <n>% (the weekly at half that),
 *                      resetting in an hour; the turn goes on as usual
 *   "limit-hit:<s>"    the request is refused: the 5-hour limit, resetting
 *                      in <s> seconds; the turn ends at once
 *   "limit-text"       a refusal an older build words only in text:
 *                      "You've hit your session limit · resets <h:mm>pm"
 *   "limit-once:<s>"   like limit-hit, but only the first time this process
 *                      sees it; asked again, the turn goes on as usual
 *   "limit-sticky:<s>" like limit-hit, and every later turn of this process
 *                      is refused the same way, whatever it asks
 *   "throttle:<n>"     the next <n> turns of this process (this one first) end
 *                      on a short throttle, as Claude Code words a 429 that is
 *                      not the plan's limit; then turns go on as usual
 *
 * And for an interrupt, by the stopped turn's prompt (as Claude Code 2.1
 * does unless it says otherwise: `cancel_queued` cancels the messages not
 * taken yet, and the answer lists them under `cancelled`):
 *   "keep"         it keeps them instead (a build without cancel_queued):
 *                  the answer lists them under `still_queued`, and each
 *                  runs in a turn of its own, first, unless withdrawn with
 *                  cancel_async_message
 *   "oldcli"       it drops them and its answer says nothing (no receipt)
 *
 * As the real one does (checked against Claude Code 2.1):
 *   - a user message written while a turn runs is taken after the tool
 *     call under way, in the same turn; the reply then says "Heard: …"
 *   - one that arrives too late for the turn starts the next one
 *   - with `--replay-user-messages`, each user message is echoed with
 *     `isReplay: true` when it is taken
 *   - the control request `interrupt` is answered, and the turn ends with
 *     `error_during_execution`; the process and the session stay
 *   - each echo carries the uuid the message was sent with
 *
 * `--resume <id>` continues that session id, as the real one does.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const argv = process.argv.slice(2);
const resumed = argv.indexOf("--resume");
const SID = resumed >= 0 ? argv[resumed + 1] : "fake-claude-session";
const replay = argv.includes("--replay-user-messages");
let running = false;
let generation = 0; // the turn under way; an interrupt moves it on
let current = ""; // the prompt of the turn under way
const inbox = []; // user messages written while a turn runs

send({ type: "system", subtype: "init", session_id: SID, model: "fake-model-1", cwd: process.cwd(), tools: ["Bash", "Edit"] });

const textOf = (msg) => (msg.message?.content ?? []).map((b) => b.text ?? "").join(" ");
const echo = (msg) => {
  if (replay) send({ ...msg, session_id: SID, isReplay: true });
};

/** The messages that came in mid-turn, taken now. */
function takeInbox() {
  const taken = inbox.splice(0);
  for (const m of taken) echo(m);
  return taken.map(textOf);
}

async function turn(first) {
  running = true;
  const mine = ++generation;
  const cancelled = () => mine !== generation;
  echo(first);
  const text = textOf(first);
  current = text;
  if (text.includes("crash-now")) process.exit(3);
  if (limitScenario(text)) return endTurn();
  const heard = [];
  // "late": messages written during this turn arrive too late for it.
  const take = () => (text.includes("late") ? [] : takeInbox());
  send({ type: "assistant", session_id: SID, message: { role: "assistant", content: [{ type: "text", text: "On it." }], usage: { output_tokens: 12 } } });
  await sleep(text.includes("slow") ? 1500 : 30);
  if (cancelled()) return;

  if (text.includes("steps")) {
    for (let i = 1; i <= 3; i++) {
      const id = `toolu_s${i}`;
      send({ type: "assistant", session_id: SID, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: `echo step ${i}` } }] } });
      await sleep(300);
      if (cancelled()) return;
      send({ type: "user", session_id: SID, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `step ${i}` }] } });
      heard.push(...take());
    }
  }

  if (text.includes("edit")) {
    send({ type: "assistant", session_id: SID, message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_e1", name: "Edit", input: { file_path: "src/queue.ts", old_string: "ack(job)", new_string: "await ack(job)" } }] } });
    await sleep(20);
    send({ type: "user", session_id: SID, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_e1", content: "Edited src/queue.ts" }] } });
  }

  const write = text.match(/write:(\S+)/);
  if (write) {
    writeFileSync(join(process.cwd(), write[1]), `written by the fake agent\n`);
    send({ type: "assistant", session_id: SID, message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_w1", name: "Write", input: { file_path: write[1], content: "written by the fake agent\n" } }] } });
    send({ type: "user", session_id: SID, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_w1", content: `Wrote ${write[1]}` }] } });
  }

  const red = text.includes("fail");
  send({ type: "assistant", session_id: SID, message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_t1", name: "Bash", input: { command: "pnpm test" } }] } });
  await sleep(20);
  if (cancelled()) return;
  send({ type: "user", session_id: SID, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_t1", is_error: red, content: red ? "Exit code 1\n      Tests  2 failed | 9 passed (11)\n FAIL tests/a.ts" : "      Tests  11 passed (11)" }] } });
  heard.push(...take());
  const reply = text.includes("modes") ? `mode: ${mode}` : text.includes("flags") ? `started with: ${argv.join(" ")}${text.includes("memory env") ? ` | memory env: ${process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? "unset"}` : ""}` : text.startsWith("reply:") ? `Done: ${text}` : heard.length ? `Heard: ${heard.join(" / ")}` : red ? "Two tests are red." : "All green.";
  send({ type: "assistant", session_id: SID, message: { role: "assistant", content: [{ type: "text", text: reply }], usage: { output_tokens: 8 } } });
  send({ type: "result", subtype: "success", is_error: false, session_id: SID, num_turns: 1, total_cost_usd: 0.0042, usage: { output_tokens: 20 } });
  endTurn();
}

// The permission mode now in force: the one it was started with, changed by set_permission_mode ("modes": the reply says it).
let mode = argv[argv.indexOf("--permission-mode") + 1] ?? "default";
let limitedOnce = false;
let stuck = null; // "limit-sticky": every turn from then on is refused, resetting in this many seconds
let throttles = 0; // "throttle:<n>": turns still to end on a throttle
const clock = (ms) => {
  const d = new Date(ms);
  const h = d.getHours() % 12 || 12;
  return `${h}:${String(d.getMinutes()).padStart(2, "0")}${d.getHours() < 12 ? "am" : "pm"}`;
};

/** The usage and limit scenarios; true when the turn was refused and is over. */
function limitScenario(text) {
  const usage = /usage:(\d+)/.exec(text);
  const now = Math.floor(Date.now() / 1000);
  if (usage) {
    const used = Number(usage[1]) / 100;
    const resetsAt = now + 3600;
    send({
      type: "rate_limit_event",
      session_id: SID,
      rate_limit_info: {
        status: used >= 0.8 ? "allowed_warning" : "allowed",
        resetsAt,
        rateLimitType: "five_hour",
        utilization: used,
        unifiedWindows: {
          five_hour: { utilization: used, resetsAt, status: used >= 0.8 ? "allowed_warning" : "allowed" },
          seven_day: { utilization: used / 2, resetsAt: now + 4 * 86400, status: "allowed" },
        },
      },
    });
    return false;
  }
  const throttle = /throttle:(\d+)/.exec(text);
  if (throttle) throttles = Number(throttle[1]);
  if (throttles > 0) {
    throttles--;
    const said = "Server is temporarily limiting requests (not your usage limit) · Rate limited";
    send({ type: "assistant", session_id: SID, error: "rate_limit", message: { role: "assistant", content: [{ type: "text", text: said }] } });
    send({ type: "result", subtype: "success", is_error: true, result: said, session_id: SID, num_turns: 1, usage: { input_tokens: 0, output_tokens: 0 } });
    return true;
  }
  const sticky = /limit-sticky:(\d+)/.exec(text);
  if (sticky) stuck = Number(sticky[1]);
  const hit = /limit-(hit|once):(\d+)/.exec(text) ?? (stuck !== null ? [null, "hit", String(stuck)] : null);
  const worded = text.includes("limit-text");
  if (!hit && !worded) return false;
  if (hit?.[1] === "once" && limitedOnce) return false;
  limitedOnce = true;
  const resetsAt = now + Number(hit?.[2] ?? 3600);
  const line = `You've hit your session limit · resets ${clock(resetsAt * 1000)}`;
  const info = { status: "rejected", resetsAt, rateLimitType: "five_hour", utilization: 1, isUsingOverage: false };
  if (hit) {
    send({ type: "rate_limit_event", session_id: SID, rate_limit_info: { ...info, unifiedWindows: { five_hour: { utilization: 1, resetsAt, status: "rejected" }, seven_day: { utilization: 0.6, resetsAt: now + 4 * 86400, status: "allowed" } } } });
  }
  send({
    type: "assistant",
    session_id: SID,
    error: "rate_limit",
    ...(hit ? { is_api_error_message: true, api_error: "usage_limit_reached", api_error_params: { rate_limit_info: info, plan_limit_line: line } } : {}),
    message: { role: "assistant", content: [{ type: "text", text: line }] },
  });
  send({ type: "result", subtype: "success", is_error: true, result: line, session_id: SID, num_turns: 1, usage: { input_tokens: 0, output_tokens: 0 } });
  return true;
}

/** A message that came in too late for the turn starts the next one. */
function endTurn() {
  running = false;
  if (inbox.length) turn(inbox.shift());
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "user") {
    // In order: one it kept queued at an interrupt goes before this one.
    inbox.push(msg);
    if (!running) turn(inbox.shift());
  }
  if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
    const answer = (response) => send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response } });
    const waiting = inbox.map((m) => m.uuid).filter(Boolean);
    const keep = running && (current.includes("keep") || !msg.request.cancel_queued);
    if (running && current.includes("oldcli")) answer({});
    else if (keep) answer({ still_queued: waiting });
    else answer({ still_queued: [], ...(msg.request.cancel_queued ? { cancelled: running ? waiting : [] } : {}) });
    if (!running) return;
    generation++;
    if (!keep) inbox.splice(0);
    send({ type: "user", session_id: SID, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } });
    send({ type: "result", subtype: "error_during_execution", is_error: true, session_id: SID, num_turns: 1, usage: { output_tokens: 0 } });
    running = false;
    // What it kept goes back to the front of the queue and runs in a turn of its own, shortly.
    if (keep) setTimeout(() => !running && inbox.length && turn(inbox.shift()), 100);
  }
  if (msg.type === "control_request" && msg.request?.subtype === "set_permission_mode") {
    mode = msg.request.mode;
    send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
  }
  if (msg.type === "control_request" && msg.request?.subtype === "cancel_async_message") {
    const at = inbox.findIndex((m) => m.uuid === msg.request.message_uuid);
    if (at >= 0) inbox.splice(at, 1);
    send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { cancelled: at >= 0, ...(at >= 0 ? { message_uuid: msg.request.message_uuid } : {}) } } });
  }
});

process.on("SIGTERM", () => process.exit(0));

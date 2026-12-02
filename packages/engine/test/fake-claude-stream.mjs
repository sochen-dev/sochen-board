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
 *
 * As the real one does (checked against Claude Code 2.1):
 *   - a user message written while a turn runs is taken after the tool
 *     call under way, in the same turn; the reply then says "Heard: …"
 *   - one that arrives too late for the turn starts the next one
 *   - with `--replay-user-messages`, each user message is echoed with
 *     `isReplay: true` when it is taken
 *   - the control request `interrupt` is answered, and the turn ends with
 *     `error_during_execution`; the process and the session stay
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
  const reply = text.includes("flags") ? `started with: ${argv.join(" ")}` : heard.length ? `Heard: ${heard.join(" / ")}` : red ? "Two tests are red." : "All green.";
  send({ type: "assistant", session_id: SID, message: { role: "assistant", content: [{ type: "text", text: reply }], usage: { output_tokens: 8 } } });
  send({ type: "result", subtype: "success", is_error: false, session_id: SID, num_turns: 1, total_cost_usd: 0.0042, usage: { output_tokens: 20 } });
  endTurn();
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
    if (running) inbox.push(msg);
    else turn(msg);
  }
  if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
    send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { still_queued: [] } } });
    if (!running) return;
    generation++;
    inbox.splice(0);
    send({ type: "user", session_id: SID, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } });
    send({ type: "result", subtype: "error_during_execution", is_error: true, session_id: SID, num_turns: 1, usage: { output_tokens: 0 } });
    running = false;
  }
});

process.on("SIGTERM", () => process.exit(0));

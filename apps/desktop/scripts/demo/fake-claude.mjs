/**
 * A stand-in for `claude -p --input-format stream-json --output-format
 * stream-json`, for demos and screenshots: invented work on an invented
 * repo, never a real session. It speaks the real message shapes, edits
 * real files in its folder (so the diff and the test gate are real), and
 * asks permission through Sochen Board's own relay, as Claude Code does.
 *
 * Tags in the prompt pick the scenario:
 *   [ask]   ask permission to run a command first
 *   [slow]  keep working for a long while
 *   [red]   leave a failing test behind
 *
 * Like Claude Code, it takes a message written while it works after the
 * step it is on (and says so), echoes each message it takes when started
 * with --replay-user-messages, and ends the turn on an interrupt.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
if (process.argv.includes("--version")) {
  console.log("0.0.0-demo (demo agent)");
  process.exit(0);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const argv = process.argv.slice(2);
const SID = `demo-${process.pid}`;
const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : "demo-model";
let n = 0;
const replay = argv.includes("--replay-user-messages");
let running = false;
let generation = 0; // the turn under way; an interrupt moves it on
const inbox = []; // messages written while a turn runs
const STOPPED = Symbol("stopped");
const echo = (msg) => replay && send({ ...msg, session_id: SID, isReplay: true });
const textOf = (msg) => (msg.message?.content ?? []).map((b) => b.text ?? "").join(" ");

send({ type: "system", subtype: "init", session_id: SID, model, cwd: process.cwd(), tools: ["Read", "Edit", "Bash", "TodoWrite"] });

const say = (text) => send({ type: "assistant", session_id: SID, message: { role: "assistant", content: [{ type: "text", text }], usage: { output_tokens: 40 } } });
async function tool(name, input, result, { error = false, wait = 400 } = {}) {
  const id = `toolu_${++n}`;
  send({ type: "assistant", session_id: SID, message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
  const mine = generation;
  await sleep(wait);
  if (mine !== generation) throw STOPPED;
  send({ type: "user", session_id: SID, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: error, content: result }] } });
  // A message that came in while that ran is taken now, in this turn.
  for (const m of inbox.splice(0)) {
    echo(m);
    say(`Noted: "${textOf(m).slice(0, 120)}". Carrying on with that in mind.`);
  }
}
const plan = (items, done) => tool("TodoWrite", { todos: items.map((content, i) => ({ content, status: i < done ? "completed" : i === done ? "in_progress" : "pending" })) }, "ok", { wait: 50 });

/** Ask the person through Sochen Board's relay, the way the permission tool does. */
async function ask(toolName, input) {
  const at = argv.indexOf("--mcp-config");
  if (at < 0) return true;
  const env = JSON.parse(readFileSync(argv[at + 1], "utf8")).mcpServers.sochen.env;
  const headers = { "content-type": "application/json", "x-sochen-token": env.SOCHEN_TOKEN };
  const opened = await fetch(`${env.SOCHEN_FLEET}/api/fleet/${env.SOCHEN_SESSION}/ask`, { method: "POST", headers, body: JSON.stringify({ tool_name: toolName, input, tool_use_id: `toolu_ask_${++n}` }) });
  const { requestId } = await opened.json();
  for (;;) {
    await sleep(500);
    const r = await (await fetch(`${env.SOCHEN_FLEET}/api/fleet/${env.SOCHEN_SESSION}/ask/${requestId}`, { headers })).json();
    if (r.decided) return r.allow;
  }
}

function write(rel, text) {
  mkdirSync(dirname(join(process.cwd(), rel)), { recursive: true });
  writeFileSync(join(process.cwd(), rel), text);
}

async function turn(msg) {
  running = true;
  const mine = ++generation;
  echo(msg);
  try {
    await work(textOf(msg));
  } catch (err) {
    if (err !== STOPPED) throw err;
  }
  if (mine !== generation) return;
  running = false;
  if (inbox.length) turn(inbox.shift());
}

async function work(text) {
  const steps = ["Read the code and the test that covers it", "Make the change", "Run the tests"];
  await plan(steps, 0);
  say("Reading the code first.");
  await tool("Read", { file_path: join(process.cwd(), "src", "total.mjs") }, "export function total(items) {…}");
  await tool("Read", { file_path: join(process.cwd(), "test", "total.test.mjs") }, "test(…)");
  if (text.includes("[ask]")) {
    const allowed = await ask("Bash", { command: "npm ci" });
    if (!allowed) {
      say("Understood, I won't add the package. I'll format the dates by hand instead.");
    }
  }
  await plan(steps, 1);
  if (text.includes("[slow]")) {
    for (let i = 0; i < 90; i++) {
      const mine = generation;
      await sleep(20_000);
      if (mine !== generation) throw STOPPED;
      await tool("Grep", { pattern: `price${i}` }, "no matches", { wait: 100 });
    }
  }
  const stamp = new Date().toISOString().slice(11, 19);
  // A second turn in the same worktree (a workflow's next step) adds its note, not a second export.
  const file = join(process.cwd(), "src", "total.mjs");
  const has = readFileSync(file, "utf8").includes("export const cents");
  appendFileSync(file, has ? `\n// Checked again (${stamp}).\n` : `\n// Rounded to cents before summing (${stamp}).\nexport const cents = (n) => Math.round(n * 100) / 100;\n`);
  await tool("Edit", { file_path: join(process.cwd(), "src", "total.mjs"), old_string: "", new_string: "export const cents" }, "Edited src/total.mjs");
  if (text.includes("[red]")) {
    write("test/rounding.test.mjs", 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { cents } from "../src/total.mjs";\ntest("rounds half up", () => assert.equal(cents(0.125), 0.13));\n');
    await tool("Write", { file_path: join(process.cwd(), "test", "rounding.test.mjs") }, "Wrote test/rounding.test.mjs");
  }
  await plan(steps, 2);
  await tool("Bash", { command: "npm test" }, text.includes("[red]") ? "Exit code 1\n✖ rounds half up\n# tests 4\n# pass 3\n# fail 1" : "# tests 3\n# pass 3\n# fail 0", { error: text.includes("[red]") });
  await plan(steps, 3);
  say(text.includes("[red]") ? "One rounding test fails: 0.125 comes out as 0.12. I left it failing so you can decide the rule." : "Done. The total now rounds to cents before summing, and the tests pass.");
  send({ type: "result", subtype: "success", is_error: false, session_id: SID, total_cost_usd: 0.0, usage: { output_tokens: 120 } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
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
    running = false;
    inbox.splice(0);
    send({ type: "user", session_id: SID, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
    send({ type: "result", subtype: "error_during_execution", is_error: true, session_id: SID, usage: { output_tokens: 0 } });
  }
});
process.on("SIGTERM", () => process.exit(0));

/**
 * A load generator that speaks the same stream-json as the agent CLI the
 * app drives (`-p --input-format stream-json --output-format stream-json`),
 * for the benchmarks only. It never calls a model or the network; every
 * message is invented here. Tags in the prompt pick the load:
 *
 *   [bench:quick]                      one short reply, then the turn ends
 *   [bench:trickle every=2000]         keeps working: one tool call per `every` ms, forever
 *   [bench:stream rate=200 secs=60]    `rate` messages a second for `secs` seconds
 *   [bench:big lines=20000 diff=5000]  a reply `lines` long and a new file of `diff` lines
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  console.log("0.0.0-bench (load generator)");
  process.exit(0);
}

const out = [];
let flushing = false;
/** Lines go out in order; a full pipe holds them here instead of in memory without bound. */
function send(message) {
  out.push(JSON.stringify(message) + "\n");
  if (!flushing) flush();
}
function flush() {
  flushing = true;
  while (out.length) {
    if (!process.stdout.write(out.shift())) {
      process.stdout.once("drain", flush);
      return;
    }
  }
  flushing = false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SID = `bench-${process.pid}`;
let n = 0;
send({ type: "system", subtype: "init", session_id: SID, model: "bench-model", cwd: process.cwd(), tools: ["Read", "Edit", "Bash", "Grep"] });

const say = (text) => send({ type: "assistant", session_id: SID, message: { role: "assistant", content: [{ type: "text", text }], usage: { output_tokens: 20 } } });
const use = (name, input) => {
  const id = `toolu_bench_${++n}`;
  send({ type: "assistant", session_id: SID, message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
  return id;
};
const result = (id, content, error = false) =>
  send({ type: "user", session_id: SID, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: error, content }] } });
const done = () => send({ type: "result", subtype: "success", is_error: false, session_id: SID, total_cost_usd: 0, usage: { output_tokens: 100 } });

const FILES = ["src/total.mjs", "src/cart.mjs", "src/price.mjs", "test/total.test.mjs", "README.md"];
const LINE = "The quick change keeps every total in cents and the tests cover the rounding.";

/** One message of a busy turn, cycling through text, a tool call and its result. */
function step(i, open) {
  const k = i % 4;
  if (k === 0) return say(`Step ${i}: ${LINE}`);
  if (k === 1) {
    const name = ["Read", "Grep", "Bash"][(i >> 2) % 3];
    const input = name === "Read" ? { file_path: join(process.cwd(), FILES[i % FILES.length]) } : name === "Grep" ? { pattern: `price${i}` } : { command: `node --test test/part${i % 7}.test.mjs` };
    open.push(use(name, input));
    return;
  }
  if (k === 2 && open.length) return result(open.shift(), `ok ${i}\n${LINE}\n${LINE}`);
  return say(`Checked ${FILES[i % FILES.length]}.`);
}

async function stream(rate, secs) {
  const total = Math.round(rate * secs);
  const start = Date.now();
  const open = [];
  let i = 0;
  while (i < total) {
    // Catch up to where the clock says we should be, then wait a little.
    const due = Math.min(total, Math.floor(((Date.now() - start) / 1000) * rate));
    while (i < due) step(i++, open);
    await sleep(5);
  }
  while (open.length) result(open.shift(), "ok");
  say(`Streamed ${total} messages in ${((Date.now() - start) / 1000).toFixed(1)} s.`);
}

async function trickle(every) {
  for (let i = 0; ; i++) {
    const id = use("Grep", { pattern: `slow${i}` });
    await sleep(every / 2);
    result(id, "no matches");
    await sleep(every / 2);
  }
}

async function big(lines, diffLines) {
  // A new file in the task's folder: the diff the workspace shows.
  mkdirSync(join(process.cwd(), "src"), { recursive: true });
  const body = Array.from({ length: diffLines }, (_, i) => `export const value${i} = ${i}; // ${LINE}`).join("\n") + "\n";
  writeFileSync(join(process.cwd(), "src", "generated.mjs"), body);
  const id = use("Write", { file_path: join(process.cwd(), "src", "generated.mjs") });
  result(id, `Wrote ${diffLines} lines`);
  // The reply, in messages of 10 lines, with a tool call every 20 messages.
  const open = [];
  for (let at = 0; at < lines; at += 10) {
    const chunk = Array.from({ length: Math.min(10, lines - at) }, (_, j) => `${at + j + 1}. ${LINE}`).join("\n");
    say(chunk + "\n");
    if ((at / 10) % 20 === 19) open.push(use("Read", { file_path: join(process.cwd(), FILES[at % FILES.length]) }));
    if (open.length > 1) result(open.shift(), LINE);
    if ((at / 10) % 200 === 199) await sleep(1);
  }
  while (open.length) result(open.shift(), LINE);
}

const arg = (text, key, fallback) => Number(new RegExp(`${key}=(\\d+)`).exec(text)?.[1] ?? fallback);

async function turn(text) {
  const tag = /\[bench:(\w+)([^\]]*)\]/.exec(text);
  const kind = tag?.[1] ?? "quick";
  const opts = tag?.[2] ?? "";
  if (kind === "trickle") return trickle(arg(opts, "every", 2000));
  if (kind === "stream") await stream(arg(opts, "rate", 200), arg(opts, "secs", 60));
  else if (kind === "big") await big(arg(opts, "lines", 20000), arg(opts, "diff", 5000));
  else say("Done.");
  done();
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "user") turn((msg.message?.content ?? []).map((b) => b.text ?? "").join(" "));
});
process.on("SIGTERM", () => process.exit(0));

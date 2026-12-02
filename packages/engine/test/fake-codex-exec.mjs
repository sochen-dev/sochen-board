/**
 * A fake `codex exec --json`, for testing the Codex driver without a real
 * Codex: one run per prompt, the prompt on stdin, JSON lines back, as the
 * real one does (drivers/codex-exec.mjs). `exec resume <thread> …` goes on
 * in that thread; a new run starts "thread-fake-1". The prompt picks the
 * scenario:
 *
 *   "slow"   the run takes a while before its test run (for stop tests)
 *
 * The reply says which thread it ran in and whether it was resumed:
 * "thread-fake-1 (resumed): <prompt>".
 */
const argv = process.argv.slice(2);
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const at = argv.indexOf("resume");
const resumed = at >= 0;
const thread = resumed ? argv[at + 1] : "thread-fake-1";

let text = "";
process.stdin.on("data", (c) => {
  text += c;
});
process.stdin.on("end", async () => {
  text = text.trim();
  send({ type: "thread.started", thread_id: thread });
  send({ type: "turn.started" });
  send({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "On it." } });
  await sleep(text.includes("slow") ? 1500 : 30);
  send({ type: "item.started", item: { id: "item_1", type: "command_execution", command: "pnpm test", status: "in_progress" } });
  send({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "pnpm test", aggregated_output: "      Tests  11 passed (11)", exit_code: 0, status: "completed" } });
  send({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: `${thread}${resumed ? " (resumed)" : ""}: ${text}` } });
  send({ type: "turn.completed", usage: { output_tokens: 9 } });
});

process.on("SIGTERM", () => process.exit(143));

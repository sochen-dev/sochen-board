/**
 * A fake `codex exec --json`, for testing the Codex driver without a real
 * Codex: one run per prompt, the prompt on stdin, JSON lines back, as the
 * real one does (drivers/codex-exec.mjs). `exec resume <thread> …` goes on
 * in that thread; a new run starts "thread-fake-1". The prompt picks the
 * scenario:
 *
 *   "slow"   the run takes a while before its test run (for stop tests)
 *   "limit-hit:<s>"  (a prompt that begins with it: a handoff that quotes an earlier prompt does not trigger it) the request is refused at the usage limit, in Codex's
 *            words: an `error` event, then `turn.failed`, both saying
 *            "You’ve hit your usage limit. … try again at <h:mm AM>."
 *            (<s> seconds from now); exit 1
 *   "limit-later"    the same, but Codex does not say when ("try again later.")
 *
 * `turn.completed` carries the thread's token total, as Codex's does: a
 * new thread's first run 120 in / 9 out, a resumed one's 240 / 18.
 *
 * The reply says which thread it ran in and whether it was resumed:
 * "thread-fake-1 (resumed): <prompt>".
 *
 * Flags before `exec`, for the version it plays:
 *   --fake-version <v>   what `--version` prints ("codex-cli <v>"; 0.98.0 by default)
 *   --fake-old-config    it fails to load its config, as a Codex older than
 *                        0.45 does, when a `-c mcp_servers.…url` names an
 *                        HTTP server: stderr says so, exit 1, no event
 * Each run appends its argv to the file in FAKE_CODEX_LOG, when set.
 */
import { appendFileSync } from "node:fs";

const all = process.argv.slice(2);
const flag = (name) => all.indexOf(name);
if (all.includes("--version")) {
  if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ version: true }) + "\n");
  const at = flag("--fake-version");
  process.stdout.write(`codex-cli ${at >= 0 ? all[at + 1] : "0.98.0"}\n`);
  process.exit(0);
}
const argv = all.filter((a, i) => !a.startsWith("--fake-") && !(i > 0 && all[i - 1] === "--fake-version"));
if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ argv, token: Boolean(process.env.SOCHEN_INBOX_TOKEN) }) + "\n");
if (all.includes("--fake-old-config") && argv.some((a) => a.startsWith("mcp_servers."))) {
  process.stderr.write("Error loading config.toml: missing field `command` in `mcp_servers.sochen_inbox`\n");
  process.exit(1);
}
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
  const limit = /^limit-hit:(\d+)/.exec(text);
  if (limit || text.startsWith("limit-later")) {
    const at = new Date(Date.now() + Number(limit?.[1] ?? 0) * 1000);
    const clock = `${at.getHours() % 12 || 12}:${String(at.getMinutes()).padStart(2, "0")} ${at.getHours() < 12 ? "AM" : "PM"}`;
    const message = `You’ve hit your usage limit. Upgrade to Pro (https://example.invalid/pro), visit https://example.invalid/usage to purchase more credits or try again ${limit ? `at ${clock}` : "later"}.`;
    send({ type: "error", message });
    send({ type: "turn.failed", error: { message } });
    process.exitCode = 1;
    return;
  }
  send({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "On it." } });
  await sleep(text.includes("slow") ? 1500 : 30);
  send({ type: "item.started", item: { id: "item_1", type: "command_execution", command: "pnpm test", status: "in_progress" } });
  send({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "pnpm test", aggregated_output: "      Tests  11 passed (11)", exit_code: 0, status: "completed" } });
  send({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: `${thread}${resumed ? " (resumed)" : ""}: ${text}` } });
  send({ type: "turn.completed", usage: resumed ? { input_tokens: 240, cached_input_tokens: 0, output_tokens: 18 } : { input_tokens: 120, cached_input_tokens: 0, output_tokens: 9 } });
});

process.on("SIGTERM", () => process.exit(143));

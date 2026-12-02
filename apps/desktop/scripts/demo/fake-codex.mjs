/**
 * A stand-in for `codex exec --json`, for demos and screenshots: one
 * process per turn, invented work on an invented repo. It edits real files
 * so Sochen Board's diff and test gate are real. "[red]" in the prompt
 * leaves a failing test behind; "[slow]" keeps it working.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
if (process.argv.includes("--version")) {
  // A version that takes the inbox tools (CODEX_INBOX_MIN in the engine's Codex driver).
  console.log("codex-cli 0.98.0 (demo agent)");
  process.exit(0);
}
if (process.argv.includes("login")) {
  console.log("Logged in (demo agent)");
  process.exit(0);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", async () => {
  const red = input.includes("[red]");
  send({ type: "thread.started", thread_id: `demo-thread-${process.pid}` });
  send({ type: "turn.started" });
  send({ type: "item.completed", item: { id: "t0", type: "todo_list", items: [{ text: "Find the retry logic", completed: true }, { text: "Back off after a 429", completed: false }, { text: "Run the tests", completed: false }] } });
  await sleep(300);
  send({ type: "item.started", item: { id: "c1", type: "command_execution", command: "rg -n retry src", status: "in_progress" } });
  await sleep(300);
  send({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "rg -n retry src", aggregated_output: "src/retry.mjs:3: export function retry", exit_code: 0, status: "completed" } });
  if (input.includes("[slow]")) await sleep(30 * 60_000);
  appendFileSync(join(process.cwd(), "src", "retry.mjs"), "\n// Wait longer after each 429, up to 30 seconds.\nexport const backoff = (n) => Math.min(30_000, 500 * 2 ** n);\n");
  const changes = [{ path: "src/retry.mjs", kind: "update" }];
  if (red) {
    mkdirSync(join(process.cwd(), "test"), { recursive: true });
    writeFileSync(join(process.cwd(), "test", "sign.test.mjs"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("rejects an old timestamp", () => assert.equal(Date.now() - 600_000 > Date.now(), true));\n');
    changes.push({ path: "test/sign.test.mjs", kind: "add" });
  }
  send({ type: "item.completed", item: { id: "f1", type: "file_change", changes, status: "completed" } });
  await sleep(300);
  send({ type: "item.completed", item: { id: "c2", type: "command_execution", command: "npm test", aggregated_output: red ? "✖ rejects an old timestamp\n# pass 2\n# fail 1" : "# pass 3\n# fail 0", exit_code: red ? 1 : 0, status: red ? "failed" : "completed" } });
  send({ type: "item.completed", item: { id: "m1", type: "agent_message", text: red ? "Backoff is in. The signature test I added fails: old timestamps are still accepted." : "Backoff is in, capped at 30 seconds." } });
  send({ type: "turn.completed", usage: { output_tokens: 80 } });
});

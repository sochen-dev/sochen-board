/**
 * A demo of Sochen Board on invented work: two small repos in a temporary
 * folder, a store seeded with a morning of invented tasks, and stand-in
 * agents (scripts/demo/) in place of Claude Code and Codex. Nothing here
 * touches your own settings, agents, repos or data: HOME, the app's data
 * folder and the worktree root all point into the temporary folder.
 *
 *   node scripts/demo.mjs [folder]     prepare it and start the app
 *   node scripts/demo.mjs --prepare    only prepare; print the environment
 *
 * Start tasks in the app as usual; the demo agents read tags in a prompt:
 * [ask] asks permission first, [slow] keeps working, [red] leaves a test red.
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { git } from "@sochen/engine/worktree.mjs";
import { openStore } from "@sochen/store";

const APP = fileURLToPath(new URL("..", import.meta.url));
const FAKES = fileURLToPath(new URL("./demo/", import.meta.url));
const args = process.argv.slice(2);
const root = args.find((a) => !a.startsWith("--")) ?? join(tmpdir(), `sochen-demo-${Date.now()}`);

async function repo(name, files) {
  const dir = join(root, "repos", name);
  mkdirSync(dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "Demo"]);
  await git(dir, ["config", "user.email", "demo@example.invalid"]);
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "-m", "Start"]);
  return dir;
}

const pkg = (name) => JSON.stringify({ name, private: true, type: "module", scripts: { test: "node --test" } }, null, 2);
const web = await repo("web", {
  "package.json": pkg("web"),
  "src/total.mjs": "export function total(items) {\n  return items.reduce((sum, item) => sum + item.price * item.qty, 0);\n}\n",
  "test/total.test.mjs": 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "../src/total.mjs";\ntest("sums price times quantity", () => assert.equal(total([{ price: 2, qty: 3 }]), 6));\ntest("an empty cart is zero", () => assert.equal(total([]), 0));\ntest("one item", () => assert.equal(total([{ price: 5, qty: 1 }]), 5));\n',
  ".sochen/workflows/implement-review-merge.yaml":
    'name: implement-review-merge\ndescription: Implement, test, have it reviewed, ask you, then merge.\ninputs:\n  task:\n    description: What to build or fix.\ndefaults: { agent: claude, permission: edits }\nsteps:\n  - id: implement\n    prompt: "{{inputs.task}}"\n  - id: test\n    needs: [implement]\n    gate: { fix: implement }\n  - id: review\n    needs: [test]\n    permission: read-only\n    prompt: "Review the changes against: {{inputs.task}}"\n  - id: approve\n    needs: [review]\n    person: "Merge it? The review said: {{steps.review.reply}}"\n  - id: merge\n    needs: [approve]\n    merge: {}\n',
});
const api = await repo("api", {
  "package.json": pkg("api"),
  "src/retry.mjs": "export function retry(fn, tries = 3) {\n  return fn();\n}\n",
  "test/retry.test.mjs": 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { retry } from "../src/retry.mjs";\ntest("calls once", () => assert.equal(retry(() => 1), 1));\ntest("passes the value", () => assert.equal(retry(() => "x"), "x"));\n',
});

const config = join(root, "config");
const userData = join(config, "Sochen Board");
mkdirSync(userData, { recursive: true });
writeFileSync(join(userData, "settings.json"), JSON.stringify({ repos: [{ path: web, name: "web" }, { path: api, name: "api" }], openAtLogin: false, pill: true }, null, 2));

// A morning of invented, finished tasks, so the timeline, history and search have something.
const store = openStore(join(userData, "board.db"));
const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const done = [
  { id: "demo-docs", name: "Export endpoint docs", agent: "Codex", project: api, prompt: "Document the export endpoint, with an example for paging", ago: 190, ms: 9 * 60_000 },
  { id: "demo-skel", name: "Skeleton while prices load", agent: "Claude Code", project: web, prompt: "Show a skeleton row while prices load", ago: 150, ms: 14 * 60_000 },
  { id: "demo-csv", name: "CSV export keeps filters", agent: "Claude Code", project: web, prompt: "Keep the person's filters in the CSV export", ago: 95, ms: 21 * 60_000 },
];
for (const t of done) {
  store.appendEvent({ kind: "started", taskId: t.id, ts: at(t.ago), payload: { name: t.name, agent: t.agent, project: t.project, prompt: t.prompt } });
  store.appendEvent({ kind: "turn", taskId: t.id, ts: at(t.ago - t.ms / 60_000), payload: { name: t.name, agent: t.agent, verdict: "green", counts: { passed: 12, total: 12 }, ms: t.ms, reply: `Done: ${t.prompt.toLowerCase()}. 12/12 tests pass.` } });
  store.appendEvent({ kind: "merged", taskId: t.id, ts: at(t.ago - t.ms / 60_000 - 3), payload: { sha: Math.random().toString(16).slice(2, 9) } });
}
store.close();

const env = {
  ...process.env,
  HOME: join(root, "home"),
  XDG_CONFIG_HOME: config,
  XDG_DATA_HOME: join(root, "data"),
  SOCHEN_WORKTREES: join(root, "wt"),
  SOCHEN_CLAUDE: `${process.execPath} ${join(FAKES, "fake-claude.mjs")}`,
  SOCHEN_CODEX: `${process.execPath} ${join(FAKES, "fake-codex.mjs")}`,
};
delete env.ELECTRON_RUN_AS_NODE;
mkdirSync(env.HOME, { recursive: true });

if (args.includes("--prepare")) {
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "SOCHEN_WORKTREES", "SOCHEN_CLAUDE", "SOCHEN_CODEX"]) console.log(`${key}=${env[key]}`);
} else {
  const electron = createRequire(import.meta.url)("electron");
  spawn(electron, [APP, ...args.filter((a) => a.startsWith("--") && a !== "--prepare")], { stdio: "inherit", env }).on("exit", (code) => process.exit(code ?? 0));
}

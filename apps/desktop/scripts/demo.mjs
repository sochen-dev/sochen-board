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
  ".sochen/workflows/fix-with-test.yaml":
    'name: fix-with-test\ndescription: A failing test for the bug, the fix, the tests, you, then merge.\ninputs:\n  task:\n    description: The bug.\ndefaults: { agent: claude, permission: edits }\nsteps:\n  - id: reproduce\n    prompt: "Add a test that fails because of this bug: {{inputs.task}}"\n  - id: fix\n    needs: [reproduce]\n    prompt: "Fix it so the new test passes: {{inputs.task}}"\n  - id: test\n    needs: [fix]\n    gate: { fix: fix }\n  - id: approve\n    needs: [test]\n    person: "Merge the fix? The agent said: {{steps.fix.reply}}"\n  - id: merge\n    needs: [approve]\n    merge: {}\n',
  ".sochen/factory.yaml":
    'factories:\n  - name: issues-to-merges\n    description: Issues and errors through to merged fixes.\n    intake:\n      - schedule: { cron: "30 9 * * mon-fri", task: "Update one outdated dependency [slow]", title: "Update one dependency" }\n      - manual\n    stations:\n      - id: bugs\n        workflow: fix-with-test\n        when: { label: bug }\n      - id: features\n        workflow: implement-review-merge\n    limits:\n      concurrent: 2\n      daily: { attempts: 40, time: 6h }\n      quiet: "01:00-05:00"\n      retries: 1\n      stop: { reverts: 20%, red: 50%, last: 10 }\n    people: [merge]\n    measure: { followup: 7d }\n',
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

// An invented factory history: two weeks of merged work with its measurements, a little in the
// queue, and work the app will start itself with the stand-in agents. None of it is real.
{
  let seed = 7;
  const rand = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  const iso = (ms) => new Date(ms).toISOString();
  const now = Date.now();
  const { id: factory } = store.sql(
    "INSERT INTO factories (repo, name, digest, definition, source, watch_from, created_at, updated_at) VALUES (?, 'issues-to-merges', 'demo', '{}', ?, ?, ?, ?) RETURNING id",
  ).get(web, join(web, ".sochen", "factory.yaml"), iso(now - 14 * 86_400_000), iso(now - 14 * 86_400_000), iso(now));
  const add = (item) => store.sql(
    `INSERT INTO factory_items (factory_id, source, ref, title, url, labels, untrusted, task, status, reason, station, tries, claimed_at, finished_at, merge_sha, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  ).get(factory, item.source, item.ref, item.title, item.url ?? null, JSON.stringify(item.labels ?? []), item.untrusted ?? 1, item.task ?? null, item.status, item.reason ?? null,
    item.station ?? null, item.tries ?? 1, item.claimedAt, item.finishedAt ?? null, item.sha ?? null, item.finishedAt ?? item.claimedAt).id;
  const measure = (itemId, values) => {
    for (const [metric, [value, detail]] of Object.entries(values)) {
      store.sql("INSERT INTO factory_measures (item_id, metric, value, detail, final, measured_at) VALUES (?, ?, ?, ?, 1, ?)").run(itemId, metric, value, JSON.stringify(detail ?? {}), iso(now));
    }
  };
  const titles = ["Cart total ignores quantity", "Coupon field accepts spaces", "Empty state for saved carts", "Price rounding on refunds", "Keyboard focus in the size picker",
    "Retry the stock check once", "Currency symbol in emails", "Long names break the receipt", "Sort by newest in orders", "Show the delivery window", "Null address on guest checkout",
    "Paging in the export", "Cache the shipping zones", "Slow search on product names", "Typo in the returns page", "Badge count after logout", "Date format in invoices",
    "Lazy-load the review photos", "Disable pay while loading", "Tax line for zero-rated items"];
  let n = 0;
  for (let day = 13; day >= 0; day--) {
    const count = day === 0 ? 2 : Math.floor(rand() * 3.2);
    for (let k = 0; k < count; k++) {
      const finished = now - day * 86_400_000 - (k * 2 + 1) * 3_600_000;
      const lead = (40 + rand() * 260) * 60_000;
      const firstPass = rand() < 0.72 ? 1 : 0;
      const bug = rand() < 0.5;
      const issue = 100 + n;
      const id = add({
        source: bug ? "github" : "manual", ref: bug ? `acme/web#${issue}` : `manual-demo-${n}`, title: titles[n % titles.length], labels: bug ? ["agent", "bug"] : [],
        url: bug ? `https://github.com/acme/web/issues/${issue}` : null, untrusted: bug ? 1 : 0, status: "merged", station: bug ? "bugs" : "features",
        claimedAt: iso(finished - lead), finishedAt: iso(finished), sha: rand().toString(16).slice(2, 9),
      });
      measure(id, {
        lead: [lead], first_pass: [firstPass, { gates: firstPass ? ["green"] : ["red", "green"] }], red_gates: [firstPass ? 0 : 1, { gates: firstPass ? 1 : 2 }],
        attempts: [firstPass ? 5 : 7 + Math.floor(rand() * 2)], person_wait: [(4 + rand() * 50) * 60_000],
        reverted: [n === 3 ? 1 : 0], followup: [n === 5 || n === 11 ? 1 : 0],
      });
      n++;
    }
  }
  const ago = (min) => iso(now - min * 60_000);
  add({ source: "github", ref: "acme/web#141", title: "Stock badge flickers on the product page", labels: ["agent", "bug"], status: "failed", station: "bugs", tries: 2,
    reason: "stopped after 2 tries: test: tests red: 2 of 14 failed", claimedAt: ago(300), finishedAt: ago(95) });
  add({ source: "github", ref: "acme/web#143", title: "Wishlist count is off by one", labels: ["agent", "bug"], status: "skipped", station: "bugs", tries: 0,
    reason: "already being worked on in another task or run", claimedAt: ago(70) });
  // Work the app starts itself, with the stand-in agents: a bug to fix, a slow feature, one left waiting.
  add({ source: "manual", ref: "manual-demo-a", title: "Cart total ignores the bundle discount", labels: ["bug"], untrusted: 0, task: "The cart total ignores the bundle discount; fix it with a test.", status: "queued", station: "bugs", tries: 0, claimedAt: ago(30) });
  add({ source: "manual", ref: "manual-demo-b", title: "Skeleton rows while prices load", untrusted: 0, task: "Show skeleton rows while prices load [slow]", status: "queued", station: "features", tries: 0, claimedAt: ago(25) });
  add({ source: "manual", ref: "manual-demo-c", title: "Export as CSV keeps the sort order", untrusted: 0, task: "Keep the sort order in the CSV export", status: "queued", station: "features", tries: 0, claimedAt: ago(20) });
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

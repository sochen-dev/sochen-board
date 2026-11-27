/**
 * End to end: a workflow started from a GitHub issue answers it when it
 * finishes, through the orchestrator's outbox, the notifier and a fake
 * GitHub. The app freezes right after GitHub took the comment; after the
 * restart the comment is found, not posted again. The post carries only
 * what both the workflow and the person allow.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "@sochen/engine/worktree.mjs";
import { ManualClock, NOTIFY_FIELDS, Orchestrator, parseWorkflow } from "@sochen/orchestrator";
import { openStore } from "@sochen/store";
import { Deliveries, RUN_FIELDS, connect, createRunNotifier } from "../src/index.mjs";
import { fakeService } from "./fake-service.mjs";

const cleanups = [];
after(async () => {
  for (const fn of cleanups.reverse()) await fn().catch(() => {});
});

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "sochen-int-wf-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

async function tempRepo() {
  const dir = await tempDir();
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "Test"]);
  await git(dir, ["config", "user.email", "test@example.invalid"]);
  await writeFile(join(dir, "README.md"), "hi\n");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

async function settle(orch, fn, ms = 20_000) {
  const t0 = Date.now();
  for (;;) {
    await orch.idle();
    if (fn()) return;
    if (Date.now() - t0 > ms) throw new Error("timed out settling");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const WORKFLOW = parseWorkflow(`name: fix-issue
inputs:
  task:
    description: The issue to fix.
    from: [github]
notify:
  - to: source
    on: [succeeded]
    fields: [workflow, status, task, repo]
steps:
  - id: ok
    person: "Done with {{inputs.task}}?"
`, { agents: { claude: "claude" } }).workflow;

test("the notify field names are the integrations' own", () => {
  assert.deepEqual([...NOTIFY_FIELDS].sort(), RUN_FIELDS.map((f) => f.key).sort());
});

test("a run started from an issue comments on it once, even when the app freezes right after posting", async () => {
  const posted = [];
  const gh = await fakeService([
    { method: "GET", path: "/repos/acme/web/issues/7/comments", reply: () => ({ json: posted.map((p, i) => ({ id: i + 1, body: p, html_url: `https://github.com/acme/web/issues/7#c${i + 1}` })) }) },
    { method: "POST", path: "/repos/acme/web/issues/7/comments", reply: (req) => { posted.push(req.body.body); return { status: 201, json: { id: posted.length, html_url: `https://github.com/acme/web/issues/7#c${posted.length}` } }; } },
  ]);
  cleanups.push(() => gh.close());
  const repo = await tempRepo();
  const dir = await tempDir();
  const file = join(dir, "board.db");
  const worktrees = join(dir, "wt");

  // The person ticked workflow and status for GitHub, not the task text or the repo.
  const notifierOver = (store) => createRunNotifier({
    deliveries: new Deliveries({ store }),
    open: (service) => (service === "github" ? connect("github", { token: "gh" + "p_FAKEfakeFAKEfakeFAKEfake0123456789", base: gh.base }) : null),
    ticked: (service) => (service === "github" ? ["workflow", "status"] : null),
  });

  const clockA = new ManualClock();
  const storeA = openStore(file, { now: () => clockA.now() });
  let frozen = false;
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const a = new Orchestrator({
    store: storeA,
    clock: clockA,
    worktrees,
    agents: { claude: "claude" },
    notifier: notifierOver(storeA),
    faults: { afterPerform: (row) => (row.kind === "notify.send" ? ((frozen = true), held) : undefined) },
  });
  cleanups.push(async () => {
    release();
    a.stop();
    storeA.close();
  });
  a.register(WORKFLOW);
  a.start();
  const id = a.startRun({ workflow: "fix-issue", repo, inputs: { task: "SECRET-PROMPT make totals use quantity" }, source: { service: "github", ref: "acme/web#7", url: "https://github.com/acme/web/issues/7", title: "Cart total" } });
  await settle(a, () => a.get(id).waiting.length === 1);
  a.answer({ runId: id, step: "ok" });
  const t0 = Date.now();
  while (!frozen) {
    if (Date.now() - t0 > 20_000) throw new Error("never posted");
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(posted.length, 1, "GitHub took the comment");
  a.stop();

  // The app comes back after the lease ran out.
  const clockB = new ManualClock(clockA.now() + 2 * 60_000);
  const storeB = openStore(file, { now: () => clockB.now() });
  const b = new Orchestrator({ store: storeB, clock: clockB, worktrees, agents: { claude: "claude" }, notifier: notifierOver(storeB) });
  cleanups.push(async () => {
    b.stop();
    storeB.close();
  });
  b.start();
  await settle(b, () => b.get(id).notifications[0]?.status === "sent");
  assert.equal(posted.length, 1, "found by its marker, not posted again");
  assert.equal(gh.calls("POST", "/repos/acme/web/issues/7/comments").length, 1);
  assert.equal(b.get(id).notifications[0].to, "source");

  const body = posted[0];
  assert.match(body, /^Sochen Board: fix-issue finished\./);
  assert.ok(!body.includes("SECRET-PROMPT"), "the workflow asked for the task text; the person did not tick it");
  assert.ok(!body.includes(repo.split(/[\\/]/).at(-1)), "nor the repo");
  assert.match(body, /<!-- sochen-board:[0-9a-f]{16} -->$/);
});

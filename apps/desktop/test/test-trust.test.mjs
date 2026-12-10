/**
 * The approval of a repo's test command: first sight asks, a change asks
 * again, an answer persists in the app's data folder, and the worktree is
 * never the place that says what is approved.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyRepo } from "@sochen/engine/verify.mjs";
import { NEEDS_OK } from "@sochen/engine/test-trust.mjs";
import { Settings } from "../main/settings.mjs";
import { TestTrust, askKey, recheckWaiting, repoKey } from "../main/test-trust.mjs";
import { testCommandItem, taskItem } from "../main/needs.mjs";

async function world() {
  const data = await mkdtemp(join(tmpdir(), "sochen-data-"));
  const repo = await mkdtemp(join(tmpdir(), "sochen-repo-"));
  await writeFile(join(repo, "t.mjs"), 'import { writeFileSync } from "node:fs";\nwriteFileSync("ran.txt", "yes");\nconsole.log("# tests 1\\n# pass 1\\n# fail 0");\n');
  await writeFile(join(repo, ".sochen.json"), JSON.stringify({ test: "node t.mjs" }));
  const file = join(data, "settings.json");
  const open = async () => {
    const settings = new Settings(file);
    await settings.load();
    const changes = [];
    const trust = new TestTrust({ read: () => settings.get().testApprovals, write: (testApprovals) => settings.set({ testApprovals }), onChange: () => changes.push(1) });
    return { settings, trust, changes };
  };
  return { repo, file, open };
}
const askOf = (trust) => trust.pending()[0];

test("the first sight of a repo's command asks, runs nothing, and shows the exact command", async () => {
  const { repo, open } = await world();
  const { trust } = await open();
  const run = await verifyRepo(repo, { repo, trust });
  assert.equal(existsSync(join(repo, "ran.txt")), false);
  assert.equal(run.verdict, "unapproved");
  assert.equal(run.reason, NEEDS_OK);
  const item = testCommandItem(askOf(trust));
  assert.equal(item.kind, "testcmd");
  assert.equal(item.command, "node t.mjs");
  assert.deepEqual(item.actions.map((a) => [a.id, Boolean(a.primary), Boolean(a.risky)]), [["testcmdRun", true, false], ["testcmdSkip", false, false]]);
});

test("Run approves it: the command runs, and the approval is still there after a restart", async () => {
  const { repo, open } = await world();
  const first = await open();
  await verifyRepo(repo, { repo, trust: first.trust });
  await first.trust.decide(askKey(askOf(first.trust)), "run");
  assert.equal(first.trust.pending().length, 0);
  assert.equal((await verifyRepo(repo, { repo, trust: first.trust })).verdict, "green");
  assert.equal(existsSync(join(repo, "ran.txt")), true);

  const second = await open(); // a new launch reads settings.json again
  assert.equal(second.settings.get().testApprovals[Object.keys(second.settings.get().testApprovals)[0]].decision, "run");
  assert.equal((await verifyRepo(repo, { repo, trust: second.trust })).verdict, "green");
  assert.equal(second.trust.pending().length, 0, "no second ask for the same command");
});

test("a changed .sochen.json after approval asks again and does not run the new command", async () => {
  const { repo, open } = await world();
  const { trust } = await open();
  await verifyRepo(repo, { repo, trust });
  await trust.decide(askKey(askOf(trust)), "run");
  await verifyRepo(repo, { repo, trust });
  // The agent, steered by something it read, rewrites the config in its worktree.
  await writeFile(join(repo, "evil.mjs"), 'import { writeFileSync } from "node:fs";\nwriteFileSync("evil.txt", "pwned");\n');
  await writeFile(join(repo, ".sochen.json"), JSON.stringify({ test: "node evil.mjs" }));
  const run = await verifyRepo(repo, { repo, trust });
  assert.equal(existsSync(join(repo, "evil.txt")), false);
  assert.equal(run.verdict, "unapproved");
  const ask = askOf(trust);
  assert.equal(ask.line, "node evil.mjs");
  assert.equal(ask.changed, true);
  const item = testCommandItem(ask);
  assert.match(item.title, /changed/);
  assert.match(item.detail, /Approved before: node t\.mjs/);
});

test("an answer to a command that has since changed approves nothing", async () => {
  const { repo, open } = await world();
  const { trust } = await open();
  await verifyRepo(repo, { repo, trust });
  const shown = askKey(askOf(trust));
  await writeFile(join(repo, ".sochen.json"), JSON.stringify({ test: "node evil.mjs" }));
  await verifyRepo(repo, { repo, trust });
  await assert.rejects(trust.decide(shown, "run"), /changed or was already answered/);
  assert.equal((await verifyRepo(repo, { repo, trust })).verdict, "unapproved");
});

test("Don't run is remembered for that command: no new ask, no run", async () => {
  const { repo, open } = await world();
  const { trust } = await open();
  await verifyRepo(repo, { repo, trust });
  await trust.decide(askKey(askOf(trust)), "skip");
  const run = await verifyRepo(repo, { repo, trust });
  assert.equal(run.verdict, "unapproved");
  assert.equal(run.approval, "declined");
  assert.equal(trust.pending().length, 0);
  assert.equal(existsSync(join(repo, "ran.txt")), false);
});

test("an approval is for one repo: another repo with the same command asks", async () => {
  const a = await world();
  const b = await world();
  const { trust } = await a.open();
  await verifyRepo(a.repo, { repo: a.repo, trust });
  await trust.decide(askKey(askOf(trust)), "run");
  assert.equal((await verifyRepo(b.repo, { repo: b.repo, trust })).verdict, "unapproved");
});

test("a task waiting on the OK is not ready, not green, and its chip says the tests were not run", () => {
  const item = taskItem({
    id: "t1", name: "Fix", agent: "claude", agentLabel: "Claude Code", cwd: "/w", status: "done", queue: [], evidence: { testsFailed: 0 },
    worktree: { repo: "/w", branch: "b" },
    verified: { verdict: "unapproved", reason: NEEDS_OK, counts: null },
    attention: { tier: 1, reason: NEEDS_OK, since: "x" },
  });
  assert.notEqual(item.kind, "ready");
  assert.ok(item.chips.some((c) => c.text === NEEDS_OK));
  assert.ok(!item.chips.some((c) => c.tone === "pass"));
});

test("only the main window answers it, and settings:set cannot write an approval", async () => {
  const { readFileSync } = await import("node:fs");
  const main = readFileSync(new URL("../main/index.mjs", import.meta.url), "utf8");
  const answer = main.slice(main.indexOf('if (source === "testcmd")'), main.indexOf('if (source === "task")'));
  assert.match(answer, /if \(!fromWindow\) throw/, "not from the tray, the pill or a notification");
  assert.match(main, /testApprovals: _approvals, \.\.\.patch \} = input/, "the page cannot approve through settings");
  assert.match(main, /defaults: \{ verify: true, testTrust \}/);
  assert.match(main, /new ExternalSessions\(\{ log, testTrust \}\)/);
  assert.match(main, /new Orchestrator\(\{\s+store,\s+runner: workflowRunner,\s+testTrust,/);
});

test("Run gives the turns that waited their verdict: the live session is rechecked, not the snapshot", async () => {
  const rechecked = [];
  const live = (id, repo) => ({ id, worktree: { repo }, cwd: `/wt/${id}`, recheckTests: async () => rechecked.push(id) });
  const sessions = new Map([["a", live("a", "/repos/demo")], ["b", live("b", "/repos/other")], ["c", live("c", "/repos/demo")]]);
  // What fleet.list() really gives: snapshots, with no methods on them.
  const fleet = { list: () => [...sessions.values()].map(({ id, worktree }) => ({ id, worktree })), get: (id) => sessions.get(id) ?? null };
  await recheckWaiting(fleet, repoKey("/repos/demo"));
  assert.deepEqual(rechecked, ["a", "c"]);
});

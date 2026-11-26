/**
 * End to end, with the engine's fake agents standing in for real ones:
 * the example workflow runs through the fleet, the repo's own tests gate
 * it, a person approves, and the work lands as one commit.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Fleet } from "@sochen/engine/fleet.mjs";
import { git } from "@sochen/engine/worktree.mjs";
import { FleetRunner } from "../src/runner.mjs";
import { cleanupAll, settle, setup, tempRepo, until } from "./helpers.mjs";

const FAKES = fileURLToPath(new URL("../../engine/test/", import.meta.url));
process.env.SOCHEN_CLAUDE = `node ${join(FAKES, "fake-claude-stream.mjs")}`;

const fleets = [];
after(async () => {
  for (const fleet of fleets) await fleet.closeAll();
  await cleanupAll();
});

test("the example workflow, end to end: implement, gate, review, approve, merge", async () => {
  const repo = await tempRepo();
  // The example has Codex review; the engine's fakes include only Claude Code,
  // so here a second Claude Code session is the second agent.
  const example = await readFile(new URL("../examples/implement-review-merge.yaml", import.meta.url), "utf8");
  await mkdir(join(repo, ".sochen", "workflows"), { recursive: true });
  await writeFile(join(repo, ".sochen", "workflows", "irm.yaml"), example.replace("agent: codex", "agent: claude"));
  const fleet = new Fleet({ record: false });
  fleets.push(fleet);
  const { orch, store } = await setup({ runner: new FleetRunner(fleet) });
  const loaded = await orch.loadRepo(repo);
  assert.deepEqual(loaded.errors, []);
  assert.deepEqual(loaded.workflows.map((w) => [w.name, w.version]), [["implement-review-merge", 1]]);
  assert.equal((await orch.loadRepo(repo)).workflows[0].added, false, "loading it again is the same version");

  orch.start();
  const id = orch.startRun({ workflow: "implement-review-merge", repo, inputs: { task: "write:feature.txt and test it" } });
  await settle(orch, () => orch.get(id).waiting.length === 1, 60_000);

  const run = orch.get(id);
  const byName = Object.fromEntries(run.steps.map((s) => [s.name, s]));
  assert.deepEqual(run.steps.map((s) => [s.name, s.status]), [
    ["implement", "succeeded"], ["test", "succeeded"], ["review", "succeeded"], ["approve", "waiting"], ["merge", "pending"],
  ]);
  assert.deepEqual(run.steps.map((s) => [s.name, s.needs]), [
    ["implement", []], ["test", ["implement"]], ["review", ["test"]], ["approve", ["review"]], ["merge", ["approve"]],
  ], "each step names the steps it waits on, for drawing the graph");
  assert.deepEqual(run.steps.map((s) => s.attempts), [1, 1, 1, 1, 0]);
  assert.equal(byName.test.output.verdict, "green", "the repo's own tests, run by Sochen Board");
  assert.equal(byName.test.output.command, "npm test");
  assert.equal(byName.review.output.reply, "All green.");
  assert.match(run.waiting[0].ask, /^Merge "write:feature.txt and test it"\? The tests are green\. The review said:\n\nAll green\.\n$/);
  assert.equal(store.db.prepare("SELECT session FROM attempts WHERE run_id = ? ORDER BY id LIMIT 1").get(id).session, "fake-claude-session");
  assert.deepEqual(fleet.list(), [], "each attempt's session closes when its turn is checkpointed");
  assert.ok(store.needsYou().some((n) => n.id === id && n.tier === 0));
  assert.ok(existsSync(join(run.worktree, "feature.txt")));

  orch.answer({ runId: id, step: "approve" });
  await settle(orch, () => orch.run(id).status === "succeeded", 60_000);
  assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "written by the fake agent\n");
  const message = await git(repo, ["log", "-1", "--format=%B"]);
  assert.match(message, /^implement-review-merge: write:feature\.txt and test it\n\nChecked by Sochen Board: npm test green, /);
  await until(() => !existsSync(run.worktree));
  assert.equal(store.listTasks().find((t) => t.id === id).status, "merged");
  assert.equal(store.needsYou().some((n) => n.id === id), false);
});

test("the fleet runner relays activity, permission asks and a nudge, through an engine fake agent", async () => {
  const fleet = new Fleet({ record: false });
  fleets.push(fleet);
  const runner = new FleetRunner(fleet);
  const seen = { events: 0, sessions: [], blocked: [], turns: [], exits: [] };
  const hooks = {
    event: () => seen.events++,
    session: (id) => seen.sessions.push(id),
    blocked: (on, detail) => seen.blocked.push([on, detail?.title ?? null]),
    turn: (result) => seen.turns.push(result),
    exit: (message) => seen.exits.push(message),
  };
  const agent = `node ${join(FAKES, "fake-acp-agent.mjs")}`;
  const handle = runner.start({ key: "nudge-1", name: "nudge", agent, cwd: process.cwd(), prompt: "slow one", permission: "ask" }, hooks);
  assert.equal(runner.owns("nudge-1"), true);
  assert.equal(runner.owns("someone-else"), false);
  await until(() => seen.events > 0 && fleet.get("nudge-1").status === "working");
  handle.nudge("Still there? Carry on.");
  await until(() => seen.turns.length === 1);
  // The interrupted turn is swallowed; the turn that counts is the nudge's.
  assert.deepEqual(seen.turns.map((t) => t.stopReason), ["end_turn"]);
  assert.equal(seen.turns[0].reply, "all green");
  assert.deepEqual(seen.sessions, ["sess-fake-1"]);

  fleet.get("nudge-1").prompt("ask first");
  await until(() => seen.blocked.length === 1);
  assert.deepEqual(seen.blocked[0], [true, "Write .env"]);
  fleet.get("nudge-1").answerPermission("allow-once");
  await until(() => seen.turns.length === 2);
  assert.deepEqual(seen.blocked[1], [false, null]);

  handle.stop();
  assert.equal(fleet.get("nudge-1"), null);
  assert.deepEqual(seen.exits, [], "a stop that was asked for is not an exit");
});

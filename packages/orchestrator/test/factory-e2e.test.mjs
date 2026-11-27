/**
 * A factory end to end, with the engine's fake Claude Code in the fleet:
 * an issue comes in, its station's workflow implements it, the repo's own
 * tests gate it, a second agent reviews, a person approves the merge, and
 * the factory measures what came of it, including a person's later edit
 * and a revert, from the repo's history.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Fleet } from "@sochen/engine/fleet.mjs";
import { git } from "@sochen/engine/worktree.mjs";
import { FleetRunner } from "../src/runner.mjs";
import { untrustedNote } from "../src/factory.mjs";
import { FakeSources, commitFiles, factories } from "./factory-helpers.mjs";
import { cleanupAll, settle, setup, tempRepo } from "./helpers.mjs";

const FAKES = fileURLToPath(new URL("../../engine/test/", import.meta.url));
process.env.SOCHEN_CLAUDE = `node ${join(FAKES, "fake-claude-stream.mjs")}`;

const fleets = [];
after(async () => {
  for (const fleet of fleets) await fleet.closeAll();
  await cleanupAll();
});

const FACTORY = `factories:
  - name: issues-to-merges
    intake:
      - github: { repo: acme/web, label: agent }
    stations:
      - workflow: implement-review-merge
    limits: { concurrent: 1 }
    measure: { followup: 7d }
`;

test("a factory, end to end: intake, workflow, gate, a person's merge, and what came of it measured", async () => {
  const repo = await tempRepo();
  const example = await readFile(new URL("../examples/implement-review-merge.yaml", import.meta.url), "utf8");
  await commitFiles(repo, {
    ".sochen/workflows/implement-review-merge.yaml": example.replace("agent: codex", "agent: claude"),
    ".sochen/factory.yaml": FACTORY,
  }, "a factory");
  const sources = new FakeSources({
    github: [{ ref: "acme/web#7", title: "Add the feature file", labels: ["agent"], url: "https://github.com/acme/web/issues/7", body: "write:feature.txt and test it" }],
  });
  const fleet = new Fleet({ record: false });
  fleets.push(fleet);
  const ctx = await setup({ runner: new FleetRunner(fleet) });
  const f = factories(ctx, { sources });
  const loaded = await f.load(repo);
  assert.deepEqual(loaded.errors, []);
  const id = loaded.factories[0].id;
  ctx.orch.start();

  // Intake → the station's workflow.
  await f.pass();
  let item = f.get(id).items[0];
  assert.deepEqual([item.source, item.ref, item.status, item.station], ["github", "acme/web#7", "running", "implement-review-merge"]);
  const runId = item.runId;
  assert.ok(ctx.orch.get(runId).inputs.task.startsWith(untrustedNote("GitHub")));

  // The agents work, the repo's tests gate it, the review runs; then it asks a person.
  await settle(ctx.orch, () => ctx.orch.get(runId).waiting.length === 1, 60_000);
  item = f.get(id).items[0];
  assert.deepEqual([item.step, item.waiting], ["approve", true], "the view says it waits on you");
  const run = ctx.orch.get(runId);
  assert.equal(run.steps.find((s) => s.name === "test").output.verdict, "green");

  // A person approves the merge twenty minutes later.
  ctx.clock.t += 20 * 60_000;
  ctx.orch.answer({ runId, step: "approve" });
  await settle(ctx.orch, () => ctx.orch.run(runId).status === "succeeded", 60_000);
  assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "written by the fake agent\n");

  // The factory sees the merge and measures it.
  await f.pass();
  item = f.item(item.id);
  assert.equal(item.status, "merged");
  const sha = await git(repo, ["rev-parse", "HEAD"]);
  assert.equal(item.mergeSha, sha, "the merge commit, looked up in full");
  let m = f.measuresOf(item.id);
  assert.equal(m.attempts.value, 5, "implement, test, review, approve, merge");
  assert.equal(m.first_pass.value, 1, "the repo's tests were green the first time");
  assert.equal(m.red_gates.value, 0);
  assert.equal(m.person_wait.value, 20 * 60_000);
  assert.ok(m.lead.value >= 20 * 60_000);
  assert.deepEqual([m.reverted.value, m.followup.value], [0, 0]);
  const view = f.get(id);
  assert.deepEqual(view.measures.summary.merged, { value: 1, n: 1 });
  assert.deepEqual(view.measures.summary.first_pass, { value: 1, n: 1 });

  // A person comes back to the same file, then reverts the merge.
  await writeFile(join(repo, "feature.txt"), "written by the fake agent\nand fixed by hand\n");
  await git(repo, ["commit", "-q", "-am", "Fix the feature by hand"]);
  await git(repo, ["revert", "--no-edit", sha]).catch(async () => {
    await git(repo, ["revert", "--abort"]).catch(() => {});
    await git(repo, ["rm", "-q", "feature.txt"]);
    await git(repo, ["commit", "-q", "-m", `Revert "${(await git(repo, ["show", "-s", "--format=%s", sha]))}"\n\nThis reverts commit ${sha}.`]);
  });
  await f.pass({ force: true });
  m = f.measuresOf(item.id);
  assert.equal(m.followup.value, 1);
  assert.equal(m.followup.detail.commits[0].subject, "Fix the feature by hand");
  assert.equal(m.reverted.value, 1);
  assert.equal(f.get(id).stop.reverts.count, 1);

  // The issue is still open at the service; it was claimed once and is never started again.
  await f.pass({ force: true });
  assert.equal(ctx.store.sql("SELECT count(*) AS n FROM runs").get().n, 1);
});

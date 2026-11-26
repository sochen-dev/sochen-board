/**
 * Checkpoints in a real temporary git repo: a hidden ref per agent turn,
 * an exact restore, and a rollback that can itself be undone.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "@sochen/engine/worktree.mjs";
import { checkpointRef, restoreCheckpoint, saveCheckpoint, treeOf } from "../src/git.mjs";
import { ScriptedRunner, cleanupAll, settle, setup, tempRepo, workflow } from "./helpers.mjs";

after(cleanupAll);

test("a checkpoint is a hidden ref; restoring it puts the files back exactly and touches nothing else", async () => {
  const repo = await tempRepo();
  await writeFile(join(repo, ".gitignore"), "build/\n");
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "-m", "ignore build"]);
  const deps = await mkdtemp(join(tmpdir(), "sochen-deps-"));
  await symlink(deps, join(repo, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const head = await git(repo, ["rev-parse", "HEAD"]);
  await writeFile(join(repo, "package.json"), '{"name":"t","changed":1}');
  await git(repo, ["add", "package.json"]); // something staged, to see the index is left alone
  const staged = await git(repo, ["diff", "--cached", "--name-only"]);

  const one = await saveCheckpoint(repo, checkpointRef("run-x", "build", 1), { message: "after turn 1" });
  assert.equal(one.tree, await treeOf(repo), "the tree is the worktree as it is");
  assert.equal(await git(repo, ["rev-parse", one.ref]), one.commit);
  assert.equal(await git(repo, ["rev-parse", "HEAD"]), head, "no commit on the branch");
  assert.equal(await git(repo, ["log", "--oneline", "-1", "--format=%s", one.commit]), "after turn 1");

  // The next turn changes a file, adds new ones in a new folder, deletes one, and builds.
  await writeFile(join(repo, "package.json"), '{"name":"t","changed":2}');
  await mkdir(join(repo, "src", "deep"), { recursive: true });
  await writeFile(join(repo, "src", "deep", "new.mjs"), "export {}\n");
  await rm(join(repo, "tests", "a.test.mjs"));
  await mkdir(join(repo, "build"));
  await writeFile(join(repo, "build", "out.js"), "built");
  const two = await saveCheckpoint(repo, checkpointRef("run-x", "build", 2));
  assert.notEqual(two.tree, one.tree);

  await restoreCheckpoint(repo, one.commit);
  assert.equal(await treeOf(repo), one.tree);
  assert.equal(readFileSync(join(repo, "package.json"), "utf8"), '{"name":"t","changed":1}');
  assert.equal(existsSync(join(repo, "src")), false, "new files and the folders they made are gone");
  assert.match(readFileSync(join(repo, "tests", "a.test.mjs"), "utf8"), /test\("a"/);
  assert.ok(existsSync(join(repo, "build", "out.js")), "ignored files are not the checkpoint's to touch");
  assert.ok(existsSync(join(repo, "node_modules")), "nor are linked dependencies");
  assert.equal(await git(repo, ["rev-parse", "HEAD"]), head);
  assert.equal(await git(repo, ["diff", "--cached", "--name-only"]), staged);

  await restoreCheckpoint(repo, two.commit);
  assert.equal(await treeOf(repo), two.tree, "and forward again");
});

test("rolling a step back restores its worktree to its checkpoint, saving what it replaces first", async () => {
  const repo = await tempRepo();
  const runner = new ScriptedRunner({
    onStart: (e) => {
      if (e.spec.prompt === "first") writeFileSync(join(e.spec.cwd, "notes.txt"), "one\n");
      else {
        writeFileSync(join(e.spec.cwd, "notes.txt"), "two\n");
        writeFileSync(join(e.spec.cwd, "extra.txt"), "more\n");
      }
    },
  });
  const { orch } = await setup({ runner });
  orch.register(workflow(`name: two-steps
steps:
  - id: first
    prompt: first
  - id: second
    needs: [first]
    prompt: second
`));
  orch.start();
  const id = orch.startRun({ workflow: "two-steps", repo });
  await settle(orch, () => runner.starts.length === 1);
  runner.finish(runner.starts[0]);
  await settle(orch, () => runner.starts.length === 2);
  await assert.rejects(orch.rollback(id, "first"), /wait until nothing is working/);
  runner.finish(runner.starts[1]);
  await settle(orch, () => orch.run(id).status === "succeeded");

  const cwd = orch.run(id).worktree.path;
  assert.deepEqual(orch.checkpoints(id).map((c) => [c.step, c.seq, c.label]), [
    ["first", 0, "before the first turn"],
    ["first", 1, "after attempt 1"],
    ["second", 0, "before the first turn"],
    ["second", 1, "after attempt 2"],
  ]);
  const [, afterFirst, , afterSecond] = orch.checkpoints(id);
  assert.ok(afterFirst.ref.startsWith(`refs/sochen/checkpoints/${id}/first/`));

  const { restored, saved } = await orch.rollback(id, "first");
  assert.equal(restored.seq, 1);
  assert.equal(readFileSync(join(cwd, "notes.txt"), "utf8"), "one\n");
  assert.equal(existsSync(join(cwd, "extra.txt")), false);
  assert.equal(await treeOf(cwd), afterFirst.tree);
  assert.equal(saved.tree, afterSecond.tree, "what it replaced is kept");

  // So a rollback can be undone.
  await orch.rollback(id, "first", { seq: saved.seq });
  assert.equal(readFileSync(join(cwd, "extra.txt"), "utf8"), "more\n");
  await assert.rejects(orch.rollback(id, "first", { seq: 99 }), /has no checkpoint 99/);
});

test("a file edited in the same second git last looked at it is still seen as changed", async () => {
  const repo = await tempRepo();
  const file = join(repo, "same-size.txt");
  // Edit, stage, and edit again to the same size, all inside one second:
  // only the file's content tells the two versions apart.
  for (;;) {
    const second = Math.floor(Date.now() / 1000);
    writeFileSync(file, "version 1\n");
    await git(repo, ["add", "same-size.txt"]);
    writeFileSync(file, "version 2\n");
    if (Math.floor(Date.now() / 1000) === second) break;
  }
  // The checkpoint is taken a second later, as one would be after a turn.
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  const saved = await saveCheckpoint(repo, checkpointRef("run-r", "s", 1));
  assert.equal(await git(repo, ["cat-file", "-p", `${saved.tree}:same-size.txt`]), "version 2");
});

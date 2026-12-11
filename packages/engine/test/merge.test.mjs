/**
 * A task in its own worktree, end to end against the fake Claude Code:
 * the queued step goes out after green, Merge lands one commit whose body
 * tells the whole story, and the task never flashes as exited on the way.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fleet } from "../src/fleet.mjs";
import { git } from "../src/worktree.mjs";
import { ClaudeStreamBuilder } from "../src/claude-stream.mjs";

process.env.SOCHEN_CLAUDE = `node ${join(import.meta.dirname, "fake-claude-stream.mjs")}`;
process.env.SOCHEN_WORKTREES = await mkdtemp(join(tmpdir(), "sochen-merge-wt-"));

const fleets = [];
after(async () => {
  for (const f of fleets) await f.closeAll();
});

const until = (fn, ms = 20000) =>
  new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const v = fn();
      if (v) return resolve(v);
      if (Date.now() - t0 > ms) return reject(new Error("timed out waiting"));
      setTimeout(tick, 25);
    };
    tick();
  });

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "sochen-merge-repo-"));
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "Test"]);
  await git(dir, ["config", "user.email", "test@example.invalid"]);
  await git(dir, ["config", "core.autocrlf", "false"]);
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "m", private: true, type: "module", scripts: { test: "node --test" } }));
  await mkdir(join(dir, "tests"));
  await writeFile(join(dir, "tests", "a.test.mjs"), 'import { test } from "node:test";\ntest("a", () => {});\n');
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

test("Merge lands one commit naming every prompt and the last check, and never shows the task as exited", async () => {
  const dir = await repo();
  const fleet = new Fleet({ defaults: { testTrust: { check: () => "approved" } } }); // the person approved the repo's test command
  fleets.push(fleet);
  const snap = await fleet.launchTask({ agent: "claude", cwd: dir, worktree: true, prompt: "edit the first thing", queue: ["then the second thing"] });
  const s = fleet.get(snap.id);
  await until(() => s.status === "done" && s.turns === 2 && s.verified?.verdict === "green");

  // What the agent would have changed.
  await writeFile(join(s.worktree.path, "b.txt"), "from the task\n");
  const seen = [];
  s.on("change", () => seen.push(s.status));
  const sha = await s.merge();
  assert.ok(!seen.includes("exited"), `statuses during merge: ${seen.join(", ")}`);
  assert.equal(s.worktree, null);

  const message = await git(dir, ["log", "-1", "--format=%B"]);
  assert.equal(await git(dir, ["rev-parse", "--short", "HEAD"]), sha);
  assert.match(message, /^Claude Code: edit the first thing/);
  assert.match(message, /Prompts:\n- edit the first thing\n- then the second thing/);
  // Inside node --test, a nested node --test reports to its parent and prints
  // no count, so only the verdict is pinned here.
  assert.match(message, /\n\nChecked by Sochen Board: npm test green, .+\.$/);
  assert.ok(existsSync(join(dir, "b.txt")));
});

test("what a task is doing names files from its folder", () => {
  const cwd = process.platform === "win32" ? "C:\\work\\wt\\abc" : "/work/wt/abc";
  const file = process.platform === "win32" ? "C:\\work\\wt\\abc\\src\\q.ts" : "/work/wt/abc/src/q.ts";
  const b = new ClaudeStreamBuilder({ cwd });
  b.feed("c2a", { type: "user", message: { role: "user", content: [{ type: "text", text: "go" }] } });
  b.feed("a2c", { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: file, old_string: "a", new_string: "b" } }] } });
  assert.equal(b.activity.text, "editing src/q.ts");
});

test("Merge stops the task's running dev server first, so its worktree can go", async () => {
  const dir = await repo();
  // The dev server writes into its folder while it runs, as real ones do.
  await writeFile(join(dir, "serve.mjs"), 'import { createServer } from "node:http";\nimport { writeFileSync } from "node:fs";\nsetInterval(() => writeFileSync(".serve-heartbeat", String(Date.now())), 200);\ncreateServer((q, s) => s.end("ok")).listen(Number(process.env.PORT), "127.0.0.1", () => console.log(`up at http://localhost:${process.env.PORT}/`));\n');
  await writeFile(join(dir, ".sochen.json"), JSON.stringify({ run: "node serve.mjs" }));
  await writeFile(join(dir, ".gitignore"), ".serve-heartbeat\n");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "-m", "a dev server"]);
  const fleet = new Fleet({ defaults: { testTrust: { check: () => "approved" } } }); // the person approved the repo's test command
  fleets.push(fleet);
  const snap = await fleet.launchTask({ agent: "claude", cwd: dir, worktree: true, prompt: "edit the first thing" });
  const s = fleet.get(snap.id);
  await until(() => s.status === "done" && s.verified?.verdict === "green");
  await s.startRun();
  await until(() => s.snapshot().run?.status === "running");
  assert.equal(s.snapshot().run.url, `http://localhost:${s.ports.base}/`);
  const path = s.worktree.path;
  await writeFile(join(path, "c.txt"), "from the task\n");

  await s.merge();
  assert.equal(s.snapshot().run.status, "stopped");
  assert.equal(existsSync(path), false);
});

test("a helper's work merges into the worktree of the task it helped: one commit there, no hook run, the person's branch untouched", async () => {
  const dir = await repo();
  // A hook that would leave a mark, in the repo's own hooks folder and in one the repo names.
  await mkdir(join(dir, ".husky"));
  const mark = join(dir, "hook-ran");
  const hook = `#!/bin/sh\necho "$0 $PWD" >> "${mark.replaceAll("\\", "/")}"\n`;
  for (const name of ["pre-commit", "post-merge", "post-commit", "commit-msg", "pre-merge-commit"]) {
    await writeFile(join(dir, ".git", "hooks", name), hook, { mode: 0o755 });
    await writeFile(join(dir, ".husky", name), hook, { mode: 0o755 });
  }
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "--no-verify", "-m", "hooks"]);
  await git(dir, ["config", "core.hooksPath", ".husky"]);
  await rm(mark, { force: true }); // the commit just made ran one itself
  const before = await git(dir, ["rev-parse", "HEAD"]);

  const fleet = new Fleet({ defaults: { testTrust: { check: () => "approved" } } });
  fleets.push(fleet);
  const parentSnap = await fleet.launchTask({ agent: "claude", cwd: dir, worktree: true, prompt: "the parent task" });
  const parent = fleet.get(parentSnap.id);
  await until(() => parent.status === "done" && parent.verified?.verdict === "green");
  // What the parent's agent left, never committed.
  await writeFile(join(parent.worktree.path, "parent.txt"), "from the parent\n");
  const helperSnap = await fleet.launchTask({ agent: "claude", cwd: dir, worktree: true, base: await git(parent.worktree.path, ["rev-parse", "HEAD"]), prompt: "the helper task", helperOf: { id: parent.id, name: parent.name } });
  const helper = fleet.get(helperSnap.id);
  await until(() => helper.status === "done");
  await writeFile(join(helper.worktree.path, "helper.txt"), "from the helper\n");
  // The helper's work breaks the tests the parent was green on (a nested node --test would report to this runner, so the script fails itself).
  await writeFile(join(helper.worktree.path, "package.json"), JSON.stringify({ name: "m", private: true, type: "module", scripts: { test: "node -e \"process.exit(1)\"" } }));

  // While it lands, the parent holds still: nothing is sent to it, and no other work comes in.
  assert.equal(parent.verified?.verdict, "green");
  parent.holdForTakeIn();
  assert.equal(parent.status, "checking");
  assert.equal(parent.verified, null, "no verdict shows for files that are changing");
  assert.throws(() => parent.prompt("go on"), /session is checking/);
  assert.throws(() => parent.holdForTakeIn(), /wait for/);
  const sha = await helper.merge({ into: parent.worktree });
  assert.equal(await git(parent.worktree.path, ["rev-parse", "--short", "HEAD"]), sha);
  assert.match(await git(parent.worktree.path, ["log", "-1", "--format=%s"]), /^Claude Code: the helper task/);
  assert.ok(existsSync(join(parent.worktree.path, "helper.txt")));
  assert.equal(await git(parent.worktree.path, ["status", "--porcelain", "--untracked-files=no"]), "", "the parent's own work was committed first");
  assert.match(await git(parent.worktree.path, ["log", "-2", "--format=%s"]), /Work so far, before taking in/);
  assert.equal(helper.worktree, null, "the helper's worktree is gone, as after any merge");
  // Nothing reached the person's branch, and no hook of the repo ran.
  assert.equal(await git(dir, ["rev-parse", "HEAD"]), before);
  assert.ok(!existsSync(join(dir, "helper.txt")));
  assert.ok(!existsSync(mark), `a hook ran: ${existsSync(mark) ? readFileSync(mark, "utf8") : ""}`);

  // Its green verdict was for other files: it is dropped, and the tests run again on what is there now.
  await parent.tookIn();
  assert.ok(parent.changes.files >= 2);
  assert.equal(parent.status, "done");
  assert.equal(parent.verified?.verdict, "red", "the parent's tests ran again, on the helper's work");
  parent.holdForTakeIn();
  assert.equal(parent.verified, null);
  await parent.tookIn({ landed: false });
  assert.equal(parent.status, "done", "work that did not land changes nothing");
  assert.equal(parent.verified?.verdict, "red", "and its verdict is back");
});

test("merging into another task's worktree backs out on a conflict, and refuses a folder of another repo", async () => {
  const dir = await repo();
  const fleet = new Fleet({ defaults: { testTrust: { check: () => "approved" } } });
  fleets.push(fleet);
  const a = fleet.get((await fleet.launchTask({ agent: "claude", cwd: dir, worktree: true, prompt: "parent" })).id);
  const b = fleet.get((await fleet.launchTask({ agent: "claude", cwd: dir, worktree: true, prompt: "helper" })).id);
  await until(() => a.status === "done" && b.status === "done");
  await writeFile(join(a.worktree.path, "same.txt"), "one\n");
  await writeFile(join(b.worktree.path, "same.txt"), "two\n");
  await assert.rejects(b.merge({ into: a.worktree }), /conflicts with that task's branch.*nothing was changed/s);
  assert.equal(await git(a.worktree.path, ["status", "--porcelain"]), "");
  assert.ok(b.worktree, "the helper keeps its worktree");

  const other = await repo();
  await assert.rejects(b.merge({ into: { repo: other, path: other, branch: "main" } }), /not in the same repo/);
  await assert.rejects(b.merge({ into: b.worktree }), /not in the same repo/);
});

/**
 * Worktrees against a real temporary git repo: create, count changes,
 * merge as one commit, refuse a dirty checkout, back out of a conflict.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileDiffText, gitCapped, taskDiff, parseDiff } from "../src/diff.mjs";
import { GIT_INSTALL_URL, GIT_MISSING, NO_COMMITS, applyPatch, checkBranchName, NO_PROMPT, commitIn, commitTaskWork, createWorktree, git, gitVersion, hasCommits, lfsPushCommand, mergeWorktree, noHooks, pushBranch, redactGit, remoteUrl, removeWorktree, usesLfs, repoRoot, sweepWorktrees, worktreeChanges, worktreePatch } from "../src/worktree.mjs";

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "sochen-repo-"));
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "Test"]);
  await git(dir, ["config", "user.email", "test@example.invalid"]);
  await git(dir, ["config", "core.autocrlf", "false"]);
  await writeFile(join(dir, "a.txt"), "one\n");
  await mkdir(join(dir, "node_modules"));
  await writeFile(join(dir, ".gitignore"), "node_modules/\n");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "-m", "init"]);
  const root = await mkdtemp(join(tmpdir(), "sochen-wt-"));
  return { dir, root };
}

test("a task's branch is pushed with the person's git, its work committed first, and never forced", async () => {
  const { dir, root } = await repo();
  const remote = await mkdtemp(join(tmpdir(), "sochen-remote-"));
  await git(remote, ["init", "-q", "--bare", "-b", "main"]);
  await git(dir, ["remote", "add", "origin", remote]);
  assert.equal(await remoteUrl(dir), remote);
  assert.equal(await remoteUrl(dir, "upstream"), null);
  const wt = await createWorktree({ cwd: dir, id: "p1", root });
  await writeFile(join(wt.path, "b.txt"), "two\n");
  const head = await commitTaskWork(wt, "work in progress");
  assert.match(head, /^[0-9a-f]{40}$/);
  assert.equal(await git(wt.path, ["status", "--porcelain", "--untracked-files=no"]), "");
  assert.ok(!(await git(wt.path, ["show", "--name-only", "--format=", "HEAD"])).includes("node_modules"), "the linked dependencies are not committed");
  const pushed = await pushBranch(wt);
  assert.deepEqual(pushed, { sha: head, remote: "origin", branch: "sochen/p1" });
  assert.equal(await git(remote, ["rev-parse", "refs/heads/sochen/p1"]), head);

  // Someone else moves the remote branch: the next push is refused, and the remote keeps their commit.
  const other = await mkdtemp(join(tmpdir(), "sochen-other-"));
  await git(other, ["clone", "-q", "-b", "sochen/p1", remote, "."]);
  await git(other, ["-c", "user.name=O", "-c", "user.email=o@example.invalid", "commit", "-q", "--allow-empty", "-m", "theirs"]);
  await git(other, ["push", "-q", "origin", "sochen/p1"]);
  const theirs = await git(other, ["rev-parse", "HEAD"]);
  await writeFile(join(wt.path, "b.txt"), "three\n");
  await commitTaskWork(wt, "more");
  await assert.rejects(pushBranch(wt), /never force-pushes, so nothing was pushed/);
  assert.equal(await git(remote, ["rev-parse", "refs/heads/sochen/p1"]), theirs);
  await assert.rejects(pushBranch(wt, { remote: "--force" }), /not a remote name/);
  await removeWorktree(wt);
});

test("pushing and its commit run no hook, not even one the agent wrote into the repo's own hooks folder", async () => {
  const { dir, root } = await repo();
  const remote = await mkdtemp(join(tmpdir(), "sochen-remote-"));
  await git(remote, ["init", "-q", "--bare", "-b", "main"]);
  await git(dir, ["remote", "add", "origin", remote]);
  // The repo keeps its hooks in the tree (husky does this), and has its own in .git/hooks too.
  await git(dir, ["config", "core.hooksPath", ".husky"]);
  const marks = await mkdtemp(join(tmpdir(), "sochen-marks-"));
  const hook = (name) => `#!/bin/sh\necho ran > "${join(marks, name).replace(/\\/g, "/")}"\nexit 0\n`;
  const wt = await createWorktree({ cwd: dir, id: "h1", root });
  // The agent rewrites the hooks in its worktree.
  await mkdir(join(wt.path, ".husky"), { recursive: true });
  for (const name of ["pre-push", "pre-commit", "post-commit", "commit-msg", "reference-transaction"]) {
    await writeFile(join(wt.path, ".husky", name), hook(name), { mode: 0o755 });
  }
  await mkdir(join(dir, ".git", "hooks"), { recursive: true });
  await writeFile(join(dir, ".git", "hooks", "pre-push"), hook("git-hooks-pre-push"), { mode: 0o755 });
  await commitTaskWork(wt, "wip");
  await pushBranch(wt);
  assert.deepEqual(await readdir(marks), [], "no hook ran");
  assert.equal(await git(remote, ["rev-parse", "refs/heads/sochen/h1"]), await git(wt.path, ["rev-parse", "HEAD"]));
  const [, hooksPath] = noHooks()[1].split("=");
  assert.deepEqual(await readdir(hooksPath), [], "the hooks folder used is an empty one of our own");
  await removeWorktree(wt);
});

test("a repo with Git LFS: its objects go first, by the person's own git-lfs; without git-lfs nothing is pushed", async () => {
  const { dir, root } = await repo();
  const remote = await mkdtemp(join(tmpdir(), "sochen-remote-"));
  await git(remote, ["init", "-q", "--bare", "-b", "main"]);
  await git(dir, ["remote", "add", "origin", remote]);
  const wt = await createWorktree({ cwd: dir, id: "l1", root });
  assert.equal(await usesLfs(wt), false);
  await writeFile(join(wt.path, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
  await commitTaskWork(wt, "lfs");
  assert.equal(await usesLfs(wt), true);
  assert.deepEqual(lfsPushCommand("origin", "refs/heads/sochen/l1"), { command: "git-lfs", args: ["push", "origin", "refs/heads/sochen/l1"] });

  const calls = [];
  await pushBranch(wt, { run: async (command, args, o) => calls.push({ command, args, cwd: o.cwd, prompt: o.env.GIT_TERMINAL_PROMPT }) });
  assert.deepEqual(calls, [{ command: "git-lfs", args: ["push", "origin", "refs/heads/sochen/l1"], cwd: wt.path, prompt: "0" }]);
  assert.ok(await git(remote, ["rev-parse", "refs/heads/sochen/l1"]), "then the branch");

  await writeFile(join(wt.path, "c.txt"), "more\n");
  await commitTaskWork(wt, "more");
  const before = await git(remote, ["rev-parse", "refs/heads/sochen/l1"]);
  const missing = async () => {
    throw Object.assign(new Error("git-lfs is not installed"), { missing: true });
  };
  await assert.rejects(pushBranch(wt, { run: missing }), /uses Git LFS and git-lfs is not installed.*Nothing was pushed/);
  const refused = async () => {
    throw new Error("batch response: Authentication required: https://ada:s3cretTOKENvalue@lfs.example.com/x");
  };
  const err = await pushBranch(wt, { run: refused }).catch((e) => e);
  assert.match(err.message, /git needs your credentials for origin: push once from a terminal/);
  assert.doesNotMatch(err.message, /s3cretTOKENvalue/);
  assert.equal(await git(remote, ["rev-parse", "refs/heads/sochen/l1"]), before, "nothing pushed after LFS failed");
  await removeWorktree(wt);
});

test("git's words lose any credential, and no prompt can appear", () => {
  assert.equal(redactGit("fatal: unable to access 'https://ada:tok3n@github.com/acme/web.git/': 403"), "fatal: unable to access 'https://[redacted]@github.com/acme/web.git/': 403");
  const shaped = ["gh", "p_", "a".repeat(30)].join("");
  assert.equal(redactGit(`token ${shaped}`), "token [redacted]");
  assert.equal(NO_PROMPT.GIT_TERMINAL_PROMPT, "0");
  assert.equal(NO_PROMPT.GIT_ASKPASS, "false");
  assert.equal(NO_PROMPT.SSH_ASKPASS, "false");
});

test("a push without stored credentials fails with a sentence, and the address's secret is not in it", async () => {
  const { dir, root } = await repo();
  // Nothing listens on port 9: git cannot connect, and must not wait for anyone.
  await git(dir, ["remote", "add", "origin", "https://ada:s3cretTOKENvalue@127.0.0.1:9/acme/web.git"]);
  const wt = await createWorktree({ cwd: dir, id: "c1", root });
  const err = await pushBranch(wt, { timeout: 30_000 }).catch((e) => e);
  assert.ok(err instanceof Error);
  assert.doesNotMatch(err.message, /s3cretTOKENvalue/);
  await removeWorktree(wt);
});

test("a task's worktree is a separate checkout with dependencies linked in", async () => {
  const { dir, root } = await repo();
  const wt = await createWorktree({ cwd: dir, id: "t1", root });
  assert.equal(wt.branch, "sochen/t1");
  assert.ok(existsSync(join(wt.path, "a.txt")));
  assert.ok(existsSync(join(wt.path, "node_modules")));
  await writeFile(join(dir, "node_modules", "keep.txt"), "the main checkout's own\n");
  await removeWorktree(wt);
  assert.equal(existsSync(wt.path), false);
  assert.ok(existsSync(join(dir, "node_modules", "keep.txt")), "removing a worktree never touches the linked folder");
});

test("changes are counted, new files included, and merged as one commit", async () => {
  const { dir, root } = await repo();
  const wt = await createWorktree({ cwd: dir, id: "t2", root });
  await writeFile(join(wt.path, "a.txt"), "one\ntwo\n");
  await writeFile(join(wt.path, "b.txt"), "new\n");
  assert.deepEqual(await worktreeChanges(wt), { files: 2, added: 2, removed: 0, paths: ["a.txt", "b.txt"] });
  await mergeWorktree(wt, { message: "task: add two" });
  assert.equal(await readFile(join(dir, "b.txt"), "utf8"), "new\n");
  assert.equal(await git(dir, ["log", "-1", "--format=%s"]), "task: add two");
  assert.equal(await git(dir, ["ls-files", "node_modules"]), "", "the dependency link is never merged");
  await removeWorktree(wt);
});

test("removing a worktree that a just-closed process still sits in leaves no folder behind", async () => {
  const { dir, root } = await repo();
  const wt = await createWorktree({ cwd: dir, id: "t5", root });
  const held = spawn(process.execPath, ["-e", "setTimeout(() => {}, 700)"], { cwd: wt.path, stdio: "ignore" });
  await removeWorktree(wt);
  await new Promise((r) => (held.exitCode === null ? held.on("exit", r) : r()));
  assert.equal(existsSync(wt.path), false);
  assert.equal(await git(dir, ["branch", "--list", "sochen/t5"]), "");
});

test("a dependency link stays out of the merge even when the agent staged everything", async () => {
  const { dir, root } = await repo();
  const wt = await createWorktree({ cwd: dir, id: "t4", root });
  await writeFile(join(wt.path, "c.txt"), "agent\n");
  await git(wt.path, ["add", "-A"]);
  assert.deepEqual(await worktreeChanges(wt), { files: 1, added: 1, removed: 0, paths: ["c.txt"] });
  await mergeWorktree(wt, { message: "task: add c" });
  assert.equal(await git(dir, ["ls-files", "node_modules"]), "");
  assert.equal(await readFile(join(dir, "c.txt"), "utf8"), "agent\n");
  await removeWorktree(wt);
});

test("a dirty main checkout is refused, and a conflict leaves it untouched", async () => {
  const { dir, root } = await repo();
  const wt = await createWorktree({ cwd: dir, id: "t3", root });
  await writeFile(join(wt.path, "a.txt"), "theirs\n");
  await writeFile(join(dir, "a.txt"), "mine, uncommitted\n");
  await assert.rejects(() => mergeWorktree(wt, { message: "m" }), /uncommitted changes/);
  await git(dir, ["commit", "-q", "-am", "mine"]);
  await assert.rejects(() => mergeWorktree(wt, { message: "m" }), /conflicts/);
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "mine, uncommitted\n");
  assert.equal(await git(dir, ["status", "--porcelain", "--untracked-files=no"]), "");
  await removeWorktree(wt);
});

test("the sweep takes empty leftover folders and nothing else", async () => {
  const root = await mkdtemp(join(tmpdir(), "sochen-sweep-"));
  await mkdir(join(root, "left-empty"));
  await mkdir(join(root, "live-task"));
  await writeFile(join(root, "live-task", "work.txt"), "keep me\n");
  await writeFile(join(root, "a-file"), "not a folder\n");
  const removed = await sweepWorktrees(root);
  assert.deepEqual(removed, [join(root, "left-empty")]);
  assert.equal(existsSync(join(root, "live-task", "work.txt")), true);
  assert.equal(existsSync(join(root, "a-file")), true);
  assert.deepEqual(await sweepWorktrees(join(root, "missing")), []);
});

test("git takes extra variables for one call, such as a temporary index", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-git-env-"));
  await git(dir, ["init", "-q"]);
  const index = join(dir, "other-index");
  assert.equal(await git(dir, ["rev-parse", "--git-path", "index"], { env: { GIT_INDEX_FILE: index } }), index);
  assert.notEqual(await git(dir, ["rev-parse", "--git-path", "index"]), index);
});

test("a task's branch can carry the name the person gave it, if git accepts it", async () => {
  const { dir, root } = await repo();
  const wt = await createWorktree({ cwd: dir, id: "t9", root, branch: "feat/date-range" });
  assert.equal(wt.branch, "feat/date-range");
  await assert.rejects(checkBranchName(dir, "feat/date-range"), /already exists/);
  await assert.rejects(checkBranchName(dir, "two words"), /not a branch name git accepts/);
  await assert.rejects(checkBranchName(dir, " "), /needs a name/);
  await removeWorktree(wt);
});

test("a task's diff shows edits, new files and deletions with their line numbers", async () => {
  const { dir, root } = await repo();
  const wt = await createWorktree({ cwd: dir, id: "d1", root });
  await writeFile(join(wt.path, "a.txt"), "one\ntwo\n");
  await writeFile(join(wt.path, "b.txt"), "new\n");
  const diff = await taskDiff({ cwd: wt.path, worktree: wt });
  const byPath = Object.fromEntries(diff.files.map((f) => [f.path, f]));
  assert.deepEqual(Object.keys(byPath).sort(), ["a.txt", "b.txt"], "the linked node_modules is never part of the work");
  assert.equal(byPath["b.txt"].status, "added");
  assert.deepEqual(byPath["a.txt"].hunks[0].lines.map((l) => [l.kind, l.text, l.old, l.new]), [
    ["ctx", "one", 1, 1],
    ["add", "two", null, 2],
  ]);
  assert.equal(byPath["a.txt"].added, 1);
  await removeWorktree(wt);

  // In the person's own checkout: compared with HEAD, untracked files listed too.
  await writeFile(join(dir, "c.txt"), "made here\n");
  await writeFile(join(dir, "a.txt"), "uno\n");
  const own = await taskDiff({ cwd: dir });
  assert.deepEqual(own.files.map((f) => [f.path, f.status, f.added, f.removed]), [
    ["a.txt", "modified", 1, 1],
    ["c.txt", "added", 1, 0],
  ]);
  assert.equal(await taskDiff({ cwd: root }), null, "not a repo: no diff");
});

test("parseDiff reads renames, deletions and binary files", () => {
  const files = parseDiff([
    "diff --git a/old.txt b/new.txt",
    "similarity index 90%",
    "rename from old.txt",
    "rename to new.txt",
    "diff --git a/gone.txt b/gone.txt",
    "deleted file mode 100644",
    "--- a/gone.txt",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-x",
    "-y",
    "\\ No newline at end of file",
    "diff --git a/img.png b/img.png",
    "new file mode 100644",
    "Binary files /dev/null and b/img.png differ",
  ].join("\n"));
  assert.deepEqual(files.map((f) => [f.path, f.oldPath, f.status, f.binary, f.removed]), [
    ["new.txt", "old.txt", "renamed", false, 0],
    ["gone.txt", null, "deleted", false, 2],
    ["img.png", null, "added", true, 0],
  ]);
});

test("a task's patch has every change, new files included, and applies to a fresh checkout", async () => {
  const { dir, root } = await repo();
  const wt = await createWorktree({ cwd: dir, id: "t6", root });
  await writeFile(join(wt.path, "a.txt"), "one\nchanged\n");
  await writeFile(join(wt.path, "d.txt"), "made by the agent\n");
  const patch = await worktreePatch(wt);
  assert.match(patch, /\+changed/);
  assert.match(patch, /\+made by the agent/);
  assert.ok(patch.endsWith("\n"));
  const other = await repo();
  await writeFile(join(other.dir, "x.patch"), patch);
  await git(other.dir, ["apply", "--check", "x.patch"]);
  await removeWorktree(wt);
});

test("a handed-off task starts at the sender's base commit, with their patch applied and left uncommitted", async () => {
  const { dir, root } = await repo();
  const base = await git(dir, ["rev-parse", "HEAD"]);
  const sent = await createWorktree({ cwd: dir, id: "h1", root });
  await writeFile(join(sent.path, "a.txt"), "one\nfrom the sender\n");
  await writeFile(join(sent.path, "new.txt"), "a new file\n");
  const patch = await worktreePatch(sent);
  // The receiving repo has moved on since: the new task still starts where the sender's did.
  await writeFile(join(dir, "later.txt"), "a later commit\n");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "-m", "later"]);
  const wt = await createWorktree({ cwd: dir, id: "h2", root, base: base.slice(0, 10) });
  assert.equal(wt.base, base);
  assert.equal(existsSync(join(wt.path, "later.txt")), false);
  await applyPatch(wt, patch);
  assert.equal(await readFile(join(wt.path, "a.txt"), "utf8"), "one\nfrom the sender\n");
  assert.equal(await readFile(join(wt.path, "new.txt"), "utf8"), "a new file\n");
  assert.equal(await git(wt.path, ["rev-parse", "HEAD"]), base, "applied, not committed");
  assert.deepEqual((await worktreeChanges(wt)).paths.sort(), ["a.txt", "new.txt"]);
  await removeWorktree(wt);
  await removeWorktree(sent);
});

test("a base commit the repo does not have, or one that is not a hash, is refused before any worktree is made", async () => {
  const { dir, root } = await repo();
  assert.equal(await commitIn(dir, "0123456789abcdef0123456789abcdef01234567"), null);
  assert.equal(await commitIn(dir, "HEAD"), null, "only a hash is looked up");
  assert.equal(await commitIn(dir, "--all"), null);
  await assert.rejects(createWorktree({ cwd: dir, id: "h3", root, base: "0123456789abcdef0123456789abcdef01234567" }), /is not in/);
  assert.equal(existsSync(join(root, "h3")), false);
});

test("a patch that does not apply changes nothing", async () => {
  const { dir, root } = await repo();
  const wt = await createWorktree({ cwd: dir, id: "h4", root });
  const bad = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-not what is there\n+x\ndiff --git a/n.txt b/n.txt\nnew file mode 100644\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+n\n";
  await assert.rejects(applyPatch(wt, bad));
  assert.equal(existsSync(join(wt.path, "n.txt")), false);
  assert.equal(await readFile(join(wt.path, "a.txt"), "utf8"), "one\n");
  await removeWorktree(wt);
});

test("fileDiffText prints a parsed file back as unified diff text", () => {
  const text = [
    "diff --git a/src/a.mjs b/src/a.mjs",
    "index 1111111..2222222 100644",
    "--- a/src/a.mjs",
    "+++ b/src/a.mjs",
    "@@ -1,3 +1,3 @@",
    " keep",
    "-old line",
    "+new line",
    " \tindented",
    "",
  ].join("\n");
  const [file] = parseDiff(text);
  assert.equal(fileDiffText(file), ["--- a/src/a.mjs", "+++ b/src/a.mjs", "@@ -1,3 +1,3 @@", " keep", "-old line", "+new line", " \tindented", ""].join("\n"));
  const [added] = parseDiff("diff --git a/n.txt b/n.txt\nnew file mode 100644\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+hi\n");
  assert.match(fileDiffText(added), /^--- \/dev\/null\n\+\+\+ b\/n.txt\n/);
});

test("a diff bigger than the cap is cut at a line, not buffered whole or refused", async () => {
  const { dir } = await repo();
  await writeFile(join(dir, "big.txt"), Array.from({ length: 50_000 }, (_, i) => `line ${i} of a long new file`).join("\n") + "\n");
  await git(dir, ["add", "-N", "big.txt"]);
  const all = await gitCapped(dir, ["diff", "--no-color"], { max: 64 * 1024 * 1024 });
  assert.equal(all.truncated, false);
  assert.equal(all.text, await git(dir, ["diff", "--no-color"]));
  const cut = await gitCapped(dir, ["diff", "--no-color"], { max: 100_000 });
  assert.equal(cut.truncated, true);
  assert.ok(cut.text.length <= 100_000 && cut.text.endsWith("\n"));
  assert.ok(all.text.startsWith(cut.text));
  await assert.rejects(gitCapped(dir, ["diff", "no-such-revision"]), /no-such-revision|unknown revision|ambiguous/);
});

test("worktree changes on one repo wait for each other; eight tasks starting together all get theirs", async () => {
  const { onWorktrees } = await import("../src/worktree.mjs");
  const order = [];
  let release;
  const first = onWorktrees("/some/repo", () => new Promise((r) => (release = r)).then(() => order.push("first")));
  const second = onWorktrees("/some/repo/", () => order.push("second"));
  const failing = onWorktrees("/some/repo", () => Promise.reject(new Error("git said no")));
  const after = onWorktrees("/some/repo", () => order.push("after a failure"));
  const other = onWorktrees("/another/repo", () => order.push("another repo"));
  await other;
  assert.deepEqual(order, ["another repo"]);
  release();
  await Promise.all([first, second, after]);
  await assert.rejects(failing, /git said no/);
  assert.deepEqual(order, ["another repo", "first", "second", "after a failure"]);

  const { dir, root } = await repo();
  const made = await Promise.all(Array.from({ length: 8 }, (_, i) => createWorktree({ cwd: dir, id: `together-${i}`, root })));
  assert.equal(new Set(made.map((w) => w.path)).size, 8);
  const listed = await git(dir, ["worktree", "list", "--porcelain"]);
  // git prints the full path with forward slashes, where Windows may hand out a short (8.3) one.
  const plain = (p) => realpathSync.native(p).replaceAll("\\", "/").toLowerCase();
  const listedPaths = listed.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => plain(l.slice(9).trim()));
  for (const w of made) assert.ok(listedPaths.includes(plain(w.path)), `${w.path} in ${listed}`);
  await Promise.all(made.map((w) => removeWorktree(w)));
  assert.doesNotMatch(await git(dir, ["worktree", "list", "--porcelain"]), /together-/);
});

test("a repo with no commits says to make a first commit, instead of git's usage text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-unborn-"));
  await git(dir, ["init", "-q", "-b", "main"]);
  assert.equal(await hasCommits(dir), false);
  assert.equal(await repoRoot(dir) !== null, true, "still a repo");
  const root = await mkdtemp(join(tmpdir(), "sochen-wt-"));
  await assert.rejects(createWorktree({ cwd: dir, id: "unborn", root }), { message: NO_COMMITS });
  assert.equal(existsSync(join(root, "unborn")), false);
  const { dir: made } = await repo();
  assert.equal(await hasCommits(made), true);
});

test("git's version is read once at start; a missing git is reported as such, never as 'not a git repository'", async () => {
  assert.deepEqual(await gitVersion({ run: (_f, _a, _o, cb) => cb(null, "git version 2.47.1\n") }), { installed: true, version: "2.47.1" });
  const enoent = Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
  assert.deepEqual(await gitVersion({ run: (_f, _a, _o, cb) => cb(enoent, "") }), { installed: false, version: null });
  assert.match(GIT_MISSING, /Git is not installed/);
  assert.ok(GIT_MISSING.includes(GIT_INSTALL_URL));

  // A process whose PATH has no git at all.
  const empty = await mkdtemp(join(tmpdir(), "sochen-nogit-"));
  const probe = [
    `const w = await import(${JSON.stringify(new URL("../src/worktree.mjs", import.meta.url).href)});`,
    `const out = { version: await w.gitVersion() };`,
    `for (const [k, f] of [["root", () => w.repoRoot(".")], ["commits", () => w.hasCommits(".")], ["wt", () => w.createWorktree({ cwd: ".", id: "x", root: ${JSON.stringify(empty)} })]]) {`,
    `  try { out[k] = await f(); } catch (e) { out[k] = { code: e.code, message: e.message }; }`,
    `}`,
    `process.stdout.write(JSON.stringify(out));`,
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", probe], { cwd: empty, env: { ...process.env, PATH: empty, Path: empty } });
  let stdout = "";
  child.stdout.on("data", (d) => (stdout += d));
  await new Promise((resolve) => child.on("close", resolve));
  const out = JSON.parse(stdout);
  assert.deepEqual(out.version, { installed: false, version: null });
  for (const k of ["root", "commits", "wt"]) assert.deepEqual(out[k], { code: "GIT_MISSING", message: GIT_MISSING }, k);
});

/**
 * A git worktree per task, so several agents can work on one repo at once.
 *
 * Each task gets its own checkout on its own branch (`sochen/<id>`),
 * made from the repo's current HEAD, under a short root so Windows paths
 * stay well inside MAX_PATH. When the task is done the person merges it
 * (one squashed commit on the branch they had checked out) or discards
 * it; either way the worktree and its branch are removed.
 *
 * A fresh worktree has no installed dependencies, so the big ignored
 * folders that make a repo runnable (node_modules, .venv) are linked in
 * from the main checkout: a junction on Windows, a symlink elsewhere,
 * neither needing admin rights. Files listed in a `.worktreeinclude` at
 * the repo root (one path per line, e.g. `.env.local`) are copied.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** The ignored dependency folders a worktree links from the main checkout. */
export const LINKED = ["node_modules", ".venv", "venv"];

/** Where to get Git, for the message when it is not installed. */
export const GIT_INSTALL_URL = "https://git-scm.com/downloads";
export const GIT_MISSING = `Git is not installed, or not on this app's PATH. Install it from ${GIT_INSTALL_URL}, then try again.`;
export const NO_COMMITS = "This repo has no commits yet. Make a first commit, then start the task.";

/** The error every git call rejects with when there is no git program to run. */
export function gitMissingError() {
  const err = new Error(GIT_MISSING);
  err.code = "GIT_MISSING";
  return err;
}

/** Whether git can be run here: `{ installed, version }`, from `git --version`. Never throws. */
export function gitVersion({ run = execFile, timeout = 10_000 } = {}) {
  return new Promise((resolvePromise) => {
    run("git", ["--version"], { windowsHide: true, timeout }, (err, stdout) => {
      if (err) return resolvePromise({ installed: false, version: null });
      resolvePromise({ installed: true, version: String(stdout).trim().replace(/^git version\s*/, "") || null });
    });
  });
}

/**
 * Run git and resolve to trimmed stdout; reject with git's own message.
 * `env` adds variables for this one call (a temporary index, say).
 */
export function git(cwd, args, { timeout = 60_000, env = null } = {}) {
  const options = { windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}) };
  return new Promise((resolvePromise, reject) => {
    execFile("git", ["-C", cwd, ...args], options, (err, stdout, stderr) => {
      if (err?.code === "ENOENT" && err.syscall?.startsWith("spawn")) return reject(gitMissingError());
      if (err) {
        const message = String(stderr || err.message).trim().split(/\r?\n/).slice(-3).join(" ");
        return reject(new Error(message || `git ${args[0]} failed`));
      }
      resolvePromise(String(stdout).trim());
    });
  });
}

const worktreeQueues = new Map(); // repo → the end of its queue of worktree changes

/**
 * Run `fn` once every git worktree add, remove or prune already started on
 * `repo` in this process is over. Two at once race: one reads the other's
 * half-written entry under .git/worktrees and fails ("failed to read
 * .../commondir"), which a busy machine makes likely when a fan-out makes
 * its children's worktrees, or two tasks start in one repo together.
 */
export function onWorktrees(repo, fn) {
  const key = resolve(repo);
  const run = (worktreeQueues.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.then(() => {}, () => {});
  worktreeQueues.set(key, tail);
  tail.then(() => {
    if (worktreeQueues.get(key) === tail) worktreeQueues.delete(key);
  });
  return run;
}

/** Where worktrees live: short, outside the repo, per user. */
export function worktreeRoot(env = process.env, platform = process.platform) {
  if (env.SOCHEN_WORKTREES) return env.SOCHEN_WORKTREES;
  if (platform === "win32") return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "sochen", "wt");
  return join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "sochen", "wt");
}

/**
 * The repo's top folder, or null when the folder is not in a git repo.
 * Rejects (GIT_MISSING) when git itself is not installed, so that is never
 * reported as "not a git repository".
 */
export async function repoRoot(cwd) {
  try {
    return resolve(await git(cwd, ["rev-parse", "--show-toplevel"]));
  } catch (err) {
    if (err.code === "GIT_MISSING") throw err;
    return null;
  }
}

/** Whether the repo has a commit to branch from (a fresh `git init` has none). */
export async function hasCommits(repo) {
  try {
    await git(repo, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    return true;
  } catch (err) {
    if (err.code === "GIT_MISSING") throw err;
    return false;
  }
}

/** The full hash of `commit` when the repo has it, else null. Only a hex hash is looked up. */
export async function commitIn(repo, commit) {
  const sha = String(commit ?? "").trim();
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) return null;
  return git(repo, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]).catch((err) => {
    if (err.code === "GIT_MISSING") throw err;
    return null;
  }).then((full) => full || null);
}

/**
 * A branch name the person typed, checked by git itself; throws with a
 * sentence when git would refuse it or the branch already exists.
 */
export async function checkBranchName(repo, name) {
  const branch = String(name ?? "").trim();
  if (!branch) throw new Error("a branch needs a name");
  try {
    await git(repo, ["check-ref-format", "--branch", branch]);
  } catch {
    throw new Error(`"${branch}" is not a branch name git accepts`);
  }
  const taken = await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
  if (taken) throw new Error(`a branch called "${branch}" already exists`);
  return branch;
}

/**
 * Create the task's worktree. Returns `{ repo, path, branch, base }`.
 * `branch` names the task's branch; `sochen/<id>` when not given.
 * `base` is the commit it starts from (a teammate's handoff names one);
 * the repo's HEAD when not given.
 */
export async function createWorktree({ cwd, id, root = worktreeRoot(), branch: wanted = null, base: from = null }) {
  const repo = await repoRoot(cwd);
  if (!repo) throw new Error("this folder is not a git repo, so it cannot have a worktree");
  if (!(await hasCommits(repo))) throw new Error(NO_COMMITS);
  const base = from ? await commitIn(repo, from) : await git(repo, ["rev-parse", "HEAD"]);
  if (!base) throw new Error(`commit ${String(from).slice(0, 12)} is not in ${repo}`);
  const branch = wanted ? await checkBranchName(repo, wanted) : `sochen/${id}`;
  const path = join(root, id);
  await mkdir(root, { recursive: true });
  await onWorktrees(repo, () => git(repo, ["worktree", "add", "-b", branch, path, base]));
  await linkDependencies(repo, path);
  return { repo, path, branch, base };
}

/** Link the main checkout's installed dependencies into a new worktree. */
export async function linkDependencies(repo, path) {
  for (const name of LINKED) {
    const from = join(repo, name);
    const to = join(path, name);
    if (!existsSync(from) || existsSync(to)) continue;
    await symlink(from, to, process.platform === "win32" ? "junction" : "dir").catch(() => {});
  }
  let include = "";
  try {
    include = await readFile(join(repo, ".worktreeinclude"), "utf8");
  } catch {
    return;
  }
  for (const line of include.split(/\r?\n/)) {
    const rel = line.trim();
    if (!rel || rel.startsWith("#") || rel.includes("..")) continue;
    const from = join(repo, rel);
    if (!existsSync(from)) continue;
    await mkdir(dirname(join(path, rel)), { recursive: true });
    await copyFile(from, join(path, rel)).catch(() => {});
  }
}

/** The dependency folders Sochen Board linked into this worktree. */
export async function linkedHere(path) {
  const names = [];
  for (const name of LINKED) {
    try {
      if ((await lstat(join(path, name))).isSymbolicLink()) names.push(name);
    } catch {
      // not there
    }
  }
  return names;
}

/**
 * Stage the agent's work without the dependency links. A link is never
 * the task's work: it exists only because the folder was not tracked. On
 * Linux git does not match a symlink against `node_modules/` in
 * .gitignore (the slash means "a folder"), so without this a merge would
 * commit the link. So it is unstaged after every add, which also covers an
 * agent that staged it itself. (An exclude pathspec would be neater, but
 * Git for Windows refuses one that names an ignored path.)
 */
async function stageWork(wt, { intentOnly = false } = {}) {
  const linked = await linkedHere(wt.path);
  await git(wt.path, ["add", "-A", ...(intentOnly ? ["-N"] : [])]);
  if (linked.length) await git(wt.path, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...linked]);
}

let emptyHooks = null;

/**
 * Git options that run none of the repo's hooks: core.hooksPath at an empty
 * folder of our own (a hooks folder the repo names, such as .husky, is
 * content the agent may have rewritten), and no fsmonitor command. For git
 * commands Sochen Board runs in an agent's worktree on the person's behalf.
 */
export function noHooks() {
  // A folder only this process made; made again if anything appeared in it.
  if (!emptyHooks || !existsSync(emptyHooks) || readdirSync(emptyHooks).length) emptyHooks = mkdtempSync(join(tmpdir(), "sochen-no-hooks-"));
  return ["-c", `core.hooksPath=${emptyHooks}`, "-c", "core.fsmonitor=false"];
}

/** Commit whatever the agent left in the worktree, so the branch holds it all. */
async function snapshot(wt, message) {
  await stageWork(wt);
  const staged = await git(wt.path, ["diff", "--cached", "--name-only"]);
  if (!staged) return false;
  await git(wt.path, [...noHooks(), "commit", "-q", "--no-verify", "-m", message]);
  return true;
}

/**
 * Commit what the agent left in the worktree onto the task's branch (as a
 * merge would), and give the branch's head: the commit a push sends.
 */
export async function commitTaskWork(wt, message) {
  await snapshot(wt, message);
  return git(wt.path, ["rev-parse", "HEAD"]);
}

/** The address `remote` fetches from (or, with `push`, pushes to), or null when there is no such remote. */
export function remoteUrl(repo, remote = "origin", { push = false } = {}) {
  return git(repo, ["remote", "get-url", ...(push ? ["--push"] : []), remote]).then((u) => u || null, () => null);
}

/**
 * Nobody is asked for anything: no terminal prompt, no password window
 * (askpass programs that only fail), no credential manager dialog. A push
 * with no stored credentials fails with git's own words instead of waiting.
 */
export const NO_PROMPT = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "false",
  SSH_ASKPASS: "false",
  SSH_ASKPASS_REQUIRE: "never",
  GCM_INTERACTIVE: "never",
};

/**
 * Git's words with any credential taken out: an address's user and
 * password ("https://user:token@host"), and token-shaped strings.
 */
export function redactGit(text) {
  return String(text ?? "")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abposre]-[A-Za-z0-9-]{8,})/g, "[redacted]")
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]");
}

/**
 * Whether the worktree's content uses Git LFS: a tracked .gitattributes
 * with filter=lfs, or LFS settings in the repo's own config.
 */
export async function usesLfs(wt) {
  const files = (await git(wt.path, ["ls-files", "-z", "--", ".gitattributes", "*/.gitattributes"]).catch(() => "")).split("\0").filter(Boolean);
  for (const f of files) {
    const text = await readFile(join(wt.path, f), "utf8").catch(() => "");
    if (/(^|\s)filter=lfs(\s|$)/m.test(text)) return true;
  }
  const local = await git(wt.path, ["config", "--local", "--get-regexp", "^(lfs|filter\\.lfs)\\."]).catch(() => "");
  return Boolean(local.trim());
}

/** The git-lfs program and arguments that upload a branch's LFS objects: the person's own binary, never a repo script. */
export const lfsPushCommand = (remote, ref) => ({ command: "git-lfs", args: ["push", remote, ref] });

function runProgram(command, args, { cwd, timeout, env }) {
  return new Promise((resolvePromise, reject) => {
    execFile(command, args, { cwd, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      if (err?.code === "ENOENT") return reject(Object.assign(new Error(`${command} is not installed`), { missing: true }));
      if (err) return reject(new Error(String(stderr || err.message).trim().split(/\r?\n/).slice(-3).join(" ")));
      resolvePromise(String(stdout).trim());
    });
  });
}

/** How many commits on the task's branch `remote` does not have yet: the agent's, and any it was built on. */
export async function unpushedCount(wt, remote = "origin") {
  const n = await git(wt.path, ["rev-list", "--count", "HEAD", "--not", `--remotes=${remote}`]).catch(() => null);
  return n === null ? null : Number(n);
}

/**
 * Push the task's branch to `remote`, with the person's own git and their
 * own credentials (a credential helper, an SSH key). Never forced: no
 * --force and no "+" in the refspec, so a remote branch with commits the
 * task does not have is refused, never overwritten. Returns the commit
 * pushed.
 *
 * No hook runs (noHooks, --no-verify): the worktree is the agent's, and a
 * pre-push hook in it is code the agent could have written, which this
 * would run as the person. A repo that uses Git LFS gets its objects
 * uploaded first by the person's own git-lfs (`git-lfs push`), which is
 * what its pre-push hook would have done.
 */
export async function pushBranch(wt, { remote = "origin", timeout = 120_000, run = runProgram } = {}) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(remote)) throw new Error(`"${remote}" is not a remote name`);
  const sha = await git(wt.path, ["rev-parse", "HEAD"]);
  const ref = `refs/heads/${wt.branch}`;
  const signIn = (why) => new Error(`git needs your credentials for ${remote}: push once from a terminal so your credential helper or SSH key has them, then try again. (${why})`);
  if (await usesLfs(wt)) {
    const { command, args } = lfsPushCommand(remote, ref);
    try {
      await run(command, args, { cwd: wt.path, timeout, env: NO_PROMPT });
    } catch (err) {
      if (err.missing) throw new Error("this repo uses Git LFS and git-lfs is not installed here: install it, then push again. Nothing was pushed");
      const why = redactGit(err.message);
      if (/terminal prompts disabled|could not read (Username|Password)|Authentication|credential|Permission denied|403|401/i.test(why)) throw signIn(why);
      throw new Error(`Git LFS could not upload this branch's large files to ${remote}, so nothing was pushed: ${why}`);
    }
  }
  try {
    // Without git's advice, the line that says why is among the last ones git() keeps.
    const quiet = ["advice.pushUpdateRejected", "advice.pushNonFFCurrent", "advice.pushNonFFMatching", "advice.pushFetchFirst", "advice.pushNeedsForce"].flatMap((k) => ["-c", `${k}=false`]);
    await git(wt.path, [...noHooks(), ...quiet, "push", "--no-verify", remote, `${ref}:${ref}`], { timeout, env: NO_PROMPT });
  } catch (err) {
    const why = redactGit(err.message);
    if (/remote rejected/i.test(why)) throw new Error(`${remote} refused the push: ${why}`);
    if (/\[rejected\]|non-fast-forward|fetch first|stale info/i.test(why)) {
      throw new Error(`${remote} already has commits on ${wt.branch} that this task does not; Sochen Board never force-pushes, so nothing was pushed`);
    }
    if (/terminal prompts disabled|could not read (Username|Password)|Authentication failed|Permission denied|403|askpass/i.test(why)) throw signIn(why);
    throw new Error(`the push to ${remote} failed: ${why}`);
  }
  return { sha, remote, branch: wt.branch };
}

const MAX_PATHS = 200;

/**
 * What the task changed since it started: `{ files, added, removed, paths }`.
 * `paths` are the repo-relative files it touched (at most 200), for the
 * conflict radar; a rename counts as both its old and new path.
 */
export async function worktreeChanges(wt) {
  // Include files the agent created but never staged.
  await stageWork(wt, { intentOnly: true }).catch(() => {});
  const numstat = await git(wt.path, ["diff", "--numstat", wt.base]);
  let added = 0;
  let removed = 0;
  let files = 0;
  for (const line of numstat.split(/\r?\n/).filter(Boolean)) {
    const [a, r] = line.split("\t");
    files++;
    added += Number.parseInt(a, 10) || 0;
    removed += Number.parseInt(r, 10) || 0;
  }
  const names = await git(wt.path, ["diff", "--name-only", "--no-renames", wt.base]).catch(() => "");
  const paths = names.split(/\r?\n/).filter(Boolean).slice(0, MAX_PATHS);
  return { files, added, removed, paths };
}

/**
 * The task's whole change as one patch (`git diff` against where it
 * started, new files included), for a person who chooses to share it.
 */
export async function worktreePatch(wt) {
  await stageWork(wt, { intentOnly: true }).catch(() => {});
  const patch = await git(wt.path, ["diff", "--binary", wt.base]);
  // git() trims; a patch needs its last newline to apply.
  return patch ? `${patch}\n` : "";
}

/**
 * Apply a patch (worktreePatch's, from a teammate's handoff) to the
 * worktree's files, uncommitted. Nothing is changed when it does not apply
 * cleanly: git checks the whole patch first.
 */
export async function applyPatch(wt, patch) {
  if (!patch) return;
  const dir = await mkdtemp(join(tmpdir(), "sochen-patch-"));
  try {
    const file = join(dir, "handoff.patch");
    await writeFile(file, patch.endsWith("\n") ? patch : `${patch}\n`);
    await git(wt.path, ["apply", "--whitespace=nowarn", file]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Bring the task's work onto the branch checked out in the main repo, as
 * one commit. Refuses when the main checkout has uncommitted changes, and
 * backs out cleanly on a conflict, so the person's work is never mixed.
 *
 * With `into` (another task's worktree, in the same repo: a helper's work
 * going to the task that started it) the commit lands on that task's
 * branch instead. That folder is an agent's, so what it left is committed
 * first, as a merge of it would, and none of the repo's hooks run there.
 */
export async function mergeWorktree(wt, { message, into = null }) {
  await snapshot(wt, message);
  if (into) {
    if (into.repo !== wt.repo || into.path === wt.path) throw new Error("that task is not in the same repo");
    await snapshot(into, `Work so far, before taking in ${wt.branch}`);
  }
  const target = into ? into.path : wt.repo;
  const quiet = into ? noHooks() : [];
  const dirty = await git(target, ["status", "--porcelain", "--untracked-files=no"]);
  if (dirty) throw new Error(into ? "that task's folder has changes that could not be committed; nothing was merged" : "your checkout has uncommitted changes; commit or stash them, then merge");
  const ahead = await git(target, ["rev-list", "--count", `HEAD..${wt.branch}`]);
  if (ahead === "0") throw new Error("this task changed nothing to merge");
  try {
    await git(target, [...quiet, "merge", "--squash", wt.branch]);
  } catch (err) {
    await git(target, ["reset", "--merge"]).catch(() => {});
    throw new Error(`the merge conflicts with ${into ? "that task's branch" : "your branch"} (${err.message}); nothing was changed`);
  }
  await git(target, [...quiet, "commit", "-q", ...(into ? ["--no-verify"] : []), "-m", message]);
  return git(target, ["rev-parse", "--short", "HEAD"]);
}

/** Take the dependency links out before anything deletes the folder, so a
    recursive delete can never follow one into the main checkout. */
async function unlinkDependencies(path) {
  for (const name of LINKED) {
    const link = join(path, name);
    try {
      if (!(await lstat(link)).isSymbolicLink()) continue;
      if (process.platform === "win32") await rmdir(link);
      else await unlink(link);
    } catch {
      // not there, or not ours
    }
  }
}

/** Remove the worktree and its branch. */
export async function removeWorktree(wt) {
  await unlinkDependencies(wt.path);
  await onWorktrees(wt.repo, () => git(wt.repo, ["worktree", "remove", "--force", wt.path])).catch(() => {});
  // Windows keeps a folder while a process that just closed still has it as
  // its working directory, and git leaves it behind empty. rmdir only ever
  // removes an empty folder, so retrying it cannot touch anyone's files.
  for (let i = 0; i < 15 && existsSync(wt.path); i++) {
    await rmdir(wt.path).catch(() => {});
    if (existsSync(wt.path)) await new Promise((r) => setTimeout(r, 200));
  }
  await onWorktrees(wt.repo, async () => {
    await git(wt.repo, ["worktree", "prune"]).catch(() => {});
    // Deleting a branch reads every worktree's entry too, to see whether one has it out.
    await git(wt.repo, ["branch", "-D", wt.branch]).catch(() => {});
  });
  await sweepWorktrees(dirname(wt.path));
}

/**
 * Remove the empty folders left in the worktree root. A folder open in
 * an editor, or a terminal, outlives Merge and Discard on Windows; once
 * that window closes, the next sweep (after a task, or at start) takes
 * it. rmdir refuses a folder with anything in it, so this never touches
 * a live task or anyone's files.
 */
export async function sweepWorktrees(root = worktreeRoot()) {
  const removed = [];
  let entries = [];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return removed;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name);
    try {
      await rmdir(path);
      removed.push(path);
    } catch {
      // not empty, or still open somewhere: leave it
    }
  }
  return removed;
}

/**
 * Checkpoints: the exact state of a worktree, kept as a hidden git ref.
 *
 * After each agent turn the worktree is written to a tree object through
 * a temporary index (the worktree's own index and branch are never
 * touched), wrapped in a commit and published as
 * `refs/sochen/checkpoints/<run>/<step>/<n>`. Nothing lands on a branch
 * and nothing shows in `git log`; the refs live in the repo the worktree
 * belongs to, so they outlast the worktree.
 *
 * The tree hash is also what the test gate keys its results on: two
 * checkouts with the same files have the same tree, so a tree is tested
 * once.
 *
 * Ignored files are not part of a tree, and neither are the dependency
 * folders a worktree links in (worktree.mjs), so a restore never touches
 * either.
 */
import { copyFile, mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LINKED, git, linkedHere } from "@sochen/engine/worktree.mjs";

export const CHECKPOINT_PREFIX = "refs/sochen/checkpoints";

/** Checkpoint commits are Sochen Board's own; they never need the person's git identity. */
const IDENTITY = {
  GIT_AUTHOR_NAME: "Sochen Board",
  GIT_AUTHOR_EMAIL: "checkpoints@sochen.invalid",
  GIT_COMMITTER_NAME: "Sochen Board",
  GIT_COMMITTER_EMAIL: "checkpoints@sochen.invalid",
};

/** Large worktrees take a while to hash the first time. */
const SLOW = { timeout: 5 * 60_000 };

export const checkpointRef = (run, step, seq) => `${CHECKPOINT_PREFIX}/${run}/${step}/${seq}`;

/**
 * Run `fn(env)` with a temporary index that starts as a copy of the
 * worktree's own, so files that did not change are not hashed again.
 *
 * The copy keeps the original's timestamps. Git trusts the file stats it
 * cached only for files older than the index itself, and reads the rest
 * again ("racy git"); a copy stamped now would make it trust a same-size
 * edit made in the second it last looked, and save stale content.
 */
async function withScratchIndex(cwd, fn) {
  const dir = await mkdtemp(join(tmpdir(), "sochen-index-"));
  const index = join(dir, "index");
  const env = { GIT_INDEX_FILE: index };
  try {
    const own = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).catch(() => null);
    const copied = own
      ? await (async () => {
          const { atime, mtime } = await stat(own);
          await copyFile(own, index);
          await utimes(index, atime, mtime);
        })().then(() => true, () => false)
      : false;
    if (!copied) {
      const head = await git(cwd, ["rev-parse", "-q", "--verify", "HEAD"]).catch(() => null);
      await git(cwd, head ? ["read-tree", head] : ["read-tree", "--empty"], { env });
    }
    return await fn(env);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Stage the whole worktree into the scratch index, without the dependency links. */
async function stageAll(cwd, env) {
  await git(cwd, ["add", "-A"], { env, ...SLOW });
  const linked = await linkedHere(cwd);
  if (linked.length) await git(cwd, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...linked], { env });
}

/** The tree the worktree holds now: tracked and new files, ignored ones aside. */
export function treeOf(cwd) {
  return withScratchIndex(cwd, async (env) => {
    await stageAll(cwd, env);
    return git(cwd, ["write-tree"], { env });
  });
}

/**
 * Save the worktree as a checkpoint at `ref`. Returns `{ ref, commit, tree }`.
 * Saving again at the same ref replaces it, so a retry after a crash is safe.
 */
export async function saveCheckpoint(cwd, ref, { message = "checkpoint" } = {}) {
  const tree = await treeOf(cwd);
  const head = await git(cwd, ["rev-parse", "-q", "--verify", "HEAD"]).catch(() => null);
  const commit = await git(cwd, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", message], { env: IDENTITY });
  await git(cwd, ["update-ref", ref, commit]);
  return { ref, commit, tree };
}

/**
 * Put the worktree back to exactly a checkpoint's files: changed files
 * restored, files made since removed, ignored files and dependency links
 * left alone. The worktree's own index and branch stay as they were.
 */
export async function restoreCheckpoint(cwd, commit) {
  const tree = await git(cwd, ["rev-parse", "--verify", `${commit}^{tree}`]);
  await withScratchIndex(cwd, async (env) => {
    // The scratch index lists every file there is now, so a reset to the
    // checkpoint's tree knows which ones to delete.
    await stageAll(cwd, env);
    // Files the checkpoint lacks are deleted, and git takes the folders
    // that leaves empty with them.
    await git(cwd, ["read-tree", "-u", "--reset", tree], { env, ...SLOW });
  });
  return { tree };
}

/**
 * Commit whatever the worktree holds to its own branch, dependency links
 * aside. Used on a run's branch before a fan-out, so the children start
 * from the work so far. False when there was nothing to commit.
 */
export async function commitWork(cwd, message) {
  await git(cwd, ["add", "-A"], SLOW);
  const linked = await linkedHere(cwd);
  if (linked.length) await git(cwd, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...linked]);
  if (!(await git(cwd, ["diff", "--cached", "--name-only"]))) return false;
  await git(cwd, ["-c", "core.hooksPath=", "commit", "-q", "--no-verify", "-m", message], { env: IDENTITY });
  return true;
}

/**
 * Whether the worktree's work is already in the repo's checked-out branch:
 * merging it again would change nothing. Lets a merge cut short by a crash
 * finish without committing twice. False whenever git cannot tell.
 */
export async function alreadyMerged(wt) {
  try {
    const tree = await treeOf(wt.path);
    const tip = await git(wt.path, ["rev-parse", "HEAD"]);
    const work = await git(wt.path, ["commit-tree", tree, "-p", tip, "-m", "merge check"], { env: IDENTITY });
    const merged = await git(wt.repo, ["merge-tree", "--write-tree", "HEAD", work]);
    return merged.split(/\r?\n/)[0] === (await git(wt.repo, ["rev-parse", "HEAD^{tree}"]));
  } catch {
    return false;
  }
}

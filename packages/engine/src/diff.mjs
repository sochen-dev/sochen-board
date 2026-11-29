/**
 * A task's diff, for the workspace: what the agent changed, file by file.
 *
 * A task with its own worktree is compared with the commit it started
 * from, so everything it did shows, committed or not. A task working in
 * the person's checkout is compared with HEAD. Files the agent created
 * but never staged are included (as intent-to-add in a worktree; listed
 * from `git ls-files --others` in a checkout, where nothing is staged on
 * the person's behalf).
 *
 * Git prints the diff; this file only reads it into files, hunks and
 * lines with their old and new line numbers, so a comment can name
 * `path:line` exactly.
 */
import { spawn } from "node:child_process";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { git, linkedHere } from "./worktree.mjs";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_UNTRACKED = 40;
const MAX_UNTRACKED_BYTES = 256 * 1024; // read of a new file in the person's checkout

/**
 * Git's output up to `max` bytes, then git is stopped: a diff of a
 * hundred megabytes is neither buffered whole nor an error, it is cut.
 * Resolves `{ text, truncated }`; rejects with git's message on failure.
 */
export function gitCapped(cwd, args, { max = MAX_BYTES, timeout = 60_000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", ["-C", cwd, ...args], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const chunks = [];
    let size = 0;
    let truncated = false;
    let stderr = "";
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on("data", (chunk) => {
      if (truncated) return;
      chunks.push(chunk);
      size += chunk.length;
      if (size > max) {
        truncated = true;
        child.kill();
      }
    });
    child.stderr.on("data", (c) => {
      if (stderr.length < 4_000) stderr += c;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && !truncated) return reject(new Error(String(stderr).trim().split(/\r?\n/).slice(-3).join(" ") || `git ${args[0]} failed`));
      const text = Buffer.concat(chunks).subarray(0, max).toString("utf8");
      resolvePromise({ text: truncated ? text.slice(0, text.lastIndexOf("\n") + 1) : text.trimEnd(), truncated });
    });
  });
}

/**
 * Parse `git diff` output.
 * @returns {{ path: string, oldPath: string | null, status: "added" | "deleted" | "renamed" | "modified", binary: boolean,
 *   added: number, removed: number,
 *   hunks: { header: string, lines: { kind: "add" | "del" | "ctx", text: string, old: number | null, new: number | null }[] }[] }[]}
 */
export function parseDiff(text) {
  const files = [];
  let file = null;
  let hunk = null;
  let oldLine = 0;
  let newLine = 0;
  const unquote = (p) => (p.startsWith('"') ? p.slice(1, -1).replace(/\\(.)/g, "$1") : p);
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git (?:"?a\/)(.+?)"? (?:"?b\/)(.+?)"?$/.exec(line);
      file = { path: m ? unquote(m[2]) : line.slice(11), oldPath: null, status: "modified", binary: false, added: 0, removed: 0, hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    if (!hunk) {
      if (line.startsWith("new file mode")) file.status = "added";
      else if (line.startsWith("deleted file mode")) file.status = "deleted";
      else if (line.startsWith("rename from ")) {
        file.status = "renamed";
        file.oldPath = unquote(line.slice(12));
      } else if (line.startsWith("rename to ")) file.path = unquote(line.slice(10));
      else if (line.startsWith("Binary files ")) file.binary = true;
    }
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (h) {
      oldLine = Number(h[1]);
      newLine = Number(h[2]);
      hunk = { header: line, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith("+")) {
      hunk.lines.push({ kind: "add", text: line.slice(1), old: null, new: newLine++ });
      file.added++;
    } else if (line.startsWith("-")) {
      hunk.lines.push({ kind: "del", text: line.slice(1), old: oldLine++, new: null });
      file.removed++;
    } else if (line.startsWith(" ")) {
      hunk.lines.push({ kind: "ctx", text: line.slice(1), old: oldLine++, new: newLine++ });
    }
    // "\ No newline at end of file" and anything else is not a line of the file.
  }
  return files;
}

/** One parsed file back as unified diff text, for copying: what `git diff` printed for it, give or take its index line. */
export function fileDiffText(file) {
  const from = file.status === "added" ? "/dev/null" : `a/${file.oldPath ?? file.path}`;
  const to = file.status === "deleted" ? "/dev/null" : `b/${file.path}`;
  const out = [`--- ${from}`, `+++ ${to}`];
  if (file.binary) out.push("Binary files differ");
  for (const h of file.hunks) {
    out.push(h.header);
    for (const l of h.lines) out.push(`${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}${l.text}`);
  }
  return `${out.join("\n")}\n`;
}

/** A file the agent created in the person's checkout, as an all-added diff. */
async function untrackedAsDiff(cwd, path) {
  let text;
  try {
    // Only its start: a new file of a gigabyte is not read whole to show 2,000 lines.
    const file = await open(join(cwd, path), "r");
    try {
      const { buffer, bytesRead } = await file.read({ buffer: Buffer.alloc(MAX_UNTRACKED_BYTES), position: 0 });
      text = buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
  if (text.includes("\0")) return { path, oldPath: null, status: "added", binary: true, added: 0, removed: 0, hunks: [] };
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/).slice(0, 2000);
  return {
    path,
    oldPath: null,
    status: "added",
    binary: false,
    added: lines.length,
    removed: 0,
    hunks: [{ header: `@@ -0,0 +1,${lines.length} @@`, lines: lines.map((t, i) => ({ kind: "add", text: t, old: null, new: i + 1 })) }],
  };
}

/**
 * The diff of a task: `{ base, files, truncated }`. `worktree` is the
 * task's `{ path, base }` when it has one; otherwise `cwd` is compared
 * with HEAD. Null when the folder is not a git repo.
 */
export async function taskDiff({ cwd, worktree = null }) {
  const dir = worktree?.path ?? cwd;
  let base = worktree?.base ?? null;
  try {
    base ??= await git(dir, ["rev-parse", "HEAD"]);
  } catch {
    return null;
  }
  if (worktree) {
    // Created but never staged: make them visible to `git diff` without
    // staging their content. The dependency links are never the work.
    await git(dir, ["add", "-A", "-N"]).catch(() => {});
    const linked = await linkedHere(dir);
    if (linked.length) await git(dir, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...linked]).catch(() => {});
  }
  const { text, truncated } = await gitCapped(dir, ["-c", "core.quotepath=off", "diff", "--no-color", "--no-ext-diff", "-M", base]);
  const files = parseDiff(text);
  if (!worktree) {
    const others = (await git(dir, ["-c", "core.quotepath=off", "ls-files", "--others", "--exclude-standard"]).catch(() => ""))
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(0, MAX_UNTRACKED);
    for (const path of others) {
      const file = await untrackedAsDiff(dir, path);
      if (file) files.push(file);
    }
  }
  return { base, files, truncated };
}

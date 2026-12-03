/**
 * Handing a task off to a teammate: what goes, and how it starts again on
 * their computer.
 *
 * The person sees every part before anything goes, and ticks each one:
 * a summary (the task's plan and the agent's last reply, which they can
 * edit), the diff, the repo's folder name, its tag and the base commit,
 * a note, and, if they choose, the task's first prompt. Nothing else: no
 * transcript, no commands, no folder paths. It goes sealed to that one
 * teammate (team.mjs `send(body, { to })`).
 *
 * On the other side it waits in Needs you. Only when that person accepts
 * does anything start: a new task, in its own worktree at the base
 * commit, with the diff applied, and a first prompt in which the sender's
 * words are fenced as theirs. The person sees and may edit that prompt
 * before it goes, and it is sent as theirs.
 */
import { fenceUntrusted, plainName, quoteName } from "@sochen/integrations/message.mjs";

/** The most a sealed handoff may be, in bytes: the relay takes 300 KiB per message. */
export const HANDOFF_LIMIT = 290 * 1024;
/** The parts a person can tick. */
export const PARTS = ["summary", "diff", "repo", "note", "prompt"];

const MAX_SUMMARY = 20_000;
const MAX_NOTE = 4_000;
const MAX_PROMPT = 20_000;

const text = (v, max) => {
  const s = typeof v === "string" ? v.replace(/\r\n?/g, "\n").trim() : "";
  return s.length > max ? `${s.slice(0, max)}\n… (cut at ${max} characters)` : s;
};
const oneLine = (v, max) => plainName(v, max);

/** What a handoff's summary says by default: the plan and the agent's last reply. */
export function defaultSummary(s) {
  const plan = Array.isArray(s.plan) && s.plan.length
    ? `Plan:\n${s.plan.map((p) => `- [${p.status === "completed" ? "x" : p.status === "in_progress" ? "~" : " "}] ${oneLine(p.content, 300)}`).join("\n")}`
    : null;
  const reply = s.lastReply ? `Where the agent left it:\n${String(s.lastReply).trim()}` : null;
  return text([plan, reply].filter(Boolean).join("\n\n"), MAX_SUMMARY);
}

/** A patch's size, for the preview. */
export function patchStats(patch) {
  if (!patch) return { files: 0, added: 0, removed: 0, bytes: 0, paths: [] };
  const paths = [...patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].map((m) => m[2]);
  let added = 0;
  let removed = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  return { files: paths.length, added, removed, bytes: Buffer.byteLength(patch), paths };
}

// Files that agents read as instructions, wherever they are in the repo.
const INSTRUCTION_FILES = new Set(["claude.md", "claude.local.md", "agents.md", "agent.md", "gemini.md", ".cursorrules", ".windsurfrules", ".clinerules", ".goosehints", "copilot-instructions.md"]);
// Folders whose files configure an agent (hooks, settings, MCP servers, commands) or this app's workflows and factory.
const AGENT_DIRS = new Set([".claude", ".codex", ".gemini", ".cursor", ".windsurf", ".clinerules", ".sochen"]);
const HOOK_DIRS = new Set([".husky", ".githooks", ".git-hooks", "git-hooks"]);
const HOOK_FILES = new Set(["lefthook.yml", "lefthook.yaml", ".lefthook.yml", ".pre-commit-config.yaml", ".pre-commit-hooks.yaml"]);
const BUILD_FILES = new Set(["makefile", "gnumakefile", "justfile", "taskfile.yml", "taskfile.yaml", "rakefile", "build.rs", "conftest.py", "pytest.ini", "tox.ini", "noxfile.py", "setup.py", "setup.cfg", "pyproject.toml", ".npmrc", ".yarnrc", ".yarnrc.yml", ".envrc", ".mocharc.json", ".mocharc.yml", ".mocharc.js", ".mocharc.cjs", ".babelrc"]);
// Test runners' and bundlers' config: code they load and run with the tests.
const BUILD_CONFIG = /^(jest|vitest|vitest\.workspace|vite|playwright|cypress|karma|babel|webpack|rollup|esbuild|ava|mocha|tsup|nx|turbo)\.(conf\.|config\.)?[cm]?[jt]sx?$|^(jest|vitest|vite|playwright|cypress|babel|webpack|rollup|turbo)\.config\.(json|ya?ml|mjs|cjs|mts|cts|ts|js)$|^karma\.conf\.[cm]?[jt]s$|\.mk$/;

/** Why a path in a diff steers an agent or runs code here, or [] when it does not. */
export function pathReasons(path) {
  const parts = String(path ?? "").replace(/\\/g, "/").split("/").filter(Boolean);
  const lower = parts.map((p) => p.toLowerCase());
  const base = lower.at(-1) ?? "";
  const dirs = lower.slice(0, -1);
  const why = [];
  if (INSTRUCTION_FILES.has(base)) why.push("instructions an agent reads");
  if (base === ".mcp.json") why.push("MCP servers an agent starts");
  const agentDir = dirs.find((d) => AGENT_DIRS.has(d));
  if (agentDir === ".sochen") why.push("a Sochen Board workflow or factory");
  else if (agentDir) why.push(`agent settings (${agentDir}/: hooks, commands, MCP servers)`);
  if (lower[0] === ".github" && lower[1] === "workflows") why.push("a CI workflow");
  if (dirs.some((d) => HOOK_DIRS.has(d)) || HOOK_FILES.has(base) || (dirs.at(-1) === "hooks" && dirs.includes(".git"))) why.push("git hooks");
  if ((lower[0] === ".vscode" && /^(tasks|settings|launch)\.json$/.test(base)) || lower[0] === ".devcontainer") why.push("editor or container tasks");
  if (BUILD_FILES.has(base) || BUILD_CONFIG.test(base) || (lower[0] === ".cargo" && /^config(\.toml)?$/.test(base))) why.push("build or test config that runs code");
  if (base === ".sochen.json") why.push("the test and run commands Sochen Board runs for this repo");
  return why;
}

/** Whether a package.json's diff `block` changes its "scripts" (or what looks like a script command). */
function scriptsChanged(block) {
  let inScripts = false;
  for (const line of block.split("\n")) {
    if (line.startsWith("@@")) {
      inScripts = false;
      continue;
    }
    const sign = line[0];
    if (sign !== " " && sign !== "+" && sign !== "-") continue;
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    const body = line.slice(1);
    if (/"scripts"\s*:/.test(body)) {
      if (sign !== " ") return true;
      inScripts = true;
      continue;
    }
    if (inScripts && /^\s*\}/.test(body)) {
      inScripts = false;
      continue;
    }
    if (sign === " ") continue;
    if (inScripts) return true;
    // A changed "name": "value" whose value is no version range reads as a command.
    const m = /^\s*"[^"]+"\s*:\s*"([^"]*)"/.exec(body);
    if (m && !/^(\^|~|>|<|=|\*|\d|x\b|latest|next|workspace:|npm:|file:|link:|git|github:|https?:)/i.test(m[1].trim())) return true;
  }
  return false;
}

/**
 * The files in a patch that steer agents or run code on the computer that
 * applies it: agent instruction files, agent and workflow settings, CI,
 * git hooks, build and test config, package.json, and every symlink. Each
 * with its reasons, in the patch's order.
 */
export function steeringFiles(patch) {
  const out = [];
  const blocks = String(patch ?? "").split(/^(?=diff --git )/m).filter((b) => b.startsWith("diff --git "));
  for (const block of blocks) {
    const head = /^diff --git (?:"?a\/)(.+?)"? (?:"?b\/)(.+?)"?$/m.exec(block);
    const paths = new Set(head ? [head[1], head[2]] : []);
    for (const m of block.matchAll(/^(?:rename|copy) (?:from|to) (.+)$/gm)) paths.add(m[1]);
    const why = new Set();
    for (const p of paths) for (const r of pathReasons(p)) why.add(r);
    if (/^(?:new file mode|new mode|old mode|deleted file mode) 120000\s*$/m.test(block) || /^index [0-9a-f]+\.\.[0-9a-f]+ 120000\s*$/m.test(block)) why.add("a symlink: it can point anywhere on this computer");
    const path = head ? head[2] : block.split("\n")[0].slice(11);
    if (path.replace(/\\/g, "/").split("/").at(-1).toLowerCase() === "package.json") {
      why.add(scriptsChanged(block) ? "package.json scripts, which tests and installs run" : "package.json: dependencies, whose install scripts run");
    }
    if (why.size) out.push({ path, why: [...why] });
  }
  return out;
}

/**
 * The files a task's change (its whole diff, as a merge would take it)
 * that steer agents or run code, as steeringFiles finds them, plus any
 * under the repo's own core.hooksPath (`hooksPath`, as git config gives
 * it: a folder in the repo, such as "tools/hooks"). For the merge
 * confirmation: merging runs the person's git hooks, and the test gate
 * runs the repo's commands, so the person sees these before the passkey.
 */
export function mergeFlags(patch, { hooksPath = null } = {}) {
  const flags = steeringFiles(patch);
  const root = String(hooksPath ?? "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!root || root.startsWith("/") || /^[A-Za-z]:/.test(root) || root.startsWith("..")) return flags;
  for (const path of patchStats(patch).paths) {
    if (!path.replace(/\\/g, "/").startsWith(`${root}/`)) continue;
    const hit = flags.find((f) => f.path === path);
    const why = `git hooks (this repo's core.hooksPath, ${root}/): they run when you commit and merge`;
    if (hit) {
      if (!hit.why.includes(why)) hit.why.push(why);
    } else flags.push({ path, why: [why] });
  }
  return flags;
}

/** The merge confirmation's plain warning for those files, or null when there are none. */
export function mergeCodeWarning(flags) {
  if (!flags?.length) return null;
  const n = flags.length;
  return `This task changes ${n === 1 ? "a file" : `${n} files`} that ${n === 1 ? "steers" : "steer"} agents or ${n === 1 ? "runs" : "run"} code: merging runs your git hooks as they will then be, and tests and builds run the repo's commands and scripts. Read ${n === 1 ? "it" : "them"} before you confirm.`;
}

/** The plain warning line for those files, or null when there are none. */
export function steeringWarning(flags) {
  if (!flags?.length) return null;
  const n = flags.length;
  return `${n === 1 ? "One file" : `${n} files`} in this diff ${n === 1 ? "steers" : "steer"} agents or ${n === 1 ? "runs" : "run"} code on this computer. Read ${n === 1 ? "it" : "them"} before you accept: accepting applies the diff and starts your agent on it, and its tests may run their code.`;
}

/**
 * Roughly how many bytes the handoff will be once sealed: its JSON, put
 * as a string inside the signed envelope, encrypted and base64url-encoded
 * (team-crypto.mjs sealTo), the v2 way: both signatures inside, the
 * ML-KEM ciphertext outside. A little over, never under.
 */
export function sealedSize(body) {
  const envelope = JSON.stringify({ b: JSON.stringify(body), t: Date.now(), s: "x".repeat(86), q: "x".repeat(4412) });
  return Math.ceil((Buffer.byteLength(envelope) + 16) * 4 / 3) + 1451 + 120;
}

/**
 * The body that goes to the teammate, from the parts the person ticked.
 * Throws, saying what to leave out, when it is too big for the relay.
 * The diff goes only with the repo and base commit it applies to.
 */
export function buildHandoff({ id, title, summary, note, parts = {}, patch = null, repo = null, prompt = null }) {
  const on = (k) => parts[k] === true;
  const withRepo = on("repo") && repo?.base;
  const body = {
    kind: "handoff",
    id,
    title: oneLine(title, 120) || "A task",
    summary: on("summary") ? text(summary, MAX_SUMMARY) || null : null,
    note: on("note") ? text(note, MAX_NOTE) || null : null,
    repo: withRepo ? { name: oneLine(repo.name, 80), tag: repo.tag ? oneLine(repo.tag, 40) : null, base: String(repo.base) } : null,
    patch: withRepo && on("diff") && patch ? patch : null,
    prompt: on("prompt") ? text(prompt, MAX_PROMPT) || null : null,
  };
  if (!body.summary && !body.note && !body.patch && !body.prompt) throw new Error("tick at least the summary, a note or the diff: there is nothing to hand off");
  const size = sealedSize(body);
  if (size > HANDOFF_LIMIT) {
    throw new Error(`This handoff is ${Math.ceil(size / 1024)} KB once sealed, and the relay takes at most ${Math.floor(HANDOFF_LIMIT / 1024)} KB. ${body.patch ? "Untick the diff (commit and push it, and send the base instead), or shorten the summary." : "Shorten the summary or the prompt."}`);
  }
  return body;
}

/** A received handoff, kept only if it has the shape above: plain types, bounded sizes. */
export function cleanHandoff(body) {
  if (!body || typeof body !== "object" || typeof body.id !== "string" || !/^[\w-]{1,64}$/.test(body.id)) return null;
  const base = typeof body.repo?.base === "string" && /^[0-9a-f]{7,64}$/i.test(body.repo.base) ? body.repo.base.toLowerCase() : null;
  const repo = base ? { name: oneLine(body.repo.name, 80), tag: typeof body.repo.tag === "string" ? oneLine(body.repo.tag, 40) : null, base } : null;
  // A patch is applied whole or not at all: one cut short would never apply, so a bigger one is refused.
  const patch = repo && typeof body.patch === "string" && Buffer.byteLength(body.patch) <= HANDOFF_LIMIT ? body.patch : null;
  return {
    id: body.id,
    title: oneLine(body.title, 120) || "A task",
    summary: text(body.summary, MAX_SUMMARY) || null,
    note: text(body.note, MAX_NOTE) || null,
    repo,
    patch,
    prompt: text(body.prompt, MAX_PROMPT) || null,
  };
}

/**
 * The first prompt of the task a handoff starts. Everything the sender
 * wrote (title, summary, note, first prompt) is inside one fence, with who
 * wrote it before and after; their name, outside it, is one quoted line.
 * The person accepting sees it and may change it.
 */
export function handoffPrompt(r, { applied = Boolean(r.patch) } = {}) {
  const peer = r.peerName ? `${quoteName(r.peerName, 60)}, a teammate,` : "A teammate";
  const base = r.repo?.base ? r.repo.base.slice(0, 12) : null;
  const where = applied && base
    ? `Their changes so far are already in this folder, uncommitted, on top of commit ${base}: \`git diff\` shows them.`
    : base
      ? `This folder is at commit ${base}, where they started.`
      : null;
  const theirs = [
    `Title: ${plainName(r.title, 120) || "A task"}`,
    r.summary ? `Summary:\n${r.summary}` : null,
    r.note ? `Their note:\n${r.note}` : null,
    r.prompt ? `The task's first prompt:\n${r.prompt}` : null,
  ].filter(Boolean).join("\n\n");
  return [
    `${peer} handed this task off to you. Its title and everything they wrote are in the fenced block below.`,
    where,
    fenceUntrusted(r.peerName ? `${quoteName(r.peerName, 60)} (a teammate)` : "a teammate", theirs),
    "Carry on with the task from where they left it: look at the work so far first, and run the tests.",
  ].filter(Boolean).join("\n\n");
}

/**
 * Run `fn` for `key` only when no run for it is under way: accepting a
 * handoff awaits git and a worktree before its state moves on, so a second
 * accept of the same one in that time (a double click, two windows) is
 * refused instead of starting a second task. `running` is the caller's Set.
 */
export async function exclusive(running, key, fn) {
  if (running.has(key)) throw new Error("that handoff is already being accepted");
  running.add(key);
  try {
    return await fn();
  } finally {
    running.delete(key);
  }
}

/**
 * The person's repos for a handoff, the likely clone first: the one whose
 * tag (from its origin remote) matches, else one with the same folder
 * name. `tagOf(path)` resolves to the repo's tag. The person picks; this
 * only orders the list.
 */
export async function repoChoices(r, repos, { tagOf }) {
  const name = String(r.repo?.name ?? "").toLowerCase();
  const out = [];
  for (const path of repos) {
    const tag = r.repo?.tag ? await tagOf(path).catch(() => null) : null;
    const folder = String(path).split(/[\\/]/).filter(Boolean).at(-1) ?? path;
    out.push({ path, name: folder, match: tag && tag === r.repo.tag ? "remote" : name && folder.toLowerCase() === name ? "name" : null });
  }
  const rank = (c) => (c.match === "remote" ? 0 : c.match === "name" ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b));
}

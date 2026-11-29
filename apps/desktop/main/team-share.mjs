/**
 * What a teammate sees of your work, and nothing more.
 *
 * Sharing is per repo and off until you turn it on. For a task in a
 * shared repo, exactly these fields leave this computer (sealed, see
 * team-crypto.mjs): its title (only a name the person typed; a name
 * made from the prompt or an issue stays home, and the title is then
 * "Untitled task"), agent, status, your name, the paths it
 * touched, the test gate's result, its branch, the repo's folder name, a
 * tag that lets teammates' apps match the same repo, and when its status
 * began. Never its prompts, replies, plan, transcript, diff, commands,
 * folder path or anything else: `shareTask` copies the named fields into
 * a new object instead of filtering the session, so a field added to a
 * session later stays home unless it is added here on purpose.
 *
 * One item at a time can be shared on purpose (a diff for a review, a
 * prompt for a teammate to run); those go through team.mjs, each after
 * the person chose it.
 */
import { createHash } from "node:crypto";

export const SHARED_FIELDS = ["id", "title", "agent", "status", "owner", "paths", "gate", "branch", "repo", "repoTag", "since"];

const STATUS = {
  starting: "starting",
  idle: "idle",
  working: "working",
  checking: "checking",
  blocked: "waiting",
  done: "done",
  exited: "stopped",
  error: "stopped",
};

/** The statuses that count as live for the conflict radar. */
export const LIVE = new Set(["starting", "idle", "working", "checking", "waiting", "blocked", "done"]);

const clip = (text, max) => {
  const s = String(text ?? "").replace(/[\u0000-\u001f]+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

const folder = (path) => String(path ?? "").split(/[\\/]/).filter(Boolean).at(-1) ?? "";

/** `git@host:a/b.git`, `https://host/a/b` and `ssh://git@host/a/b.git` are the same repo. */
export function normalizeRemote(url) {
  let s = String(url ?? "").trim().toLowerCase();
  if (!s) return "";
  s = s.replace(/^[a-z+]+:\/\//, "").replace(/^[^@/]+@/, "");
  s = s.replace(/^([^/:]+):(?!\d+\/)/, "$1/").replace(/:\d+\//, "/");
  return s.replace(/\/+$/, "").replace(/\.git$/, "");
}

/**
 * An opaque tag for a repo, the same on every member's computer for the
 * same remote, and different per team. Teammates match tasks by it
 * without the remote's address ever being sent.
 */
export function repoTag(teamId, identity) {
  return createHash("sha256").update(`sochen-repo-v1|${teamId ?? ""}|${identity}`).digest("base64url").slice(0, 22);
}

const norm = (p) => String(p ?? "").replace(/[\\/]+$/, "").toLowerCase();

/** Whether `repo` is one the person chose to share. */
export function isShared(sharedRepos = [], repo) {
  const r = norm(repo);
  return Boolean(r) && sharedRepos.some((p) => norm(p) === r);
}

/**
 * The local repo a teammate's request may work in: only one this person
 * shares with the team, matched by its tag, else by folder name. A repo
 * that is not shared is never a target, whatever the request names.
 * `tagOf(path)` resolves to the repo's tag.
 */
export async function repoForRequest(request, repos, { sharedRepos = [], tagOf }) {
  const shared = repos.filter((p) => isShared(sharedRepos, p));
  for (const path of shared) {
    if (request.repoTag && (await tagOf(path)) === request.repoTag) return path;
  }
  const name = String(request.repo ?? "").toLowerCase();
  if (!name) return null;
  return shared.find((p) => folder(p).toLowerCase() === name) ?? null;
}

/** When the task's current status began. */
function sinceOf(s) {
  if (["working", "checking"].includes(s.status)) return s.turnStartedAt ?? s.startedAt ?? null;
  if (s.status === "blocked") return s.blockedSince ?? s.turnStartedAt ?? null;
  if (s.status === "done") return s.doneAt ?? null;
  return s.startedAt ?? null;
}

/** What teammates see as the title of a task nobody named. */
export const UNTITLED = "Untitled task";

/** One task as a teammate sees it: a new object of the shared fields only. */
export function shareTask(s, { owner, tag }) {
  const v = s.verified;
  const gate = v && ["green", "red", "unknown"].includes(v.verdict)
    ? { verdict: v.verdict, passed: Number.isFinite(v.counts?.passed) ? v.counts.passed : null, total: Number.isFinite(v.counts?.total) ? v.counts.total : null }
    : null;
  const paths = Array.isArray(s.changes?.paths) ? s.changes.paths.filter((p) => typeof p === "string").slice(0, 200).map((p) => clip(p, 300)) : [];
  return {
    id: clip(s.id, 64),
    // A name made from the prompt (or an issue) is the start of private text.
    title: s.named === true && clip(s.name, 120) ? clip(s.name, 120) : UNTITLED,
    agent: clip(s.agentLabel ?? s.agent, 40),
    status: STATUS[s.status] ?? "idle",
    owner: clip(owner, 60),
    paths,
    gate,
    branch: s.worktree?.branch ? clip(s.worktree.branch, 120) : null,
    repo: clip(folder(s.worktree?.repo ?? s.cwd), 80),
    repoTag: tag,
    since: sinceOf(s),
  };
}

/** Every live task in a shared repo, as teammates would see it. `tagOf(repoPath)` gives its tag. */
export function shareList(sessions, { owner, sharedRepos = [], tagOf }) {
  return sessions
    .filter((s) => isShared(sharedRepos, s.worktree?.repo ?? s.cwd))
    .map((s) => shareTask(s, { owner, tag: tagOf(s.worktree?.repo ?? s.cwd) }));
}

const STATUSES = new Set(Object.values(STATUS));
const str = (v, max) => (typeof v === "string" ? clip(v, max) : null);

/**
 * A teammate's task as it arrived, kept only if it has the shape above:
 * the same fields, plain types, bounded sizes. Anything else is dropped.
 */
export function cleanShared(t) {
  if (!t || typeof t !== "object") return null;
  const id = str(t.id, 64);
  const title = str(t.title, 120);
  if (!id || !title) return null;
  const gate = t.gate && typeof t.gate === "object" && ["green", "red", "unknown"].includes(t.gate.verdict)
    ? { verdict: t.gate.verdict, passed: Number.isFinite(t.gate.passed) ? t.gate.passed : null, total: Number.isFinite(t.gate.total) ? t.gate.total : null }
    : null;
  const since = typeof t.since === "string" && !Number.isNaN(Date.parse(t.since)) ? t.since : null;
  return {
    id,
    title,
    agent: str(t.agent, 40) ?? "Agent",
    status: STATUSES.has(t.status) ? t.status : "idle",
    owner: str(t.owner, 60) ?? "",
    paths: Array.isArray(t.paths) ? t.paths.filter((p) => typeof p === "string").slice(0, 200).map((p) => clip(p, 300)) : [],
    gate,
    branch: str(t.branch, 120),
    repo: str(t.repo, 80) ?? "",
    repoTag: str(t.repoTag, 40),
    since,
  };
}

/** Keep a tasks message under the relay's size limit by trimming paths, never fields. */
export function fitTasks(tasks, maxBytes = 200_000) {
  let list = tasks.slice(0, 60);
  let keep = 200;
  while (JSON.stringify(list).length > maxBytes && keep > 1) {
    keep = Math.floor(keep / 2);
    list = list.map((t) => ({ ...t, paths: t.paths.slice(0, keep) }));
  }
  return list;
}

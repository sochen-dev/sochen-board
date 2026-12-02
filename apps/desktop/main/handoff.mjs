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
import { fenceUntrusted } from "@sochen/integrations/message.mjs";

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
const oneLine = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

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
  return { files: paths.length, added, removed, bytes: Buffer.byteLength(patch), paths: paths.slice(0, 50) };
}

/**
 * Roughly how many bytes the handoff will be once sealed: its JSON, put
 * as a string inside the signed envelope, encrypted and base64url-encoded
 * (team-crypto.mjs sealTo). A little over, never under.
 */
export function sealedSize(body) {
  const envelope = JSON.stringify({ b: JSON.stringify(body), t: Date.now(), s: "x".repeat(86) });
  return Math.ceil((Buffer.byteLength(envelope) + 16) * 4 / 3) + 120;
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
 * wrote (summary, note, first prompt) is inside one fence, with who wrote
 * it before and after; the person accepting sees it and may change it.
 */
export function handoffPrompt(r, { applied = Boolean(r.patch) } = {}) {
  const peer = r.peerName ?? "A teammate";
  const base = r.repo?.base ? r.repo.base.slice(0, 12) : null;
  const where = applied && base
    ? `Their changes so far are already in this folder, uncommitted, on top of commit ${base}: \`git diff\` shows them.`
    : base
      ? `This folder is at commit ${base}, where they started.`
      : null;
  const theirs = [
    r.summary ? `Summary:\n${r.summary}` : null,
    r.note ? `Their note:\n${r.note}` : null,
    r.prompt ? `The task's first prompt:\n${r.prompt}` : null,
  ].filter(Boolean).join("\n\n");
  return [
    `${peer}, a teammate, handed this task off to you: "${r.title}".`,
    where,
    theirs ? fenceUntrusted(`${peer} (a teammate)`, theirs) : null,
    "Carry on with the task from where they left it: look at the work so far first, and run the tests.",
  ].filter(Boolean).join("\n\n");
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

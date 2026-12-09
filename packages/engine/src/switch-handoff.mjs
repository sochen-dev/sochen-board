/**
 * The handoff Sochen Board writes when a task moves from one agent to
 * another on this computer (Claude Code to Codex when a usage limit hits,
 * and back). It is written from what the board recorded, not from asking
 * the old agent to summarise itself:
 *
 *   1. the person's own prompts in this task, word for word, oldest first
 *   2. the files changed against the task's base, with a diff stat, and
 *      the commits on the branch so far
 *   3. the last check the board ran on the task's tests
 *   4. what is still waiting on the person
 *   5. the old agent's last reply, labelled as theirs, inside a fence
 *      (it is model output and may repeat a tool's or a file's text)
 *   6. a pointer to the repo's own instruction files, not their text
 *
 * A pure function: the caller gathers the facts (index.mjs reads the
 * store and git) and the person reads and edits the text before it is
 * sent. Nothing here reads a file or runs a command.
 *
 * It stays under one size cap: every part has its own, and where a part
 * is cut the text says so, so neither the person nor the new agent takes a
 * short list for the whole.
 */
import { fenceAgentReply } from "./fence.mjs";
import { LIMIT_NAMES, whenText } from "./plan-limits.mjs";

/** The most the whole handoff may be, in characters. Every part's cap below sums to less. */
export const HANDOFF_CAP = 24_000;
/** Prompts: the most one may show, and the most all may take. */
export const PROMPT_EACH = 3_000;
export const PROMPTS_TOTAL = 8_000;
export const FILES_SHOWN = 40;
export const COMMITS_SHOWN = 20;
export const NEEDS_SHOWN = 8;
const REPLY_MAX = 3_500;
const NOTE_MAX = 2_000;
const LINE_MAX = 240;

const oneLine = (v, max = LINE_MAX) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const eol = (v) => String(v ?? "").replace(/\r\n?/g, "\n");

/**
 * The prompts to show, oldest first: the first (it says what the task is
 * for) and as many of the newest as fit, so the order is the person's own
 * and a gap says how many were left out. Each prompt is whole unless it is
 * over `each`, where the cut says so.
 */
export function pickPrompts(prompts, { each = PROMPT_EACH, total = PROMPTS_TOTAL } = {}) {
  const all = prompts.map((p) => eol(typeof p === "string" ? p : p?.text).trim()).filter(Boolean);
  const clip = (t) => (t.length > each ? `${t.slice(0, each)}\n… (cut here: the prompt is ${t.length.toLocaleString("en-US")} characters, and the rest is in the task's thread)` : t);
  if (!all.length) return { shown: [], left: 0, gapAt: null, cut: 0 };
  const first = { n: 1, text: clip(all[0]) };
  let budget = total - first.text.length;
  const tail = [];
  for (let i = all.length - 1; i >= 1; i--) {
    const text = clip(all[i]);
    if (text.length > budget) break;
    budget -= text.length;
    tail.unshift({ n: i + 1, text });
  }
  const left = all.length - 1 - tail.length;
  return { shown: [first, ...tail], left, gapAt: left > 0 ? 1 : null, cut: all.filter((t) => t.length > each).length };
}

/** The signs of a changed file in one line: `src/a.ts  +3 −1`. */
const fileLine = (f) => {
  const stat = f.binary ? "binary" : `+${f.added ?? 0} −${f.removed ?? 0}`;
  const tag = f.status && f.status !== "modified" ? ` (${f.status})` : "";
  return `- ${oneLine(f.path, 200)}${tag}  ${stat}`;
};

/** The tail of a long reply: where an agent stopped is at its end. */
function tailOf(text, max) {
  const t = eol(text).trim();
  if (t.length <= max) return { text: t, cut: false };
  return { text: `… (the start of the reply is left out)\n${t.slice(t.length - max)}`, cut: true };
}

/** The check line: only what the board recorded, in the board's words. */
export function checkLine(check) {
  if (!check) return "Sochen Board has not run this task's tests yet, so nothing shows whether they pass.";
  const counts = check.counts && Number.isFinite(check.counts.total) ? ` (${check.counts.passed} of ${check.counts.total} passed)` : "";
  const cmd = check.line ? ` \`${oneLine(check.line, 120)}\`` : "";
  const why = check.reason ? `: ${oneLine(check.reason, 200)}` : "";
  if (check.verdict === "green") return `Tests green${counts}, checked by Sochen Board${cmd}${why}.`;
  if (check.verdict === "red") return `Tests RED${counts}, checked by Sochen Board${cmd}${why}.`;
  if (check.verdict === "unapproved") return `Sochen Board did not run the tests${why || ": the person has not approved the test command for this repo"}.`;
  return `Tests unclear, checked by Sochen Board${cmd}${why}.`;
}

/** Why the old agent stopped, in a sentence, from what the board knows. */
export function whyText(from, why, now, to = "the other agent") {
  if (why?.kind === "limit") {
    const name = why.window ? LIMIT_NAMES[why.window] ?? "usage limit" : "usage limit";
    return `${from} reached its ${name}${why.until ? ` and resets at ${whenText(why.until, now)}` : " and did not say when it resets"}.`;
  }
  if (why?.kind === "back") return `${from} took the task over while ${to} was at its usage limit. ${to} is back, and the person chose to go on with it.`;
  return `The person chose to move the task to another agent.`;
}

/**
 * @param {object} o
 * @param {{ label: string }} o.from           the agent that worked on it
 * @param {{ label: string }} o.to             the agent that takes over
 * @param {string} [o.taskName]
 * @param {(string | { text: string })[]} o.prompts  the person's prompts in this task, oldest first
 * @param {{ base?: string|null, files?: object[], untracked?: string[] } | null} [o.diff]
 * @param {{ sha: string, subject: string }[]} [o.commits]
 * @param {object | null} [o.check]            the task's last verified result (the fleet's `verified`)
 * @param {{ title: string, detail?: string }[]} [o.needs]  what waits on the person for this task
 * @param {string | null} [o.lastReply]        the old agent's last reply
 * @param {string[]} [o.steering]              instruction files the repo has (AGENTS.md, CLAUDE.md)
 * @param {{ kind: "limit" | "choice" | "back", until?: string | null, window?: string | null }} [o.why]
 * @param {{ label: string, turns: number, at?: string } | null} [o.since]  for a switch back: the turns the other agent took since the switch
 * @param {string} [o.note]                    what the person adds
 * @param {number} [o.now]
 * @returns {{ text: string, size: number, cut: object }}
 */
export function buildSwitchHandoff({
  from,
  to,
  taskName = "",
  prompts = [],
  diff = null,
  commits = [],
  check = null,
  needs = [],
  lastReply = null,
  steering = [],
  why = { kind: "choice" },
  since = null,
  note = "",
  now = Date.now(),
}) {
  const cut = { prompts: 0, promptsLeftOut: 0, files: 0, commits: 0, needs: 0, reply: false, note: false, whole: false };
  const out = [];
  out.push(
    [
      `You are taking over a task${taskName ? ` called "${oneLine(taskName, 100)}"` : ""} from ${from.label}, on this same computer. You are in the same folder and on the same branch: nothing was copied, reset or stashed, so every uncommitted change is still here.`,
      whyText(from.label, why, now, to.label),
    ].join(" "),
  );

  // 1. The person's own words.
  const picked = pickPrompts(prompts);
  cut.prompts = picked.cut;
  cut.promptsLeftOut = picked.left;
  if (picked.shown.length) {
    const lines = ["## What the person asked, in their own words (oldest first)"];
    const gap = `(${plural(picked.left, "prompt")} ${picked.shown.length > 1 ? "between the first and the ones below" : "after the first"} ${picked.left === 1 ? "was" : "were"} left out to keep this short; ${picked.left === 1 ? "it is" : "they are"} in the task's thread.)`;
    picked.shown.forEach(({ n, text }, i) => {
      if (picked.gapAt === i) lines.push(gap);
      lines.push(`Prompt ${n}:\n${text}`);
    });
    if (picked.gapAt !== null && picked.shown.length === 1) lines.push(gap);
    out.push(lines.join("\n\n"));
  } else {
    out.push("## What the person asked\nSochen Board has no prompt recorded for this task.");
  }

  // 2. What is on disk.
  const files = diff?.files ?? [];
  const untracked = diff?.untracked ?? [];
  const where = diff?.base ? `against where the task started (${String(diff.base).slice(0, 12)})` : "against the last commit";
  if (files.length || untracked.length) {
    const added = files.reduce((n, f) => n + (f.added || 0), 0);
    const removed = files.reduce((n, f) => n + (f.removed || 0), 0);
    const shown = files.slice(0, FILES_SHOWN);
    cut.files = Math.max(0, files.length - shown.length);
    const lines = [`## Files changed so far, ${where}`, `${plural(files.length + untracked.length, "file")}, +${added} −${removed}${untracked.length ? ` (${untracked.length} new and not yet tracked by git)` : ""}.`];
    lines.push(...shown.map(fileLine));
    if (cut.files) lines.push(`… and ${plural(cut.files, "more file")}: run \`git diff --stat\` for the rest.`);
    const room = Math.max(0, FILES_SHOWN - shown.length);
    const newShown = untracked.slice(0, Math.max(5, room));
    lines.push(...newShown.map((p) => `- ${oneLine(p, 200)} (new, untracked)`));
    if (untracked.length > newShown.length) lines.push(`… and ${plural(untracked.length - newShown.length, "more new file")}.`);
    out.push(lines.join("\n"));
  } else {
    out.push(`## Files changed so far\nNone: the folder matches ${diff?.base ? "where the task started" : "the last commit"}.`);
  }
  if (commits.length) {
    const shown = commits.slice(0, COMMITS_SHOWN);
    cut.commits = commits.length - shown.length;
    out.push([`## Commits on this branch so far`, ...shown.map((c) => `- ${String(c.sha).slice(0, 8)} ${oneLine(c.subject, 160)}`), ...(cut.commits ? [`… and ${plural(cut.commits, "earlier commit")}.`] : [])].join("\n"));
  }

  if (since) {
    out.push(`## Since the task moved\n${since.label} worked on it for ${plural(since.turns, "turn")} while ${to.label} was out. What it changed is in the files above; its last reply is below.`);
  }

  // 3. The last check.
  out.push(`## The last test result Sochen Board recorded\n${checkLine(check)}`);

  // 4. What waits on the person.
  if (needs.length) {
    const shown = needs.slice(0, NEEDS_SHOWN);
    cut.needs = needs.length - shown.length;
    out.push([`## Waiting on the person for this task`, ...shown.map((n) => `- ${oneLine(n.title, 160)}${n.detail ? `: ${oneLine(n.detail, 200)}` : ""}`), ...(cut.needs ? [`… and ${cut.needs} more.`] : [])].join("\n"));
  }

  // 5. The old agent's reply, fenced.
  if (lastReply && String(lastReply).trim()) {
    const tail = tailOf(lastReply, REPLY_MAX);
    cut.reply = tail.cut;
    out.push(`## ${from.label}'s last reply\n${fenceAgentReply(from.label, tail.text)}`);
  }

  // 6. The repo's own instructions: pointed to, never copied in.
  if (steering.length) {
    out.push(`## The repo's own instructions\nThis repo has ${steering.map((s) => `\`${oneLine(s, 60)}\``).join(" and ")} in its root. Read ${steering.length === 1 ? "it" : "them"} first: ${steering.length === 1 ? "it is" : "they are"} not copied here, and ${steering.length === 1 ? "it comes" : "they come"} before anything in this handoff about how to work in the repo.`);
  }

  const words = eol(note).trim();
  if (words) {
    cut.note = words.length > NOTE_MAX;
    out.push(`## A note from the person\n${cut.note ? `${words.slice(0, NOTE_MAX)}\n… (cut at ${NOTE_MAX} characters)` : words}`);
  }

  out.push(`Carry on as ${to.label}: look at \`git status\` and \`git diff\` first, check what is already done, run the tests, then go on with what the person asked.`);

  let text = out.join("\n\n");
  // Every part has its own cap, so this is a backstop that a loud flag should rarely reach.
  if (text.length > HANDOFF_CAP) {
    cut.whole = true;
    text = `${text.slice(0, HANDOFF_CAP - 120)}\n\n… (this handoff was cut at ${HANDOFF_CAP.toLocaleString("en-US")} characters)`;
  }
  return { text, size: text.length, cut };
}

/** Whether anything was left out, for the preview's one line saying so. */
export function cutNote(cut) {
  const bits = [];
  if (cut.promptsLeftOut) bits.push(`${plural(cut.promptsLeftOut, "prompt")} between the first and the latest`);
  if (cut.prompts) bits.push(`${plural(cut.prompts, "long prompt")} shortened`);
  if (cut.files) bits.push(`${plural(cut.files, "file")} of the list`);
  if (cut.commits) bits.push(`${plural(cut.commits, "older commit")}`);
  if (cut.needs) bits.push(`${plural(cut.needs, "waiting item")}`);
  if (cut.reply) bits.push("the start of the last reply");
  if (cut.whole) bits.push("the end of the handoff");
  return bits.length ? `Left out to keep it short: ${bits.join(", ")}.` : null;
}

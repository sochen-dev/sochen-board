/**
 * The team on the board: teammates' requests as Needs-you items, the
 * notifications they make, Ctrl K entries for teammates' tasks, and the
 * prompts an accepted request starts with.
 *
 * A teammate's request is always your move: it waits until you accept,
 * and only then does index.mjs start an agent, on this computer, with
 * your own CLI. What comes back to a teammate is only what you choose to
 * send, after their task finishes.
 */

import { quoteName } from "@sochen/integrations/message.mjs";

const FINISHED = new Set(["done", "idle", "exited", "error"]);

/** A request as the pages see it: big texts left out (they are fetched when opened). */
export function requestView(r) {
  const { patch, prompt, result, summary, ...rest } = r;
  return {
    ...rest,
    patchLines: patch ? patch.split("\n").length : 0,
    promptPreview: prompt ? prompt.slice(0, 400) : null,
    summaryPreview: summary ? summary.slice(0, 600) : null,
    result: result ? { text: result.text, branch: result.branch, at: result.at, patchLines: result.patch ? result.patch.split("\n").length : 0 } : null,
  };
}

/**
 * Needs-you items for requests that wait on this person: a request to
 * accept or decline, and finished work to send back or keep.
 * `taskOf(id)` gives the local task working on an accepted request.
 * `agentLabel` is the agent that would run it; when none may take a
 * teammate's work (agent-use.mjs), `refusal` says why and only Decline
 * is offered.
 */
export function teamItems(requests = [], { taskOf = () => null, agentLabel = "your agent", refusal = null } = {}) {
  const items = [];
  for (const r of requests) {
    if (r.direction !== "in") continue;
    if (r.kind === "handoff") {
      if (r.state !== "waiting") continue;
      items.push({
        key: `team:${r.id}`,
        source: "team",
        id: r.id,
        name: r.title,
        tier: 0,
        since: r.at,
        meta: `${r.peerName} · ${r.repo || "no repo"}`,
        project: null,
        reply: false,
        failing: [],
        queue: [],
        kind: "team-handoff",
        title: `${r.peerName} hands "${r.title}" off to you`,
        detail: r.summaryPreview ?? r.note ?? "",
        chips: [
          { text: r.patchLines ? `their diff · ${r.patchLines} lines` : "no diff", tone: "plain" },
          ...(r.base ? [{ text: `base ${String(r.base).slice(0, 7)}`, tone: "plain" }] : []),
          { text: "shared with you only", tone: "plain" },
        ],
        state: "asks",
        note: "If you accept, pick your copy of the repo and your agent: a new task starts in its own worktree at their base commit, with their diff applied. You see its first prompt before it goes.",
        // Accepting takes a choice of repo and agent, made in the window: there is no one-click accept.
        actions: [{ id: "handoffAccept", label: "Accept…", primary: true }, { id: "teamDecline", label: "Decline" }],
      });
      continue;
    }
    const review = r.kind === "review";
    const base = {
      key: `team:${r.id}`,
      source: "team",
      id: r.id,
      name: r.title,
      tier: 0,
      since: r.at,
      meta: `${r.peerName} · ${r.repo || "a repo"}`,
      project: null,
      chips: [],
      reply: false,
      failing: [],
      queue: [],
    };
    if (r.state === "waiting") {
      items.push({
        ...base,
        kind: "team-request",
        title: review ? `${r.peerName} asks you to review "${r.title}"` : `${r.peerName} asks your agent to run "${r.title}"`,
        detail: review ? (r.note || `Their diff: ${r.patchLines ?? 0} lines${r.paths?.length ? `, ${r.paths.length} files` : ""}.`) : (r.promptPreview ?? r.note ?? ""),
        chips: review ? [{ text: `${r.paths?.length ?? 0} files · shared with you only`, tone: "plain" }] : [{ text: "their prompt · shared with you only", tone: "plain" }],
        state: "asks",
        note: agentLabel
          ? `If you accept, ${agentLabel} runs it here, on your plan${review ? ", read-only" : ", in its own worktree"}. Nothing goes back to ${r.peerName} until you choose.`
          : (refusal ?? "No agent here may take a teammate's request."),
        actions: [
          ...(agentLabel ? [{ id: "teamAccept", label: `Accept · ${agentLabel}`, primary: true }] : []),
          { id: "teamDecline", label: "Decline" },
        ],
      });
      continue;
    }
    if (r.state !== "accepted") continue;
    const task = r.taskId ? taskOf(r.taskId) : null;
    if (task && !FINISHED.has(task.status)) continue;
    items.push({
      ...base,
      kind: "team-result",
      title: review ? `Send your review of "${r.title}" to ${r.peerName}?` : `Send the work on "${r.title}" back to ${r.peerName}?`,
      detail: review ? (task?.lastReply ?? "The review task has ended.") : task?.changes ? `+${task.changes.added} −${task.changes.removed} · ${task.changes.files} file${task.changes.files === 1 ? "" : "s"}${task.worktree ? ` on ${task.worktree.branch}` : ""}` : "The task has ended.",
      state: "review",
      note: review ? `Only the review's text is sent, to ${r.peerName} alone.` : `Only the patch and its branch name are sent, to ${r.peerName} alone.`,
      actions: [
        { id: "teamSend", label: review ? "Send the review" : "Send the patch", primary: true },
        { id: "teamKeep", label: "Keep it here" },
      ],
    });
  }
  return items;
}

/** What a team event amounts to for notify-policy: only a request is your move. */
export function teamNote(kind, r) {
  const review = r.kind === "review";
  if (r.kind === "handoff") {
    if (kind === "request") return { key: `team:req:${r.id}`, kind: "team", yourMove: true, taskId: null, project: null, title: `${r.peerName} hands a task off to you`, body: `"${r.title}"` };
    if (kind === "answer") return { key: `team:ans:${r.id}`, kind: "team", yourMove: false, taskId: r.taskId ?? null, project: null, title: `${r.peerName} ${r.state === "accepted" ? "took over" : "declined"}`, body: `"${r.title}"` };
    return null;
  }
  if (kind === "request") {
    return { key: `team:req:${r.id}`, kind: "team", yourMove: true, taskId: null, project: null, title: `${r.peerName} asks you`, body: review ? `Review "${r.title}"` : `Run "${r.title}" with your agent` };
  }
  if (kind === "answer") {
    return { key: `team:ans:${r.id}`, kind: "team", yourMove: false, taskId: null, project: null, title: `${r.peerName} ${r.state === "accepted" ? "accepted" : "declined"}`, body: `"${r.title}"` };
  }
  if (kind === "result") {
    return { key: `team:res:${r.id}`, kind: "team", yourMove: false, taskId: null, project: null, title: `${r.peerName} sent ${review ? "a review" : "their work"} back`, body: `"${r.title}"` };
  }
  return null;
}

/** Teammates' tasks for Ctrl K: all of them, or those whose title or files match. */
export function teammateSwitchItems(teammates = [], query = "") {
  const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (x) => !words.length || words.every((w) => `${x.title} ${x.repo} ${x.branch ?? ""} ${x.paths.join(" ")}`.toLowerCase().includes(w));
  return teammates.flatMap((m) =>
    m.tasks.filter(hit).map((x) => ({
      id: `team:${m.key}:${x.id}`,
      title: x.title,
      agent: x.agent,
      project: x.repo,
      state: `${m.name} · ${x.status}`,
      tier: 3,
      live: true,
      teammate: true,
      owner: m.name,
      branch: x.branch,
      paths: x.paths.slice(0, 8),
    })),
  ).slice(0, 30);
}

const fence = (text) => {
  const longest = Math.max(2, ...(String(text).match(/`+/g) ?? []).map((m) => m.length));
  return "`".repeat(longest + 1);
};

/** The prompt for a review on this computer of a teammate's diff. */
export function teammateReviewPrompt(r) {
  const f = fence(`${r.patch ?? ""}\n${r.note ?? ""}`);
  return [
    `${quoteName(r.peerName)}, a teammate, asked for a review of their task ${quoteName(r.title, 120)}${r.branch ? ` (branch ${quoteName(r.branch, 120)})` : ""}.`,
    r.note ? `They wrote:\n\n${f}text\n${r.note}\n${f}` : null,
    "Review their diff below against this repo: correctness, missing tests, anything risky. Do not change any files. Reply with your review.",
    `${f}diff\n${r.patch ?? ""}\n${f}`,
  ].filter(Boolean).join("\n\n");
}

/** The prompt for a teammate's task run here. */
export function borrowPrompt(r) {
  return [`${quoteName(r.peerName)}, a teammate, asked you to run this task:`, r.prompt ?? "", r.note ? `They added: ${r.note}` : null].filter(Boolean).join("\n\n");
}

/** The prompt for a second agent on this computer to review a task in its own worktree. */
export function localReviewPrompt({ name, base }) {
  return [
    `Review the work in this folder for the task "${name}".`,
    `Everything it changed since it started is in \`git diff ${base}\`; \`git status\` lists files it added.`,
    "Look for bugs, missing tests and anything risky. Do not change any files. Reply with your review.",
  ].join("\n\n");
}

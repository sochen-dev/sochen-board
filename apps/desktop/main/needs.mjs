/**
 * The "Needs you" queue: everything waiting on the person, from three
 * places, in one order (blocked first, then whoever waited longest):
 *
 *   - live tasks (a permission, a question, a held step, red tests, a
 *     stopped agent, work ready to read or merge);
 *   - workflow steps that ask the person (the orchestrator's person steps);
 *   - the store's needs_you view, for tasks that are no longer running
 *     (after a restart, say), which can be opened or dismissed.
 *
 * Each item says what can be done and whether doing it is risky (it
 * changes more than the agent's own worktree), in which case the main
 * process asks for a passkey before it runs.
 */
import { askKey } from "./test-trust.mjs";

const allowOf = (p) => p?.options?.find((o) => /allow/i.test(o.kind ?? o.optionId))?.optionId ?? "allow_once";
const rejectOf = (p) => p?.options?.find((o) => /reject/i.test(o.kind ?? o.optionId))?.optionId ?? "reject_once";
const base = (path) => String(path ?? "").split(/[\\/]/).filter(Boolean).at(-1) ?? "";

export const CODEX_NOTE =
  "Codex runs headless in its own sandbox, so it can't stop to ask you mid-run. Sochen Board runs your tests after each turn instead, and holds the next step when they fail.";

/** The failing test lines Sochen Board's own run printed, at most `max`. */
export function failingLines(output, max = 6) {
  const lines = String(output ?? "").split(/\r?\n/);
  const hits = lines.filter((l) => /^\s*(not ok\b|✖|×|✕|FAIL\b|FAILED\b|failed:)/i.test(l) || /^\s*-\s+.*\(\d+ms\)$/.test(l));
  return [...new Set(hits.map((l) => l.trim().replace(/^(not ok \d+ - |✖ |× |✕ )/, "")))].filter(Boolean).slice(0, max);
}

function chipsOf(s) {
  const chips = [];
  const v = s.verified;
  if (v?.verdict === "green") chips.push({ text: `${v.counts ? `${v.counts.passed}/${v.counts.total} tests` : "tests green"} · checked by Sochen Board`, tone: "pass" });
  if (v?.verdict === "red") chips.push({ text: `${v.counts ? `${v.counts.passed}/${v.counts.total} tests` : "tests red"} · checked by Sochen Board`, tone: "failed" });
  if (v?.verdict === "unapproved") chips.push({ text: v.reason, tone: "plain" });
  if (v && v.verdict === "unknown") chips.push({ text: `tests unclear: ${v.reason}`, tone: "plain" });
  if (s.changes?.files) chips.push({ text: `+${s.changes.added} −${s.changes.removed} · ${s.changes.files} file${s.changes.files === 1 ? "" : "s"}`, tone: "plain" });
  if (s.queue?.length) chips.push({ text: `${s.queue.length} queued`, tone: "plain" });
  return chips;
}

/** The repo a task's work is for (a workflow step runs in its run's own worktree). */
export const repoOf = (s) => s.repo ?? s.worktree?.repo ?? s.cwd;

/** Where a workflow step sits, as small secondary text: "implement · step 1 of 5 in implement-review-merge". */
export function stepLine(step) {
  if (!step?.step) return null;
  const where = step.index && step.total ? ` · step ${step.index} of ${step.total}` : "";
  return `${step.step}${where}${step.workflow ? ` in ${step.workflow}` : ""}`;
}

/** A run's step by name, and its place among the run's top-level steps. */
function placeOf(run, name) {
  const top = run.steps.filter((s) => !s.parent);
  const index = top.findIndex((s) => s.name === name);
  return { runId: run.id, workflow: run.workflow, step: name, index: index + 1, total: top.length, repo: run.repo };
}

/**
 * A task whose agent hit its usage limit,
 * as an info item: "<Agent> is out until <time> · Continue with <other>".
 * It asks for nothing and approves nothing; the one click opens the
 * switch preview, and nothing switches on its own.
 */
export function switchItem(s) {
  const o = s.switchOffer;
  // Only the limit hit is in Needs you; "back" is a quiet line on the task itself.
  if (o?.kind !== "out") return null;
  const to = o.choices.find((c) => c.id === o.to);
  return {
    key: `switch:${s.id}`,
    source: "task",
    id: s.id,
    name: s.name,
    tier: 1,
    since: s.doneAt ?? s.lastActivityAt ?? s.startedAt,
    kind: "switch",
    title: o.text,
    meta: [s.agentLabel, base(repoOf(s))].filter(Boolean).join(" · "),
    agent: s.agent,
    agentLabel: s.agentLabel,
    project: repoOf(s),
    chips: [],
    detail: "The task stays here, in the same folder and branch. You read the handoff Sochen Board wrote from its own record before anything is sent.",
    state: "review",
    reply: false,
    note: null,
    failing: [],
    queue: [],
    switch: { kind: o.kind, to: o.to, toLabel: to?.label ?? o.to },
    actions: [],
  };
}

/** One live task as a queue item, or null when it does not wait on the person. */
export function taskItem(s) {
  if (s.attention.tier > 1) return null;
  const meta = [stepLine(s.step) ?? s.agentLabel, base(repoOf(s)), s.external ? "from your terminal" : null].filter(Boolean).join(" · ");
  const item = {
    key: `task:${s.id}`,
    source: "task",
    id: s.id,
    name: s.name,
    tier: s.attention.tier,
    since: s.attention.since,
    meta,
    agent: s.agent,
    agentLabel: s.agentLabel,
    project: repoOf(s),
    chips: chipsOf(s),
    detail: null,
    actions: [],
    reply: true,
    note: null,
    failing: [],
    queue: s.queue ?? [],
  };
  const p = s.pendingPermission;
  if (s.status === "blocked" && p?.answer === "text") {
    return { ...item, kind: "question", title: `${s.name}: ${s.agentLabel} asks`, detail: p.toolCall?.title ?? "A question for you", state: "asks", reply: false, actions: [{ id: "answer", label: "Send", primary: true, needsText: true }] };
  }
  if (s.status === "blocked" && p) {
    const verb = p.toolCall?.kind === "execute" ? "run a command" : p.toolCall?.kind === "edit" ? "edit a file" : p.toolCall?.kind === "fetch" ? "fetch from the web" : "use a tool";
    return {
      ...item,
      kind: "permission",
      title: `${s.agentLabel} wants to ${verb}`,
      command: p.toolCall?.title ?? "Permission requested",
      detail: `In ${s.worktree ? `its own worktree, on ${s.worktree.branch}` : s.step ? `the workflow's own worktree for ${base(repoOf(s))}` : base(s.cwd)}.${s.worktree || s.step ? " Your checkout is not touched." : ""}`,
      state: "asks",
      reply: false,
      actions: [
        { id: "approve", label: "Allow once", primary: true, option: allowOf(p) },
        { id: "deny", label: "Deny", option: rejectOf(p) },
      ],
    };
  }
  if (s.status === "error" || s.status === "exited") {
    return { ...item, kind: "stopped", title: `${s.name} stopped`, detail: s.error ?? "The agent exited.", state: "stopped", reply: false, actions: [{ id: "close", label: "Close task" }] };
  }
  const codex = s.agent === "codex" ? CODEX_NOTE : null;
  if (s.held) {
    return {
      ...item,
      kind: "held",
      title: `Next step held: ${s.verified?.verdict === "red" ? "tests red" : s.held.reason}`,
      detail: s.held.reason,
      state: "held",
      note: codex,
      failing: failingLines(s.verified?.outputTail),
      actions: [
        { id: "sendNext", label: "Send anyway", primary: true },
        { id: "dropNext", label: "Drop it" },
      ],
    };
  }
  if (s.verified?.verdict === "red" || s.evidence?.testsFailed > 0 || s.stopReason === "error") {
    return {
      ...item,
      kind: "red",
      title: s.stopReason === "error" ? `${s.name}: the turn ended with an error` : `${s.name}: tests red`,
      detail: s.attention.reason,
      state: "red",
      note: codex,
      failing: failingLines(s.verified?.outputTail),
      actions: [{ id: "seen", label: "Mark read" }],
    };
  }
  if (s.worktree && s.verified?.verdict === "green") {
    return {
      ...item,
      kind: "ready",
      title: `${s.name} is ready to merge`,
      detail: s.lastReply,
      state: "ready",
      actions: [
        { id: "merge", label: "Merge as one commit", primary: true, risky: true },
        { id: "seen", label: "Not yet" },
      ],
    };
  }
  return {
    ...item,
    kind: "review",
    title: `${s.name} finished`,
    detail: s.lastReply,
    state: s.attention.tier === 0 ? "needs" : "review",
    actions: [{ id: "seen", label: "Mark read", primary: true }],
  };
}

/** The question's first sentence, short enough for a heading. */
const firstLine = (text) => {
  const line = String(text ?? "").split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
  const sentence = line.split(/(?<=[.?!])\s/)[0];
  return sentence.length > 90 ? `${sentence.slice(0, 89).replace(/\s+\S*$/, "")}…` : sentence;
};

/** Whether approving `stepName` lets a merge step run (directly or further down). */
export function leadsToMerge(run, stepName) {
  const byName = new Map(run.steps.map((s) => [s.name, s]));
  const after = (name) => run.steps.filter((s) => (s.needs ?? []).includes(name));
  const seen = new Set();
  const stack = after(stepName);
  while (stack.length) {
    const s = stack.pop();
    if (seen.has(s.name)) continue;
    seen.add(s.name);
    if (s.kind === "merge" && byName.get(s.name)?.status === "pending") return true;
    stack.push(...after(s.name));
  }
  return false;
}

/** The workflow steps that ask the person, as queue items. */
export function runItems(run) {
  return run.waiting.map((w) => {
    const step = run.steps.find((s) => s.name === w.step);
    const risky = leadsToMerge(run, w.step);
    const name = run.title ?? run.workflow ?? "workflow";
    return {
      key: `run:${run.id}:${w.step}`,
      source: "run",
      id: run.id,
      name,
      agentLabel: "Workflow",
      step: w.step,
      attempt: step?.attempt?.id ?? 0,
      tier: 0,
      since: run.startedAt ?? run.createdAt,
      kind: "person",
      title: firstLine(w.ask) || `${name}: asks you`,
      meta: `${stepLine(placeOf(run, w.step))} · ${base(run.repo)}`,
      project: run.repo,
      detail: w.ask,
      state: "asks",
      chips: risky ? [{ text: "then it merges", tone: "plain" }] : [],
      reply: false,
      note: null,
      failing: [],
      queue: [],
      actions:
        w.answer === "text"
          ? [{ id: "runAnswer", label: "Send", primary: true, needsText: true }, { id: "runReject", label: "Reject" }]
          : [{ id: "runApprove", label: risky ? "Approve and merge" : "Approve", primary: true, risky }, { id: "runReject", label: "Reject" }],
    };
  });
}

/**
 * A repo's test command that waits for the person's OK, as a queue item
 * (test-trust.mjs). It shows the exact command and what it runs, and is
 * answered in the main window only, like a teammate's request: Run
 * (A) or Don't run (D). `previous` is set when an approved command changed.
 */
export function testCommandItem(p) {
  const where = p.dir ? ` in ${p.dir}` : "";
  const command = `${p.line}${where}`;
  const detail = [
    p.changed
      ? `The test command for ${base(p.repo)} changed since you approved one. It came from ${p.source ?? "the repo"}; an agent can edit those files, so check it before it runs on your machine.`
      : `Sochen Board runs your tests after each turn, outside any sandbox, as you. It has not run this command for ${base(p.repo)} yet, and will not until you say so.`,
    p.script ? `It runs:\n${p.script}` : null,
    p.previous ? `Approved before: ${p.previous.line}${p.previous.dir ? ` in ${p.previous.dir}` : ""}${p.previous.script ? `\n${p.previous.script}` : ""}` : null,
  ].filter(Boolean).join("\n\n");
  return {
    key: `testcmd:${askKey(p)}`,
    source: "testcmd",
    id: askKey(p),
    name: `Test command for ${base(p.repo)}`,
    tier: 0,
    since: p.since,
    kind: "testcmd",
    title: p.changed ? `The test command for ${base(p.repo)} changed` : `Run this test command for ${base(p.repo)}?`,
    meta: `${p.source ?? "the repo"} · ${base(p.repo)}`,
    agentLabel: "Sochen Board",
    project: p.repo,
    command,
    detail,
    state: "asks",
    chips: [{ text: "tests not run until you answer", tone: "plain" }],
    reply: false,
    note: null,
    failing: [],
    queue: [],
    actions: [
      { id: "testcmdRun", label: "Run it", primary: true },
      { id: "testcmdSkip", label: "Don't run" },
    ],
  };
}

/**
 * One action in a tab the person handed over, drawn by the board from what it measured. The page's words are quoted in
 * `command`; nothing a page draws can look like this. It is answered in the window only (never from the tray or a
 * notification), its buttons have no default focus and no shortcut (`guarded`), and a yes that comes before the
 * person could have read it is ignored in main.
 */
function handoverItem(f) {
  return {
    key: `browserform:${f.id}`,
    source: "browserform",
    id: f.id,
    name: f.title,
    tier: 0,
    since: f.since,
    kind: "browserform",
    title: f.title,
    meta: `${f.host} · a tab you handed over`,
    agentLabel: f.agent ?? "Agent",
    project: null,
    command: f.command,
    detail: "This tab holds your signed-in account on this site. Nothing is done until you answer, and the request is dropped if you do not answer in a few minutes. Read the exact text above: it is what will happen.",
    state: "allow?",
    chips: [{ text: "nothing done until you answer", tone: "plain" }, ...(f.flags?.length ? [{ text: "look twice", tone: "warn" }] : [])],
    reply: false,
    note: null,
    failing: [],
    queue: [],
    guarded: true,
    actions: [
      { id: "formDeny", label: "Don't allow" },
      { id: "formSend", label: "Allow this once" },
    ],
  };
}

/**
 * Something an agent's browser holds for the person: a form its page wants to send to a public site, or a first visit to a
 * site that is new for the task. Nothing is sent or loaded until the person says. Built by the board, from what the page
 * is about to do; no agent-written text is in it.
 */
export function browserFormItem(f) {
  if (f.handover) return handoverItem(f);
  const nav = f.kind === "navigate";
  return {
    key: `browserform:${f.id}`,
    source: "browserform",
    id: f.id,
    name: nav ? `Open ${f.host}` : `Form to ${f.host}`,
    tier: 0,
    since: f.since,
    kind: "browserform",
    title: f.title,
    meta: `${f.host} · an agent's browser`,
    agentLabel: f.agent ?? "Agent",
    project: null,
    command: f.command,
    detail: nav
      ? "Nothing has been loaded. The tab waits, and the request is dropped if you do not answer in a few minutes. Yes opens this one site (its exact address, scheme and port) for this task until the task ends; a link or redirect to any other site asks again. This browser holds no sign-ins, so the site sees an anonymous visitor from your computer's address."
      : "Nothing has been sent. The page is waiting, and the form is dropped if you do not answer in a few minutes. Passwords and anything named like a secret are not shown. This browser holds no sign-ins, so what is sent is anonymous: what you see here, and your computer's address.",
    state: nav ? "open?" : "send?",
    chips: [{ text: nav ? "nothing loaded until you answer" : "nothing sent until you answer", tone: "plain" }],
    reply: false,
    note: null,
    failing: [],
    queue: [],
    // A task that holds handed-over text: no shortcut answers it, and a yes before it could be read is ignored.
    ...(f.once ? { guarded: true } : {}),
    actions: [
      { id: "formDeny", label: nav ? "Don't open it" : "Don't send" },
      { id: "formSend", label: nav ? "Open it" : "Send it" },
    ],
  };
}

/** A task that waits on the person in the store, but is no longer running. */
export function storedItem(row) {
  return {
    key: `stored:${row.id}`,
    source: "stored",
    id: row.id,
    name: row.title,
    tier: row.tier,
    since: row.since,
    kind: "stored",
    title: row.title,
    meta: `${row.agent ?? "Agent"} · ${base(row.project)} · not running now`,
    agentLabel: row.agent ?? "Agent",
    project: row.project,
    detail: row.reason,
    state: row.tier === 0 ? "needs" : "review",
    chips: [],
    reply: false,
    note: "This task ended when Sochen Board last closed. Its thread and diff are kept; start a new task to carry on.",
    failing: [],
    queue: [],
    actions: [{ id: "dismiss", label: "Dismiss", primary: true }],
  };
}

/** Everything that waits on the person, in order. */
export function needsQueue({ sessions = [], runs = [], stored = [] }) {
  const live = new Set(sessions.map((s) => s.id));
  const items = [
    ...sessions.map(taskItem).filter(Boolean),
    ...sessions.map(switchItem).filter(Boolean),
    ...runs.filter((r) => r.status === "running" || r.status === "queued").flatMap(runItems),
    // A run's id is in the store too (its steps append events under it).
    ...stored.filter((r) => !live.has(r.id) && !runs.some((run) => run.id === r.id)).map(storedItem),
  ];
  return items.sort((a, b) => a.tier - b.tier || String(a.since ?? "").localeCompare(String(b.since ?? "")));
}

/**
 * What a window is sent of the queue: its top `limit` items and how many
 * there are in all; the page asks for the rest when it shows them. Only
 * windows get the cut list: Slack, the tray and notifications see every item.
 */
export function boundNeeds(needs, limit = 50) {
  return { items: needs.slice(0, limit), total: needs.length };
}

/**
 * What the merge confirmation says first when the task's tests are not
 * green: merging stays possible (the person may know better), but never
 * without being told. Null when the last run was green.
 */
export function mergeWarning(verified) {
  const reason = verified?.reason ? ` (${String(verified.reason).slice(0, 160)})` : "";
  if (verified?.verdict === "green") return null;
  if (verified?.verdict === "red") return `The last test run was red${reason}. Merging puts failing code into your branch.`;
  if (verified) return `The last test run was unclear${reason}: it did not show the tests passing.`;
  return "No test run has checked this task, so nothing shows that it works.";
}

/**
 * What deserves an interruption, and what waits for the panel.
 *
 * Only "your move" interrupts: an agent asking permission or a question,
 * a next step held, tests red, an agent that stopped, a workflow asking
 * you. Everything else (a turn finished green, a reply to read) goes into
 * the digest the panel shows. Quiet hours and muted projects move even
 * "your move" into the digest, and nothing is ever told twice: every
 * item has a key, and a key the store has seen is skipped, across
 * restarts too.
 *
 * Pure functions plus a small gate with its dependencies injected, so it
 * is tested without Electron.
 */

/**
 * The item a session snapshot amounts to, or null when nothing changed
 * that the person would want to hear about.
 * @returns {null | { key: string, kind: "ask" | "question" | "held" | "red" | "stopped" | "ready" | "finished", yourMove: boolean, taskId: string, project: string | null, title: string, body: string }}
 */
export function itemOf(s) {
  if (!s) return null;
  const who = `${s.agentLabel} · ${s.name}`;
  const project = s.repo ?? s.worktree?.repo ?? s.cwd ?? null;
  const base = { taskId: s.id, project };
  if (s.status === "blocked" && s.pendingPermission) {
    const p = s.pendingPermission;
    const question = p.answer === "text";
    return {
      ...base,
      key: `ask:${s.id}:${p.requestId}`,
      kind: question ? "question" : "ask",
      yourMove: true,
      title: question ? `${who} asks` : `${who} needs you`,
      body: p.toolCall?.title ?? (question ? "A question for you" : "Permission requested"),
    };
  }
  if (s.status === "error" || s.status === "exited") {
    return { ...base, key: `end:${s.id}:${s.status}`, kind: "stopped", yourMove: true, title: `${who} stopped`, body: s.error ?? "The agent exited." };
  }
  if (s.status !== "done") return null;
  // A turn its agent's usage limit cut short is told once, for the agent (limitItemOf), not once per task.
  if (s.held?.limit && s.held.kind !== "cap") return null;
  if (s.stopReason === "error" && s.limit?.kind === "limit") return null;
  const turn = `${s.id}:${s.turns}`;
  if (s.held) return { ...base, key: `held:${turn}`, kind: "held", yourMove: true, title: `${who}: next step held`, body: s.held.reason };
  const v = s.verified;
  const counts = v?.counts ? ` ${v.counts.passed}/${v.counts.total}` : "";
  if (v?.verdict === "red" || s.evidence?.testsFailed > 0 || s.stopReason === "error") {
    const body = v?.verdict === "red" ? `Tests red${counts}, checked by Sochen Board.` : s.stopReason === "error" ? "The turn ended with an error." : "The agent's own test run failed.";
    return { ...base, key: `red:${turn}`, kind: "red", yourMove: true, title: `${who}: your move`, body };
  }
  if (s.worktree && v?.verdict === "green") {
    return { ...base, key: `done:${turn}`, kind: "ready", yourMove: false, title: `${who} is ready to merge`, body: `Tests green${counts}, checked by Sochen Board.` };
  }
  const body = v?.verdict === "green" ? `Tests green${counts}, checked by Sochen Board.` : v ? `Tests unclear: ${v.reason}.` : "Turn finished.";
  return { ...base, key: `done:${turn}`, kind: "finished", yourMove: false, title: `${who} finished`, body };
}

/** A workflow step waiting on the person, as an item. */
export function runItemOf(run, waiting) {
  return {
    key: `person:${run.id}:${waiting.step}:${waiting.attempt ?? 0}`,
    kind: "person",
    yourMove: true,
    taskId: null,
    runId: run.id,
    step: waiting.step,
    project: run.repo,
    title: `Workflow · ${run.title ?? run.workflow ?? "a run"} asks you`,
    body: waiting.ask,
  };
}

/**
 * An agent's usage limit, as an item: `hit` when it reached one (as the
 * agent reported it), `reset` when the pause it caused ended. Each hit and
 * each reset is told once; quiet hours and muted notifications move them
 * to the digest like anything else. Both open Agents and settings.
 */
export function limitItemOf({ type, agent, label, resetsAt = null, at, when = (iso) => iso }) {
  const base = { taskId: null, project: null, route: "accounts", agent };
  if (type === "hit") {
    return {
      ...base,
      key: `limit:${agent}:${resetsAt ?? at}`,
      kind: "limit",
      yourMove: true,
      title: `${label} reached its usage limit`,
      body: resetsAt
        ? `It resets at ${when(resetsAt)}, as ${label} reports it. Its Then… steps, workflow steps and factory stations wait until then.`
        : `${label} did not say when it resets. Its Then… steps, workflow steps and factory stations wait until you choose Resume now in Agents and settings.`,
    };
  }
  return {
    ...base,
    key: `limit-reset:${agent}:${resetsAt ?? at}`,
    kind: "limit-reset",
    yourMove: true,
    title: `${label}'s limit has reset`,
    body: "Work that waited for it goes on now.",
  };
}

const minutesOf = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

/** Whether `date` (local time) falls in the quiet hours; a span may cross midnight. */
export function inQuietHours(quiet, date = new Date()) {
  if (!quiet?.on) return false;
  const from = minutesOf(quiet.from);
  const to = minutesOf(quiet.to);
  if (from === null || to === null || from === to) return false;
  const now = date.getHours() * 60 + date.getMinutes();
  return from < to ? now >= from && now < to : now >= from || now < to;
}

const norm = (p) => String(p ?? "").replace(/[\\/]+$/, "").toLowerCase();

/** Whether the item's project is muted (the project, or a folder inside it). */
export function isMuted(muted = [], project) {
  if (!project) return false;
  const p = norm(project);
  return muted.some((m) => {
    const root = norm(m);
    return root && (p === root || p.startsWith(`${root}/`) || p.startsWith(`${root}\\`));
  });
}

/**
 * Decide each item once: "toast" (interrupt now), "digest" (the panel),
 * or "skip" (already told, or not worth either).
 */
export class NotificationGate {
  constructor({ wasNotified, record, getSettings, now = () => new Date(), digestLimit = 40 }) {
    this.wasNotified = wasNotified;
    this.record = record;
    this.getSettings = getSettings;
    this.now = now;
    this.digestLimit = digestLimit;
    this.digest = [];
    this.told = new Set(); // this run's, in case the store cannot write
  }

  decide(item) {
    if (!item?.key) return "skip";
    if (this.told.has(item.key) || this.wasNotified(item.key)) return "skip";
    this.told.add(item.key);
    try {
      this.record(item.key);
    } catch {
      // the in-memory set still stops a repeat in this run
    }
    const s = this.getSettings();
    const interrupt = item.yourMove && s.notify !== false && !inQuietHours(s.quietHours, this.now()) && !isMuted(s.mutedProjects, item.project);
    if (interrupt) return "toast";
    this.digest = [{ ...item, at: this.now().toISOString() }, ...this.digest].slice(0, this.digestLimit);
    return "digest";
  }

  /** Drop digest items about a task or run the person has since dealt with. */
  forget(predicate) {
    this.digest = this.digest.filter((d) => !predicate(d));
  }

  clear() {
    this.digest = [];
  }
}

/**
 * The argv for `notify-send` with libnotify actions, when that is how
 * Linux shows an item with buttons. `--wait` keeps it running until a
 * button or the notification is clicked; it prints the action's key.
 */
export function notifySendArgs({ title, body, actions = [], icon = null, appName = "Sochen Board" }) {
  return [
    `--app-name=${appName}`,
    ...(icon ? [`--icon=${icon}`] : []),
    "--urgency=normal",
    ...actions.map((a) => `--action=${a.key}=${a.label}`),
    "--action=default=Open",
    "--wait",
    "--",
    String(title),
    String(body ?? ""),
  ];
}

/**
 * Why a notification could not be shown, for the log. Electron passes a
 * string, often empty when no notification service (daemon) is running.
 */
export function notifyFailure(error) {
  const text = String(error?.message ?? error ?? "").replace(/\s+/g, " ").trim();
  return text || "no notification service is running";
}

/**
 * A logger for notification failures that says each reason once: without
 * a notification service every notification fails the same way, and the
 * items wait in the tray's digest anyway.
 */
export function failureLog(log) {
  const said = new Set();
  return (error) => {
    const reason = notifyFailure(error);
    if (said.has(reason)) return;
    said.add(reason);
    log(`notification not shown: ${reason}; your move still waits in the tray and Needs you`);
  };
}

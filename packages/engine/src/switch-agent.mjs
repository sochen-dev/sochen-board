/**
 * Moving a task to another agent: who may take it, in which mode, and when
 * the board says so. Pure functions of what the board already knows (the
 * task's snapshot, the plan limits' view, the app's agent list); nothing
 * here starts, stops or writes anything, and nothing moves a task on its
 * own: an offer is a sentence and a button, and the person clicks.
 *
 * Two offers, both about a usage limit the agent itself reported:
 *   out   the task's agent hit its limit: "<Agent> is out until <time> ·
 *         Continue with <other agent>"
 *   back  the limit has reset and the task is on the other agent:
 *         "<Agent> is back · Switch back"
 */
import { LIMIT_NAMES, vendorOf, whenText } from "./plan-limits.mjs";

/** How strict each mode is. A switch may keep a task's mode or tighten it, never loosen it. */
export const RANK = { "read-only": 0, ask: 1, edits: 2 };

/** Codex cannot stop to ask: its "ask" is the sandbox it works in (drivers/codex-exec.mjs). */
export const NO_ASK_NOTE = "Codex doesn't ask before editing; it works inside its sandbox.";

const MODE_LABEL = {
  ask: "Ask before edits",
  edits: "Edits in its worktree",
  "read-only": "Read-only",
};

/** Whether `agent` is limited now: it hit a limit whose reset has not come (or never said when). */
export function limitedNow(limits, agent, now = Date.now()) {
  const hit = limits?.[agent]?.hit;
  if (!hit) return false;
  return !hit.resetsAt || Date.parse(hit.resetsAt) > now;
}

/**
 * The modes the target may take for a task now in `current`: the ones its
 * driver can keep that are not looser than the task's. `modes` are the mode
 * ids the target offers (the app's agent list). For Codex, whose headless
 * run cannot ask, a task that was "ask" may still go on in its sandbox, but
 * only as an option that says so plainly (`noAsk`), next to read-only.
 *
 * @returns {{ id: string, label: string, note: string|null, noAsk: boolean, same: boolean }[]}
 */
export function permissionOptions({ current, driver, modes = [] }) {
  const have = RANK[current] ?? 1;
  const ids = new Set(modes);
  // Codex's sandbox stands in for "ask" only when the person is told so.
  if (driver === "codex-exec" && current === "ask") ids.add("ask");
  return [...ids]
    .filter((id) => RANK[id] !== undefined && RANK[id] <= have)
    .sort((a, b) => RANK[b] - RANK[a])
    .map((id) => {
      const noAsk = driver === "codex-exec" && id === "ask";
      return {
        id,
        label: noAsk ? "As it was, in Codex's sandbox" : MODE_LABEL[id] ?? id,
        note: noAsk ? NO_ASK_NOTE : id === "read-only" ? "It reads and answers, and edits nothing." : null,
        noAsk,
        same: id === current,
      };
    });
}

/**
 * Why `permission` may not be used for the target, or null. The mode may
 * only stay or tighten; a task that was "ask" going to Codex needs the
 * person to have seen that Codex does not ask (`ack`).
 */
export function permissionRefusal({ current, permission, driver, modes = [], ack = false }) {
  const options = permissionOptions({ current, driver, modes });
  const chosen = options.find((o) => o.id === permission);
  if (!chosen) return `That mode is not open for this agent: the task is "${current}", and a switch never makes it looser.`;
  if (chosen.noAsk && !ack) return `${NO_ASK_NOTE} Say so first, or choose read-only.`;
  return null;
}

const usable = (a) => a.available && !a.assistant && a.use !== "interactive";

/**
 * The agents a task may move to: set up on this computer, able to run on
 * the task's behalf (not agents the person drives themselves), made by
 * another vendor than the task's agent unless `sameVendor`, and able to
 * keep the task's mode or a stricter one. Agents not at a limit come first.
 */
export function switchTargets({ task, catalog = [], limits = {}, now = Date.now(), sameVendor = false }) {
  const from = task.agent;
  return catalog
    .filter((a) => usable(a) && a.id !== from && (sameVendor || vendorOf(a.id) !== vendorOf(from)))
    .map((a) => ({
      id: a.id,
      label: a.label,
      driver: a.driver,
      limited: limitedNow(limits, a.id, now),
      options: permissionOptions({ current: task.permission, driver: a.driver, modes: (a.permissions ?? []).map((m) => m.id ?? m) }),
    }))
    .filter((a) => a.options.length)
    .sort((a, b) => Number(a.limited) - Number(b.limited));
}

const nameOf = (catalog, id, fallback) => catalog.find((a) => a.id === id)?.label ?? fallback ?? id;

/**
 * What the task shows about switching, or null. `dismissed`: offers the
 * person set aside (kept by the caller), as `back:<task>:<agent>`.
 *
 * @param {object} o
 * @param {object} o.task        the task's snapshot (id, agent, agentLabel, permission, switchedFrom, step, external, assistant)
 * @param {object[]} o.catalog   the app's agent list
 * @param {object} o.limits      PlanLimits.view()
 * @param {Set<string>} [o.dismissed]
 */
export function switchOffer({ task, catalog = [], limits = {}, now = Date.now(), dismissed = new Set() }) {
  // A workflow's step, a terminal session, a personal assistant: not tasks the person moves.
  if (!task || task.step || task.external || task.assistant) return null;
  if (task.status === "exited" || task.status === "error") return null;
  if (limitedNow(limits, task.agent, now)) {
    const hit = limits[task.agent].hit;
    const targets = switchTargets({ task, catalog, limits, now });
    if (!targets.length) return null;
    const until = hit.resetsAt ?? null;
    const name = hit.window ? LIMIT_NAMES[hit.window] ?? "usage limit" : "usage limit";
    const first = targets[0];
    const out = until ? `${task.agentLabel} is out until ${whenText(until, now)}` : `${task.agentLabel} reached its ${name} and did not say when it resets`;
    return {
      kind: "out",
      from: { id: task.agent, label: task.agentLabel },
      until,
      window: hit.window ?? null,
      to: first.id,
      choices: targets.map((t) => ({ id: t.id, label: t.label, limited: t.limited })),
      text: `${out} · Continue with ${first.label}`,
    };
  }
  const was = task.switchedFrom;
  if (was?.limit && was.agent !== task.agent && !limitedNow(limits, was.agent, now) && !dismissed.has(`back:${task.id}:${was.agent}`)) {
    const info = catalog.find((a) => a.id === was.agent);
    if (!info || !usable(info)) return null;
    const options = permissionOptions({ current: task.permission, driver: info.driver, modes: (info.permissions ?? []).map((m) => m.id ?? m) });
    if (!options.length) return null;
    const label = nameOf(catalog, was.agent, was.label);
    return {
      kind: "back",
      from: { id: task.agent, label: task.agentLabel },
      to: was.agent,
      choices: [{ id: was.agent, label, limited: false }],
      text: `${label} is back · Switch back`,
    };
  }
  return null;
}

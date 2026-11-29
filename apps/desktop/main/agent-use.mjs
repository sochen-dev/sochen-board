/**
 * Which agent the app may start when the person is not the one typing:
 * a teammate's request, or a second agent reviewing a task. Only agents
 * whose policy is "any" (agent-policy.mjs) qualify; the fleet refuses the
 * rest again at launch, so these are the friendly first answer, not the
 * only one.
 *
 * `catalog` is the app's agent list (fleetAgentCatalog plus permissions):
 * `{ id, label, available, assistant, use, why }`.
 */

/** Interactive agents say so, with the reason, wherever they are offered. */
export const onlyYou = (a) => a?.use === "interactive";

/**
 * The agent that runs a teammate's request: the person's default when it
 * may take work from someone else, else the first ready one that may.
 * Returns `{ agent, reason }`; `agent` is null, with the reason, when none may.
 */
export function requestAgent(catalog, preferred) {
  const ready = catalog.filter((a) => a.available && !a.assistant);
  const mine = ready.find((a) => a.id === preferred);
  if (mine && !onlyYou(mine)) return { agent: mine, reason: null };
  const other = ready.find((a) => !onlyYou(a));
  if (other) return { agent: other, reason: null };
  if (mine) return { agent: null, reason: `${mine.label} runs only when you drive it, so it cannot take a teammate's request. ${mine.why}` };
  return { agent: null, reason: "No agent that may take a teammate's request is set up on this computer." };
}

/** Why `agent` may not review a task done by `taskAgent`, or null when it may. */
export function reviewRefusal(catalog, agent, taskAgent) {
  const family = (id) => String(id).replace(/-acp$/, "");
  if (family(agent) === family(taskAgent)) return "pick a different agent from the one that did the work";
  const info = catalog.find((a) => a.id === agent);
  if (!info?.available) return "that agent is not set up on this computer";
  if (onlyYou(info)) return `${info.label} runs only when you drive it, so it cannot review another agent's work. ${info.why}`;
  return null;
}

/**
 * An earlier task the person may carry on by hand: one whose agent runs
 * only when they drive it is never resumed on its own after a restart, so
 * the list offers "Continue" instead. The store keeps the agent's label.
 */
export function continueWith(catalog, label) {
  const found = catalog.find((a) => a.label === label);
  return found && onlyYou(found) ? found.id : null;
}

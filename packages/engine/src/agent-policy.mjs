/**
 * Which agents may run on their own.
 *
 * Some agents, on a personal plan, may be used only by the person at the
 * keyboard: not inside automated loops, not on a schedule, and not with
 * another AI handing them work. The same agent signed in with an API key
 * (pay per use) usually may. Each agent's rule is its entry's `policy` in
 * the agent registry (agents/registry.mjs), so when a vendor's terms
 * change, so does one entry there.
 *
 *   use "any"           workflows, factories, queued Then… steps, reviews,
 *                       handoffs, teammates' requests and messages from
 *                       other agents may start or prompt it
 *   use "interactive"   only a task the person starts from New task, and
 *                       every prompt the person types themselves
 *
 * `plan` is the use on the person's own plan login, `apiKey` once it is
 * signed in with an API key and `enterprise` with an enterprise account:
 * `manualApiKey` entries let the person say so (a setting), the others are
 * told by the app reading the agent's own config or environment
 * (main/sign-in.mjs in the desktop app). When unsure, the plan rule holds.
 */

import { ANY, INTERACTIVE, REGISTRY, agentEntry } from "./agents/registry.mjs";

export { ANY, INTERACTIVE };

/**
 * By fleet agent id, in the shape this table has always had, derived from
 * each registry entry's `policy`. Every agent the app offers has a row.
 */
export const AGENT_POLICY = Object.fromEntries(
  REGISTRY.map((e) => {
    const p = e.policy;
    const keyed = p.plan === null ? null : p.apiKey;
    const row = { use: p.plan ?? p.apiKey, billing: p.billing, why: p.why };
    if (p.note) row.note = p.note;
    if (keyed && keyed !== row.use) {
      row.withKey = keyed;
      if (p.keyBilling) row.keyBilling = p.keyBilling;
      if (p.keyWhy) row.keyWhy = p.keyWhy;
    }
    if (e.detect?.settingsFile) row.detected = true;
    if (e.manualApiKey) row.keyChoice = true;
    if (e.apiKeyEnv.length) row.keyEnv = e.apiKeyEnv[0];
    return [e.id, row];
  }),
);

/** A command the person named themselves: allowed, and theirs to answer for. */
export const CUSTOM_POLICY = {
  use: ANY,
  billing: "Whatever that command signs in with",
  why: "A command you named yourself. Whether its terms allow automated use is your responsibility.",
  custom: true,
};

/**
 * The rule for `agent` as it is signed in now. `signIn` is "plan" unless
 * the app knows better; an API key or enterprise account counts only for
 * agents whose registry entry says it changes anything. An agent with no
 * plan login at all (an API-key adapter, a harness on your own keys) is
 * always in API-key mode.
 */
export function policyFor(agent, { signIn = "plan" } = {}) {
  const entry = agentEntry(agent);
  if (!entry) return CUSTOM_POLICY;
  const p = entry.policy;
  const mode = p.plan === null ? "api-key" : signIn;
  const keyedUse = mode === "api-key" ? p.apiKey : mode === "enterprise" ? (p.enterprise ?? null) : null;
  const keyed = keyedUse !== null && keyedUse !== undefined;
  return {
    use: keyed ? keyedUse : p.plan,
    billing: keyed ? (p.keyBilling ?? p.billing) : p.billing,
    why: keyed ? (p.keyWhy ?? p.why) : p.why,
    note: p.note ?? null,
    signIn: keyed ? mode : "plan",
    // Runs on the person's personal plan: automation defaults to one at a time.
    onPlan: !keyed && p.plan !== null,
    // The person may say "I sign in with an API key" for this one.
    keyChoice: Boolean(entry.manualApiKey),
    // The app reads how it is signed in, rather than asking.
    detected: Boolean(entry.detect?.settingsFile),
    // Its own key variables, passed only in API-key mode.
    passEnv: keyed && mode === "api-key" ? [...entry.apiKeyEnv] : [],
  };
}

/** True when automation (anything but the person typing) may start or prompt it. */
export const runsOnItsOwn = (agent, options) => policyFor(agent, options).use === ANY;

/**
 * Who is starting or prompting an agent. Only "person" may drive an
 * interactive one; an unnamed caller counts as automation, so a new
 * launch path that forgets to say is refused rather than let through.
 */
export const STARTED_BY = {
  person: "you",
  workflow: "a workflow step",
  factory: "a factory station",
  schedule: "a scheduled run",
  queue: "a queued Then… step",
  review: "a second-agent review",
  handoff: "a handoff from another agent",
  message: "a message from another agent",
  helper: "a helper started by another agent",
  teammate: "a teammate's request",
  restart: "an automatic retry or restart",
};

export class AgentUseError extends Error {
  constructor(message, { agent, by }) {
    super(message);
    this.name = "AgentUseError";
    this.agent = agent;
    this.by = by;
  }
}

/** Why `by` may not start `agent`, or null when it may. */
export function useRefusal(agent, by, { label = null, policy = policyFor(agent) } = {}) {
  if (policy.use === ANY || by === "person") return null;
  const who = STARTED_BY[by] ?? "an automated start";
  return `${label ?? agent} runs only when you drive it, so ${who} cannot start or prompt it. ${policy.why}`;
}

/**
 * Which agents may run on their own.
 *
 * Some agents, on a personal plan, may be used only by the person at the
 * keyboard: not inside automated loops, not on a schedule, and not with
 * another AI handing them work. The same agent signed in with an API key
 * (pay per use) usually may. Each agent's rule is one row of the table
 * below, so when a vendor's terms change, so does one line here.
 *
 *   use "any"           workflows, factories, queued Then… steps, reviews,
 *                       handoffs and teammates' requests may start it
 *   use "interactive"   only a task the person starts from New task, and
 *                       every prompt the person types themselves
 *
 * A row's `use` is for the person's own plan login. `withKey` is the use
 * once it is signed in with an API key: `keyChoice` rows let the person
 * say so (a setting), `detected` rows are told by the app reading the
 * agent's own config (main/sign-in.mjs). When unsure, the plan row holds.
 */

export const ANY = "any";
export const INTERACTIVE = "interactive";

const OWN_LOGIN = "Its own CLI on your own login; its maker documents running it in scripts and automation.";
const OWN_KEYS = "Use it with your own API keys, never with another app's subscription login.";
const ADAPTER = "An adapter for API keys; pay-per-use keys may run in workflows and queues.";
const SAFER_WITH_KEY = "For heavy automation, an API key is safer.";
const UNCLEAR = "Its plan terms say nothing clear about automated use, so on a plan login it runs only when you drive it. Signed in with an API key, it may run on its own.";
const KEY_WHY = "Signed in with an API key, pay per use: it may run in workflows and queues.";

/** By fleet agent id. Every agent the app offers has a row here. */
export const AGENT_POLICY = {
  claude: { use: ANY, billing: "Your subscription", why: OWN_LOGIN, note: SAFER_WITH_KEY },
  codex: { use: ANY, billing: "Your subscription", why: OWN_LOGIN, note: SAFER_WITH_KEY },
  "claude-acp": { use: ANY, billing: "API key, pay per use", why: ADAPTER },
  "codex-acp": { use: ANY, billing: "API key, pay per use", why: ADAPTER },
  antigravity: {
    use: INTERACTIVE,
    billing: "Your Google plan",
    why: "On a personal Google plan it is for you to use yourself: not in automated runs, on a schedule, or with another AI handing it work.",
    withKey: ANY,
    detected: true,
    keyBilling: "Gemini API key, pay per use",
    keyWhy: "Signed in with a Gemini API key or an enterprise account: it may run in workflows and queues.",
    // The one key it is given, and only in API-key mode (see acpEnv).
    keyEnv: "GEMINI_API_KEY",
  },
  copilot: { use: ANY, billing: "Your Copilot plan", why: OWN_LOGIN },
  cursor: { use: ANY, billing: "Your Cursor plan", why: OWN_LOGIN },
  kiro: { use: ANY, billing: "Your Kiro plan", why: OWN_LOGIN },
  cline: { use: ANY, billing: "Your own API keys", why: OWN_KEYS },
  qwen: { use: INTERACTIVE, billing: "Your Qwen plan", why: UNCLEAR, withKey: ANY, keyChoice: true, keyBilling: "API key, pay per use", keyWhy: KEY_WHY },
  kimi: { use: INTERACTIVE, billing: "Your Kimi plan", why: UNCLEAR, withKey: ANY, keyChoice: true, keyBilling: "API key, pay per use", keyWhy: KEY_WHY },
  vibe: { use: INTERACTIVE, billing: "Your Mistral plan", why: UNCLEAR, withKey: ANY, keyChoice: true, keyBilling: "API key, pay per use", keyWhy: KEY_WHY },
  opencode: { use: ANY, billing: "Your own API keys", why: OWN_KEYS },
  goose: { use: ANY, billing: "Your own API keys", why: OWN_KEYS },
  hermes: { use: ANY, billing: "Your own API keys", why: OWN_KEYS },
  openclaw: { use: ANY, billing: "Your own API keys", why: OWN_KEYS },
};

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
 * rows that say it changes anything.
 */
export function policyFor(agent, { signIn = "plan" } = {}) {
  if (!Object.hasOwn(AGENT_POLICY, agent)) return CUSTOM_POLICY;
  const row = AGENT_POLICY[agent];
  const keyed = row.withKey && (signIn === "api-key" || (row.detected && signIn === "enterprise"));
  return {
    use: keyed ? row.withKey : row.use,
    billing: keyed ? (row.keyBilling ?? row.billing) : row.billing,
    why: keyed ? (row.keyWhy ?? row.why) : row.why,
    note: row.note ?? null,
    signIn: keyed ? signIn : "plan",
    // The person may say "I sign in with an API key" for this one.
    keyChoice: Boolean(row.keyChoice),
    // The app reads how it is signed in, rather than asking.
    detected: Boolean(row.detected),
    // Environment variables it may receive, only in API-key mode.
    passEnv: keyed && signIn === "api-key" && row.keyEnv ? [row.keyEnv] : [],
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

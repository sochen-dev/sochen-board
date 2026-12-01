/**
 * How each agent is signed in, as far as this computer says, for its
 * automation policy (agent-policy.mjs in the engine). The rules come from
 * each agent's entry in the agent registry (`detect`, `manualApiKey`):
 *
 *   no plan login   an API-key adapter, or a harness on your own keys:
 *                   always "api-key"
 *   env             one of its own key variables is set
 *   settings file   a setting in the agent's own file, read only, and for
 *                   Antigravity the key set too: `"modelProvider": "gemini"`
 *                   in its settings.json *and* GEMINI_API_KEY (its docs say
 *                   the key alone does nothing); `AGY_ADC_AUTH=true` is an
 *                   enterprise account
 *   manual tick     where the app cannot tell (Qwen, Kimi, Mistral Vibe, Grok):
 *                   the person's own setting, "I sign in to this agent
 *                   with an API key (pay per use)"
 *
 * Only whether a key is set is looked at, never its value, and nothing is
 * logged. Anything unreadable or unclear is "plan", the stricter rule. It
 * is read again on every call, so a change in the agent's own settings
 * counts at the next launch, not at the next restart.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { policyFor } from "@sochen/engine/agent-policy.mjs";
import { agentEntry, keysSet } from "@sochen/engine/agents/registry.mjs";

const readText = (file) => readFileSync(file, "utf8");
const valueOf = (env, name) => {
  const hit = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return hit === undefined ? "" : String(env[hit] ?? "").trim();
};

/** An agent's own settings file, from its registry entry. Read only, never written. */
export const settingsFileOf = (entry, home = homedir()) => join(home, ...entry.detect.settingsFile.path);

/** Antigravity CLI's own settings file. */
export const antigravitySettingsFile = (home = homedir()) => settingsFileOf(agentEntry("antigravity"), home);

/** "plan", "api-key" or "enterprise", as the entry's `detect` rules read this computer. */
export function detectSignIn(entry, { env = process.env, home = homedir(), read = readText } = {}) {
  const d = entry.detect;
  if (!d) return "plan";
  if (d.enterpriseEnv && valueOf(env, d.enterpriseEnv.name).toLowerCase() === d.enterpriseEnv.value) return "enterprise";
  if (d.settingsFile) {
    let settings = null;
    try {
      settings = JSON.parse(read(settingsFileOf(entry, home)));
    } catch {
      return "plan";
    }
    const chosen = settings?.[d.settingsFile.key] === d.settingsFile.value;
    return chosen && (!d.settingsFile.withKey || keysSet(entry, env).length > 0) ? "api-key" : "plan";
  }
  if (d.env && keysSet(entry, env).length > 0) return "api-key";
  return "plan";
}

export const antigravitySignIn = (options = {}) => detectSignIn(agentEntry("antigravity"), options);

/** "plan", "api-key" or "enterprise" for one agent. `apiKeyAgents` is the person's setting. */
export function signInOf(id, { apiKeyAgents = [], ...detect } = {}) {
  const entry = agentEntry(id);
  if (!entry) return "plan";
  if (entry.policy.plan === null) return "api-key";
  const found = detectSignIn(entry, detect);
  if (found !== "plan") return found;
  if (entry.manualApiKey && apiKeyAgents.includes(id)) return "api-key";
  return "plan";
}

/** The policy function the fleet, the orchestrator and the pages share. */
export function policyNow(options = () => ({})) {
  return (id) => policyFor(id, { signIn: signInOf(id, options()) });
}

/** The setting as the page sends it, kept to agents that offer the choice. */
export function cleanApiKeyAgents(list) {
  const ids = Array.isArray(list) ? list.filter((id) => typeof id === "string") : [];
  return [...new Set(ids.filter((id) => agentEntry(id)?.manualApiKey))];
}

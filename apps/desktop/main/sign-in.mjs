/**
 * How each agent is signed in, as far as this computer says, for its
 * automation policy (agent-policy.mjs in the engine).
 *
 *   Antigravity   read from its own files: API-key mode is
 *                 `"modelProvider": "gemini"` in its settings.json *and*
 *                 GEMINI_API_KEY set for the app; `AGY_ADC_AUTH=true` is an
 *                 enterprise account. Only whether the key is set is
 *                 looked at, never its value, and nothing is logged.
 *   Qwen, Kimi,   the person's own setting: "I sign in to this agent with
 *   Mistral Vibe  an API key (pay per use)".
 *
 * Anything unreadable or unclear is "plan", the stricter rule. It is read
 * again on every call, so a change in the agent's own settings counts at
 * the next launch, not at the next restart.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENT_POLICY, policyFor } from "@sochen/engine/agent-policy.mjs";

/** Antigravity CLI's own settings file. Read only, never written. */
export const antigravitySettingsFile = (home = homedir()) => join(home, ".gemini", "antigravity-cli", "settings.json");

const isSet = (env, name) => Object.entries(env).some(([k, v]) => k.toUpperCase() === name && String(v ?? "").trim() !== "");

export function antigravitySignIn({ env = process.env, home = homedir(), read = (file) => readFileSync(file, "utf8") } = {}) {
  if (String(env.AGY_ADC_AUTH ?? "").trim().toLowerCase() === "true") return "enterprise";
  let settings = null;
  try {
    settings = JSON.parse(read(antigravitySettingsFile(home)));
  } catch {
    return "plan";
  }
  return settings?.modelProvider === "gemini" && isSet(env, "GEMINI_API_KEY") ? "api-key" : "plan";
}

const DETECTORS = { antigravity: antigravitySignIn };

/** "plan", "api-key" or "enterprise" for one agent. `apiKeyAgents` is the person's setting. */
export function signInOf(id, { apiKeyAgents = [], ...detect } = {}) {
  const row = AGENT_POLICY[id];
  if (!row) return "plan";
  if (row.detected) return DETECTORS[id]?.(detect) ?? "plan";
  if (row.keyChoice && apiKeyAgents.includes(id)) return "api-key";
  return "plan";
}

/** The policy function the fleet, the orchestrator and the pages share. */
export function policyNow(options = () => ({})) {
  return (id) => policyFor(id, { signIn: signInOf(id, options()) });
}

/** The setting as the page sends it, kept to agents that offer the choice. */
export function cleanApiKeyAgents(list) {
  const ids = Array.isArray(list) ? list.filter((id) => typeof id === "string") : [];
  return [...new Set(ids.filter((id) => AGENT_POLICY[id]?.keyChoice))];
}

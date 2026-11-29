/**
 * How an agent is signed in decides whether it may run on its own:
 * Antigravity is read from its own settings (API-key mode needs both the
 * setting and the key, whose value is never read), Qwen, Kimi and Mistral
 * Vibe take the person's word, and anything unclear is a personal plan.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { antigravitySettingsFile, antigravitySignIn, cleanApiKeyAgents, policyNow, signInOf } from "../main/sign-in.mjs";

const HOME = join("home", "you");
const files = (map) => (file) => {
  if (Object.hasOwn(map, file)) return map[file];
  throw Object.assign(new Error("no such file"), { code: "ENOENT" });
};
const keyMode = files({ [antigravitySettingsFile(HOME)]: JSON.stringify({ modelProvider: "gemini" }) });

test("Antigravity on its own Google sign-in is a personal plan", () => {
  assert.equal(antigravitySignIn({ env: {}, home: HOME, read: files({}) }), "plan");
  assert.equal(antigravitySignIn({ env: { GEMINI_API_KEY: "not-a-real-value" }, home: HOME, read: files({}) }), "plan", "the key alone does nothing, as its docs say");
});

test("Antigravity in API-key mode needs the setting and the key both", () => {
  assert.equal(antigravitySignIn({ env: { GEMINI_API_KEY: "not-a-real-value" }, home: HOME, read: keyMode }), "api-key");
  assert.equal(antigravitySignIn({ env: {}, home: HOME, read: keyMode }), "plan");
  assert.equal(antigravitySignIn({ env: { GEMINI_API_KEY: "  " }, home: HOME, read: keyMode }), "plan");
});

test("an enterprise account counts; a broken settings file is a plan", () => {
  assert.equal(antigravitySignIn({ env: { AGY_ADC_AUTH: "true" }, home: HOME, read: files({}) }), "enterprise");
  assert.equal(antigravitySignIn({ env: { GEMINI_API_KEY: "not-a-real-value" }, home: HOME, read: files({ [antigravitySettingsFile(HOME)]: "{ not json" }) }), "plan");
});

test("the API-key tick counts only for agents that offer it", () => {
  assert.equal(signInOf("qwen", { apiKeyAgents: ["qwen"] }), "api-key");
  assert.equal(signInOf("kimi", { apiKeyAgents: [] }), "plan");
  // Antigravity is read, never ticked.
  assert.equal(signInOf("antigravity", { apiKeyAgents: ["antigravity"], env: {}, home: HOME, read: files({}) }), "plan");
  assert.equal(signInOf("node my-agent.mjs", { apiKeyAgents: ["node my-agent.mjs"] }), "plan");
  assert.deepEqual(cleanApiKeyAgents(["qwen", "antigravity", "claude", "vibe", "qwen", 3]), ["qwen", "vibe"]);
  assert.deepEqual(cleanApiKeyAgents("qwen"), []);
});

test("the shared policy follows the sign-in", () => {
  let ticked = [];
  const policy = policyNow(() => ({ apiKeyAgents: ticked, env: { GEMINI_API_KEY: "not-a-real-value" }, home: HOME, read: keyMode }));
  assert.equal(policy("antigravity").use, "any");
  assert.deepEqual(policy("antigravity").passEnv, ["GEMINI_API_KEY"]);
  assert.equal(policy("vibe").use, "interactive");
  ticked = ["vibe"];
  assert.equal(policy("vibe").use, "any");
  assert.equal(policy("claude").use, "any");
});

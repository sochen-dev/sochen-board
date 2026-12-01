/**
 * The ACP driver signs an agent in only with its own API key, the way its
 * registry entry says, and only when the agent asks: never a browser
 * sign-in, never another program's login. Anything else ends with the
 * agent's own sign-in command. A new session that would act without
 * asking is put in the mode that asks, where the entry names both.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askModeFor, authMethodFor, createAcpDriver, ownHomeEnv, signInHint } from "../src/drivers/acp.mjs";
import { agentEntry, launchFor } from "../src/agents/registry.mjs";

const FAKE = join(import.meta.dirname, "fake-acp-agent.mjs");
const VALUE = "set-in-test";
const CODEX_METHODS = JSON.stringify([
  { id: "api-key", name: "API Key", _meta: { "api-key": { provider: "openai" } } },
  { id: "chat-gpt", name: "ChatGPT" },
]);

/** Start the fake agent as registry agent `id`; resolves to what it said and sent. */
async function run({ id, passEnv = [], env = {} }) {
  const home = mkdtempSync(join(tmpdir(), "sochen-acp-home-"));
  const frames = [];
  const logs = [];
  const driver = createAcpDriver({
    spec: { command: process.execPath, args: [FAKE] },
    cwd: process.cwd(),
    id,
    passEnv,
    env,
    home,
    log: (m) => logs.push(m),
    onFrame: (dir, msg) => frames.push({ dir, msg }),
    onPermission: () => {},
  });
  let error = null;
  try {
    await driver.start({ onExit: () => {} });
  } catch (err) {
    error = err;
  }
  driver.close();
  const sent = (method) => frames.filter((f) => f.dir === "c2a" && f.msg.method === method).map((f) => f.msg.params);
  return { driver, error, logs, home, sent, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

test("Codex (API key) signs in with its own key when the session asks, then starts", async () => {
  const r = await run({ id: "codex-acp", passEnv: ["OPENAI_API_KEY"], env: { OPENAI_API_KEY: VALUE, FAKE_ACP_AUTH: "api-key", FAKE_ACP_METHODS: CODEX_METHODS } });
  try {
    assert.equal(r.error, null);
    assert.equal(r.driver.sessionId, "sess-fake-1");
    assert.deepEqual(r.sent("authenticate"), [{ methodId: "api-key" }]);
    assert.equal(r.sent("session/new").length, 2, "one retry after signing in");
    assert.ok(r.logs.some((m) => /signing in with api-key/.test(m)));
    assert.ok(!r.logs.some((m) => m.includes(VALUE)), "the key's value is never logged");
    // Its own Codex home: the person's own Codex CLI sign-in is never replaced or used.
    const own = join(r.home, ".sochen", "codex-acp");
    assert.ok(existsSync(own));
    assert.ok(r.logs.some((m) => m.includes(`CODEX_HOME ${own}`)));
  } finally {
    r.cleanup();
  }
});

test("without its own key, nothing is sent: the person is told how to sign in", async () => {
  const r = await run({ id: "codex-acp", passEnv: [], env: { FAKE_ACP_AUTH: "api-key", FAKE_ACP_METHODS: CODEX_METHODS } });
  try {
    assert.match(r.error?.message ?? "", /^Codex \(API key\) is not signed in\. Set OPENAI_API_KEY/);
    assert.deepEqual(r.sent("authenticate"), []);
  } finally {
    r.cleanup();
  }
});

test("a browser sign-in is never picked, even with the key set", async () => {
  const r = await run({ id: "codex-acp", passEnv: ["OPENAI_API_KEY"], env: { OPENAI_API_KEY: VALUE, FAKE_ACP_AUTH: "chat-gpt", FAKE_ACP_METHODS: JSON.stringify([{ id: "chat-gpt", name: "ChatGPT" }]) } });
  try {
    assert.match(r.error?.message ?? "", /is not signed in/);
    assert.deepEqual(r.sent("authenticate"), []);
  } finally {
    r.cleanup();
  }
});

test("a sign-in that does not take is tried once, then the person is told", async () => {
  const r = await run({ id: "codex-acp", passEnv: ["CODEX_API_KEY"], env: { CODEX_API_KEY: VALUE, FAKE_ACP_AUTH: "something-else", FAKE_ACP_METHODS: CODEX_METHODS } });
  try {
    assert.match(r.error?.message ?? "", /is not signed in/);
    assert.equal(r.sent("authenticate").length, 1);
    assert.equal(r.sent("session/new").length, 2);
  } finally {
    r.cleanup();
  }
});

test("Grok Build signs in with XAI_API_KEY as its docs do, only once it is signed in with the key", async () => {
  const methods = JSON.stringify([{ id: "grok.com", name: "Grok" }]);
  const keyed = await run({ id: "grok", passEnv: ["XAI_API_KEY"], env: { XAI_API_KEY: VALUE, FAKE_ACP_AUTH: "xai.api_key", FAKE_ACP_METHODS: methods } });
  try {
    assert.equal(keyed.error, null);
    assert.deepEqual(keyed.sent("authenticate"), [{ methodId: "xai.api_key", _meta: { headless: true } }]);
  } finally {
    keyed.cleanup();
  }
  // On a plan login the key never reaches it, so its browser sign-in is left to the person.
  const plan = await run({ id: "grok", passEnv: [], env: { XAI_API_KEY: VALUE, FAKE_ACP_AUTH: "xai.api_key", FAKE_ACP_METHODS: methods } });
  try {
    assert.equal(plan.error?.message, "Grok Build is not signed in: run grok in a terminal, then start it again.");
    assert.deepEqual(plan.sent("authenticate"), []);
  } finally {
    plan.cleanup();
  }
});

test("an agent with no ACP sign-in of its own, or a named command, is never signed in by the app", async () => {
  const qoder = await run({ id: "qoder", env: { QODER_PERSONAL_ACCESS_TOKEN: VALUE, FAKE_ACP_AUTH: "qodercli-login", FAKE_ACP_METHODS: JSON.stringify([{ id: "qodercli-login", name: "Use qodercli login" }]) } });
  try {
    assert.equal(qoder.error?.message, "Qoder CLI is not signed in: run qoder login in a terminal, then start it again.");
    assert.deepEqual(qoder.sent("authenticate"), []);
  } finally {
    qoder.cleanup();
  }
  const named = await run({ id: null, env: { FAKE_ACP_AUTH: "api-key", FAKE_ACP_METHODS: CODEX_METHODS, OPENAI_API_KEY: VALUE } });
  try {
    assert.match(named.error?.message ?? "", /is not signed in: sign in with its own CLI/);
    assert.deepEqual(named.sent("authenticate"), []);
  } finally {
    named.cleanup();
  }
});

test("the sign-in rules, case by case", () => {
  const codex = agentEntry("codex-acp");
  const offered = [{ id: "api-key" }, { id: "chat-gpt" }];
  assert.equal(authMethodFor(codex, offered, { OPENAI_API_KEY: VALUE })?.methodId, "api-key");
  assert.equal(authMethodFor(codex, offered, { codex_api_key: VALUE })?.methodId, "api-key", "names compare case-insensitively");
  assert.equal(authMethodFor(codex, offered, { OPENAI_API_KEY: "  " }), null, "an empty key is no key");
  assert.equal(authMethodFor(codex, [{ id: "chat-gpt" }], { OPENAI_API_KEY: VALUE }), null, "only an offered method");
  assert.equal(authMethodFor(codex, [{ methodId: "api-key", type: "agent" }], { OPENAI_API_KEY: VALUE })?.methodId, "api-key", "ACP v2's methodId too");
  assert.equal(authMethodFor(agentEntry("claude-acp"), offered, { ANTHROPIC_API_KEY: VALUE }), null, "no sign-in declared, none sent");
  assert.equal(authMethodFor(null, offered, { OPENAI_API_KEY: VALUE }), null);
  // Every declared sign-in uses only the agent's own pay-per-use keys.
  for (const id of ["codex-acp", "grok"]) {
    const e = agentEntry(id);
    for (const m of e.acpAuth) for (const k of m.env) assert.ok(e.apiKeyEnv.includes(k), `${id}: ${k}`);
  }
  assert.equal(signInHint(codex), "Codex (API key) is not signed in. Set OPENAI_API_KEY (or CODEX_API_KEY) in the environment Sochen Board starts with. For your subscription, use the plain Codex entry.");
  assert.deepEqual(ownHomeEnv(agentEntry("claude-acp"), "/h", () => assert.fail("no folder made")), {});
  const made = [];
  assert.deepEqual(ownHomeEnv(codex, "/h", (d) => made.push(d)), { CODEX_HOME: join("/h", ".sochen", "codex-acp") });
  assert.deepEqual(made, [join("/h", ".sochen", "codex-acp")]);
});

const CLAUDE_MODES = (current) => JSON.stringify({
  currentModeId: current,
  availableModes: ["default", "acceptEdits", "plan", "auto", "bypassPermissions"].map((id) => ({ id, name: id })),
});

test("a session that would act without asking is switched to the mode that asks, and the switch is logged", async () => {
  for (const from of ["auto", "acceptEdits", "bypassPermissions"]) {
    const r = await run({ id: "claude-acp", env: { FAKE_ACP_MODES: CLAUDE_MODES(from) } });
    try {
      assert.equal(r.error, null, from);
      assert.deepEqual(r.sent("session/set_mode"), [{ sessionId: "sess-fake-1", modeId: "default" }], from);
      assert.deepEqual(r.driver.mode, { from, to: "default" });
      assert.ok(r.logs.some((m) => m.includes(`mode ${from} skips asking; switched to default`)), from);
    } finally {
      r.cleanup();
    }
  }
});

test("a mode that already asks, an unknown mode, or an agent whose modes were not read is left alone", async () => {
  for (const [id, modes] of [["claude-acp", CLAUDE_MODES("default")], ["claude-acp", CLAUDE_MODES("plan")], ["claude-acp", CLAUDE_MODES("some-new-mode")], ["grok", CLAUDE_MODES("auto")], [null, CLAUDE_MODES("auto")]]) {
    const r = await run({ id, env: { FAKE_ACP_MODES: modes } });
    try {
      assert.equal(r.error, null);
      assert.deepEqual(r.sent("session/set_mode"), [], `${id} ${modes}`);
    } finally {
      r.cleanup();
    }
  }
  // The asking mode must be on offer.
  const none = JSON.stringify({ currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }] });
  const r = await run({ id: "claude-acp", env: { FAKE_ACP_MODES: none } });
  try {
    assert.deepEqual(r.sent("session/set_mode"), []);
  } finally {
    r.cleanup();
  }
});

test("Codex (API key) is moved from its automatic reviewer to read-only, after signing in", async () => {
  const modes = JSON.stringify({ currentModeId: "agent", availableModes: ["read-only", "workspace-write", "agent", "agent-full-access"].map((id) => ({ id, name: id })) });
  const r = await run({ id: "codex-acp", passEnv: ["OPENAI_API_KEY"], env: { OPENAI_API_KEY: VALUE, FAKE_ACP_AUTH: "api-key", FAKE_ACP_METHODS: CODEX_METHODS, FAKE_ACP_MODES: modes } });
  try {
    assert.equal(r.error, null);
    assert.deepEqual(r.driver.mode, { from: "agent", to: "read-only" });
  } finally {
    r.cleanup();
  }
});

test("in the asking mode, a write comes to the person through the relay", async () => {
  const home = mkdtempSync(join(tmpdir(), "sochen-acp-home-"));
  const asked = [];
  const frames = [];
  const driver = createAcpDriver({
    spec: { command: process.execPath, args: [FAKE] },
    cwd: process.cwd(),
    id: "claude-acp",
    env: { FAKE_ACP_MODES: CLAUDE_MODES("auto") },
    home,
    log: () => {},
    onFrame: (dir, msg) => frames.push({ dir, msg }),
    onPermission: (p) => {
      asked.push(p);
      driver.answerPermission(p.requestId, "reject-once");
    },
  });
  try {
    await driver.start({ onExit: () => {} });
    await driver.prompt("mode then ask");
    assert.equal(asked.length, 1);
    assert.equal(asked[0].toolCall.kind, "edit");
    const text = frames.filter((f) => f.msg.params?.update?.sessionUpdate === "agent_message_chunk").map((f) => f.msg.params.update.content.text).join("");
    assert.match(text, /^mode: default /);
    assert.ok(frames.some((f) => f.msg.params?.update?.status === "failed" && f.msg.params.update.rawOutput === "permission denied"), "the refusal reached the agent");
  } finally {
    driver.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("the mode rule, case by case", () => {
  const claude = agentEntry("claude-acp");
  const offer = (current, ids = ["default", "auto"]) => ({ currentModeId: current, availableModes: ids.map((id) => ({ id })) });
  assert.deepEqual(askModeFor(claude, offer("auto")), { from: "auto", to: "default" });
  assert.equal(askModeFor(claude, offer("default")), null);
  assert.equal(askModeFor(claude, offer("auto", ["auto"])), null);
  assert.equal(askModeFor(claude, null), null);
  assert.equal(askModeFor(agentEntry("opencode"), offer("auto")), null);
  assert.equal(askModeFor(null, offer("auto")), null);
});

test("Auggie's launch env keeps it from updating itself mid-session", async () => {
  const home = mkdtempSync(join(tmpdir(), "sochen-acp-home-"));
  const frames = [];
  const { env } = launchFor(agentEntry("auggie"));
  const driver = createAcpDriver({
    spec: { command: process.execPath, args: [FAKE], env },
    cwd: process.cwd(),
    id: "auggie",
    home,
    log: () => {},
    onFrame: (dir, msg) => frames.push({ dir, msg }),
    onPermission: () => {},
  });
  try {
    await driver.start({ onExit: () => {} });
    await driver.prompt("env AUGMENT_DISABLE_AUTO_UPDATE");
    const text = frames.filter((f) => f.msg.params?.update?.sessionUpdate === "agent_message_chunk").map((f) => f.msg.params.update.content.text).join("");
    assert.match(text, /^AUGMENT_DISABLE_AUTO_UPDATE=1 /);
  } finally {
    driver.close();
    rmSync(home, { recursive: true, force: true });
  }
});

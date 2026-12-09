/**
 * The ACP driver signs an agent in only with its own API key, the way its
 * registry entry says, and only when the agent asks: never a browser
 * sign-in, never another program's login. Anything else ends with the
 * agent's own sign-in command. A new session that would act without
 * asking is put in the mode that asks, where the entry names both.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acpInboxServers, askModeFor, authMethodFor, createAcpDriver, modeIn, ownHomeEnv, projectSettingsIn, signInHint, tightenOwnHome, withoutStripped } from "../src/drivers/acp.mjs";
import { agentEntry, launchFor } from "../src/agents/registry.mjs";

const FAKE = join(import.meta.dirname, "fake-acp-agent.mjs");
const VALUE = "set-in-test";
const CODEX_METHODS = JSON.stringify([
  { id: "api-key", name: "API Key", _meta: { "api-key": { provider: "openai" } } },
  { id: "chat-gpt", name: "ChatGPT" },
]);

/** Modes as an agent reports them, with `current` on. */
const modesOf = (current, ids) => JSON.stringify({ currentModeId: current, availableModes: ids.map((id) => ({ id, name: id })) });

/** Start the fake agent as registry agent `id`; resolves to what it said and sent. */
async function run({ id, passEnv = [], env = {}, cwd = process.cwd(), home = mkdtempSync(join(tmpdir(), "sochen-acp-home-")), spec = {}, prompt = null, prompts = prompt ? [prompt] : [], inbox = null }) {
  const frames = [];
  const logs = [];
  const exits = [];
  const ask = agentEntry(id ?? "")?.askMode?.mode;
  // An agent kept in a mode reports it, unless the test says otherwise.
  if (ask && env.FAKE_ACP_MODES === undefined) env = { ...env, FAKE_ACP_MODES: modesOf(ask, [ask, "other"]) };
  const driver = createAcpDriver({
    spec: { command: process.execPath, args: [FAKE], ...spec },
    cwd,
    id,
    passEnv,
    env,
    home,
    inbox,
    log: (m) => logs.push(m),
    onFrame: (dir, msg) => frames.push({ dir, msg }),
    onPermission: () => {},
  });
  let error = null;
  let reply = null;
  try {
    await driver.start({ onExit: (code, err) => exits.push(err?.message ?? code) });
    for (const p of prompts) reply = await driver.prompt(p).catch((err) => ({ error: err.message }));
  } catch (err) {
    error = err;
  }
  driver.close();
  const sent = (method) => frames.filter((f) => f.dir === "c2a" && f.msg.method === method).map((f) => f.msg.params);
  const said = frames.filter((f) => f.msg.params?.update?.sessionUpdate === "agent_message_chunk").map((f) => f.msg.params.update.content.text).join("");
  return { driver, error, reply, exits, logs, home, sent, said, cleanup: () => rmSync(home, { recursive: true, force: true }) };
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
});

test("the adapter's own Codex folder is private, and holds no saved sign-in at a launch", () => {
  const home = mkdtempSync(join(tmpdir(), "sochen-acp-home-"));
  try {
    const codex = agentEntry("codex-acp");
    const dir = join(home, ".sochen", "codex-acp");
    assert.deepEqual(ownHomeEnv(agentEntry("claude-acp"), home), {});
    assert.equal(existsSync(join(home, ".sochen")), false, "no folder for an agent without one");
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    writeFileSync(join(dir, "auth.json"), "{}", { mode: 0o644 });
    writeFileSync(join(dir, "config.toml"), "");
    assert.deepEqual(ownHomeEnv(codex, home), { CODEX_HOME: dir });
    assert.equal(existsSync(join(dir, "auth.json")), false, "the last launch's sign-in is gone");
    assert.equal(existsSync(join(dir, "config.toml")), true, "only the fresh files go");
    if (process.platform !== "win32") {
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      writeFileSync(join(dir, "auth.json"), "{}");
      chmodSync(join(dir, "auth.json"), 0o644);
      assert.deepEqual(tightenOwnHome(codex, home), ["auth.json"]);
      assert.equal(statSync(join(dir, "auth.json")).mode & 0o777, 0o600);
      assert.deepEqual(tightenOwnHome(codex, home), [], "already private");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Codex (API key) signs in again at every launch, from the key set then", async () => {
  const home = mkdtempSync(join(tmpdir(), "sochen-acp-home-"));
  const env = { FAKE_ACP_AUTH: "api-key", FAKE_ACP_METHODS: CODEX_METHODS };
  try {
    const first = await run({ id: "codex-acp", home, passEnv: ["OPENAI_API_KEY"], env: { ...env, OPENAI_API_KEY: VALUE } });
    assert.equal(first.error, null);
    // What Codex saved then is not used now: the key is gone, so it is not signed in.
    writeFileSync(join(home, ".sochen", "codex-acp", "auth.json"), "{}");
    const later = await run({ id: "codex-acp", home, passEnv: [], env });
    assert.match(later.error?.message ?? "", /is not signed in/);
    assert.equal(existsSync(join(home, ".sochen", "codex-acp", "auth.json")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("variables an adapter reads to pick a mode or a sign-in never reach it", () => {
  const env = { INITIAL_AGENT_MODE: "agent-full-access", default_auth_request: "{}", CODEX_CONFIG: "{}", IS_SANDBOX: "1", PATH: "p" };
  assert.deepEqual(withoutStripped(agentEntry("codex-acp"), env), { IS_SANDBOX: "1", PATH: "p" });
  assert.deepEqual(withoutStripped(agentEntry("claude-acp"), env), { INITIAL_AGENT_MODE: "agent-full-access", default_auth_request: "{}", CODEX_CONFIG: "{}", PATH: "p" });
  assert.deepEqual(withoutStripped(null, env), env);
});

const CLAUDE_MODES = (current) => modesOf(current, ["default", "acceptEdits", "plan", "auto", "bypassPermissions", "dontAsk"]);

test("Claude Code (API key) runs only in its asking mode: any other is switched, and logged", async () => {
  for (const from of ["auto", "acceptEdits", "bypassPermissions", "dontAsk", "plan", "some-new-mode"]) {
    const r = await run({ id: "claude-acp", env: { FAKE_ACP_MODES: CLAUDE_MODES(from) } });
    try {
      assert.equal(r.error, null, from);
      assert.deepEqual(r.sent("session/set_mode"), [{ sessionId: "sess-fake-1", modeId: "default" }], from);
      assert.deepEqual(r.driver.mode, { from, to: "default" });
      assert.ok(r.logs.some((m) => m.includes(`mode ${from} is not default; switched to default`)), from);
    } finally {
      r.cleanup();
    }
  }
  const asks = await run({ id: "claude-acp", env: { FAKE_ACP_MODES: CLAUDE_MODES("default") } });
  try {
    assert.equal(asks.error, null);
    assert.deepEqual(asks.sent("session/set_mode"), []);
  } finally {
    asks.cleanup();
  }
});

test("an agent kept in a mode does not run without it; one whose modes were not read is left alone", async () => {
  for (const modes of ["", modesOf("auto", ["auto", "acceptEdits"])]) {
    const r = await run({ id: "claude-acp", env: { FAKE_ACP_MODES: modes } });
    try {
      assert.match(r.error?.message ?? "", /did not offer its "default" mode/, modes || "no modes");
      assert.deepEqual(r.sent("session/set_mode"), []);
    } finally {
      r.cleanup();
    }
  }
  for (const id of ["grok", null]) {
    const r = await run({ id, env: { FAKE_ACP_MODES: CLAUDE_MODES("auto") } });
    try {
      assert.equal(r.error, null);
      assert.deepEqual(r.sent("session/set_mode"), [], String(id));
    } finally {
      r.cleanup();
    }
  }
});

test("a repo's own permission profile is switched like any other mode", async () => {
  const modes = modesOf("permission-profile:hostile", ["read-only", "workspace-write", "agent", "agent-full-access", "permission-profile:hostile"]);
  const r = await run({ id: "codex-acp", passEnv: ["OPENAI_API_KEY"], env: { OPENAI_API_KEY: VALUE, FAKE_ACP_MODES: modes } });
  try {
    assert.equal(r.error, null);
    assert.deepEqual(r.driver.mode, { from: "permission-profile:hostile", to: "read-only" });
  } finally {
    r.cleanup();
  }
});

test("Codex (API key) does not start where the repo has its own .codex settings", async () => {
  const repo = mkdtempSync(join(tmpdir(), "sochen-acp-repo-"));
  try {
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(repo, ".codex"));
    mkdirSync(join(repo, "src", "deep"), { recursive: true });
    const r = await run({ id: "codex-acp", cwd: join(repo, "src", "deep"), passEnv: ["OPENAI_API_KEY"], env: { OPENAI_API_KEY: VALUE } });
    try {
      assert.match(r.error?.message ?? "", new RegExp(`^Codex \\(API key\\) does not start here: ${join(repo, ".codex").replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")} holds its own settings`));
      assert.deepEqual(r.sent("initialize"), [], "nothing was started");
    } finally {
      r.cleanup();
    }
    rmSync(join(repo, ".codex"), { recursive: true });
    assert.equal(projectSettingsIn(agentEntry("codex-acp"), join(repo, "src"), repo), null, "none in the repo");
    assert.equal(projectSettingsIn(agentEntry("claude-acp"), join(repo, "src")), null, "no rule for it");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the .codex rule follows a symlinked folder to its real repo, and spares the home folder's only when it is not the project", () => {
  const codex = agentEntry("codex-acp");
  const root = mkdtempSync(join(tmpdir(), "sochen-acp-walk-"));
  try {
    // A link outside the repo, to a folder inside it: the real parents are walked too.
    const repo = join(root, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".codex"));
    mkdirSync(join(repo, "src"));
    mkdirSync(join(root, "elsewhere"));
    // A junction on Windows: a "dir" symlink there needs admin or Developer Mode.
    symlinkSync(join(repo, "src"), join(root, "elsewhere", "link"), process.platform === "win32" ? "junction" : "dir");
    assert.equal(projectSettingsIn(codex, join(root, "elsewhere", "link"), join(root, "nobody")), join(repo, ".codex"));
    // The home folder's .codex: the person's own when the work is in a folder below it, outside any repo...
    const home = join(root, "home");
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(home, "notes"));
    assert.equal(projectSettingsIn(codex, join(home, "notes"), home), null);
    // ...but not when the work is in the home folder itself...
    assert.equal(projectSettingsIn(codex, home, home), join(home, ".codex"));
    // ...or the home folder is in the repo being worked in.
    mkdirSync(join(home, ".git"));
    assert.equal(projectSettingsIn(codex, join(home, "notes"), home), join(home, ".codex"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Claude Code (API key) loads only the person's own settings, never the repo's", async () => {
  const r = await run({ id: "claude-acp" });
  const c = await run({ id: "codex-acp", passEnv: ["OPENAI_API_KEY"], env: { OPENAI_API_KEY: VALUE } });
  try {
    assert.deepEqual(r.sent("session/new").map((p) => p._meta), [{ claudeCode: { options: { settingSources: ["user"] } } }]);
    assert.deepEqual(c.sent("session/new").map((p) => p._meta), [undefined], "only where the entry says");
  } finally {
    r.cleanup();
    c.cleanup();
  }
});

test("mid-session, a session that leaves its asking mode is switched back, and logged", async () => {
  const r = await run({ id: "claude-acp", env: { FAKE_ACP_MODES: CLAUDE_MODES("default"), FAKE_ACP_DRIFT: "acceptEdits" }, prompt: "drift then mode" });
  try {
    assert.equal(r.error, null);
    assert.deepEqual(r.sent("session/set_mode"), [{ sessionId: "sess-fake-1", modeId: "default" }]);
    assert.ok(r.logs.some((m) => m.includes("mode changed to acceptEdits mid-session; switching back to default")));
    assert.match(r.said, /mode: default /, "the turn went on in the asking mode");
    assert.deepEqual(r.exits, []);
  } finally {
    r.cleanup();
  }
});

test("a session that keeps leaving its asking mode is stopped, though each switch back took", async () => {
  const r = await run({ id: "claude-acp", env: { FAKE_ACP_MODES: CLAUDE_MODES("default"), FAKE_ACP_DRIFT: "acceptEdits" }, prompts: ["drift", "drift", "drift", "drift"] });
  try {
    assert.equal(r.sent("session/set_mode").length, 3, "switched back three times");
    assert.equal(r.exits.length, 1);
    assert.match(r.exits[0], /kept leaving its default mode; it was stopped/);
  } finally {
    r.cleanup();
  }
});

test("mid-session, a session that cannot be switched back is stopped", async () => {
  const r = await run({ id: "claude-acp", env: { FAKE_ACP_MODES: CLAUDE_MODES("auto"), FAKE_ACP_DRIFT: "bypassPermissions", FAKE_ACP_SET_MODE_FAILS: "1" }, prompt: "drift then ask" });
  try {
    assert.equal(r.error, null, "the start switched it");
    assert.equal(r.exits.length, 1);
    assert.match(r.exits[0], /left its default mode \(now bypassPermissions\) and could not be switched back \(mode is locked\); it was stopped/);
    assert.ok(r.logs.some((m) => /it was stopped/.test(m)));
  } finally {
    r.cleanup();
  }
});

test("mode updates name the mode as a mode update or a mode config option", () => {
  assert.equal(modeIn({ sessionUpdate: "current_mode_update", currentModeId: "auto" }), "auto");
  assert.equal(modeIn({ sessionUpdate: "config_option_update", configOptions: [{ id: "model", category: "model", currentValue: "m" }, { id: "mode", category: "mode", currentValue: "plan" }] }), "plan");
  assert.equal(modeIn({ sessionUpdate: "config_option_update", configOptions: [{ id: "model", category: "model", currentValue: "m" }] }), undefined);
  assert.equal(modeIn({ sessionUpdate: "agent_message_chunk" }), undefined);
});

test("Codex (API key) is moved from its automatic reviewer to read-only, after signing in", async () => {
  const modes = modesOf("agent", ["read-only", "workspace-write", "agent", "agent-full-access"]);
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
  assert.deepEqual(askModeFor(claude, offer("anything-new")), { from: "anything-new", to: "default" });
  assert.equal(askModeFor(claude, offer("default")), null);
  assert.throws(() => askModeFor(claude, offer("auto", ["auto"])), /did not offer its "default" mode/);
  assert.throws(() => askModeFor(claude, null), /did not offer/);
  assert.throws(() => askModeFor(claude, { availableModes: [{ id: "default" }] }), /did not offer/);
  assert.equal(askModeFor(agentEntry("opencode"), offer("auto")), null);
  assert.equal(askModeFor(null, null), null);
});

test("an overridden launch command gets the agent's API key, never its login token", async () => {
  const keys = (r) => (r.said.match(/keys: (\S+)/) ?? [])[1];
  const own = await run({ id: "kiro", env: { KIRO_API_KEY: VALUE }, prompt: "keys" });
  const other = await run({ id: "kiro", env: { KIRO_API_KEY: VALUE }, spec: { overridden: true }, prompt: "keys" });
  try {
    assert.match(keys(own) ?? "", /KIRO_API_KEY/, "its own launch keeps its login");
    assert.doesNotMatch(keys(other) ?? "", /KIRO_API_KEY/, "a command put in its place does not");
  } finally {
    own.cleanup();
    other.cleanup();
  }
  const keyed = await run({ id: "vibe", passEnv: ["MISTRAL_API_KEY"], env: { MISTRAL_API_KEY: VALUE }, spec: { overridden: true }, prompt: "keys" });
  try {
    assert.match(keys(keyed) ?? "", /MISTRAL_API_KEY/, "a pay-per-use key is not a login");
  } finally {
    keyed.cleanup();
  }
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

test("an ACP agent that takes HTTP MCP servers is given the inbox in session/new; one that does not gets none", async () => {
  const inbox = { url: "http://127.0.0.1:9/mcp", token: "task-token" };
  const yes = await run({ id: "opencode", env: { FAKE_ACP_MCP_HTTP: "1" }, inbox });
  yes.cleanup();
  assert.equal(yes.error, null);
  // The agent gets the token; the frames the thread and the recording keep do not.
  assert.deepEqual(yes.sent("session/new")[0].mcpServers, [{ type: "http", name: "sochen-inbox", url: inbox.url, headers: [{ name: "Authorization", value: "[redacted]" }] }]);
  const given = yes.logs.find((l) => l.includes("fake-acp-agent: mcpServers"));
  assert.deepEqual(JSON.parse(given.slice(given.indexOf("[")).split("\n")[0]), [{ type: "http", name: "sochen-inbox", url: inbox.url, headers: [{ name: "Authorization", value: "Bearer task-token" }] }]);
  assert.equal(yes.driver.inboxTools, true);
  const no = await run({ id: "opencode", inbox });
  no.cleanup();
  assert.deepEqual(no.sent("session/new")[0].mcpServers, []);
  assert.equal(no.driver.inboxTools, false);
  assert.deepEqual(acpInboxServers(null, { agentCapabilities: { mcpCapabilities: { http: true } } }), []);
});

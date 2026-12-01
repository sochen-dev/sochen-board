/**
 * The Accounts page's facts come from each CLI on this computer, and
 * only the modes a driver can keep are offered.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { LOGIN, describeAgents, envNote, execSpec, parseClaudeAuth, parseCodexLogin, parseVersion, permissionsFor } from "../main/agents-info.mjs";
import { policyFor } from "@sochen/engine/agent-policy.mjs";

test("versions and codex's own login status are read, never guessed", () => {
  assert.equal(parseVersion("2.1.3 (Claude Code)\n"), "2.1.3");
  assert.equal(parseVersion("codex-cli 0.98.0"), "0.98.0");
  assert.equal(parseVersion(""), null);
  assert.equal(parseCodexLogin(0, "Logged in using your plan\n").state, "signed-in");
  assert.equal(parseCodexLogin(1, "Not logged in\n").state, "signed-out");
  assert.equal(parseCodexLogin(2, "error: unrecognized subcommand 'status'").state, "unknown");
});

test("Claude Code's sign-in is what claude auth status says, and only the yes or no is kept", () => {
  const signedIn = parseClaudeAuth(0, '{\n  "loggedIn": true,\n  "authMethod": "claude.ai",\n  "email": "someone@example.invalid"\n}\n');
  assert.deepEqual(signedIn, { state: "signed-in", detail: "Signed in with your Claude account", source: "claude auth status" });
  assert.equal(parseClaudeAuth(0, '{"loggedIn": true, "authMethod": "something-new"}').detail, "Signed in");
  assert.equal(parseClaudeAuth(1, '{"loggedIn": false, "authMethod": "none"}').state, "signed-out");
  // Exit code 1 is never read as signed in, whatever the text says.
  assert.equal(parseClaudeAuth(1, '{"loggedIn": true}').state, "signed-out");
  // A version without the command: not reported, never guessed.
  assert.equal(parseClaudeAuth(1, "error: unknown command 'auth'").state, "unknown");
  assert.equal(parseClaudeAuth(0, "").state, "unknown");
});

test("an adapter that runs only on an API key is not ready until one is set; its value is never read", async () => {
  const exec = async () => ({ code: 0, out: "" });
  const adapter = [{ id: "claude-acp", label: "Claude Code (API key)", available: true }];
  const [without] = await describeAgents(adapter, { env: { PATH: "" }, exec });
  assert.equal(without.signIn.state, "signed-out");
  assert.match(without.signIn.detail, /ANTHROPIC_API_KEY/);
  const [withKey] = await describeAgents(adapter, { env: { PATH: "", ANTHROPIC_API_KEY: "not-a-real-value" }, exec });
  assert.equal(withKey.signIn, null);
  assert.deepEqual(withKey.keysSet, ["ANTHROPIC_API_KEY"]);
  assert.doesNotMatch(JSON.stringify(withKey), /not-a-real-value/);
});

test("Codex never offers Ask: headless, it cannot ask mid-run", () => {
  assert.deepEqual(permissionsFor("codex").modes.map((m) => m.id), ["edits", "read-only"]);
  assert.match(permissionsFor("codex").note, /can't ask mid-run/);
  assert.deepEqual(permissionsFor("claude").modes.map((m) => m.id), ["ask", "edits", "read-only"]);
  assert.deepEqual(permissionsFor("an-acp-agent").modes.map((m) => m.id), ["ask"]);
  // The Codex adapter's Ask is its read-only mode: the card says commands that only read do not ask.
  assert.deepEqual(permissionsFor("codex-acp").modes.map((m) => m.id), ["ask"]);
  assert.match(permissionsFor("codex-acp").modes[0].hint, /commands run in its read-only sandbox without asking/);
});

test("installed agents get their path, version and sign-in; missing ones run nothing", async () => {
  const ran = [];
  const exec = async (command, args) => {
    ran.push([command, ...args].join(" "));
    if (args.at(-1) === "--version") return { code: 0, out: command.includes("codex") ? "codex-cli 0.98.0" : "2.1.3 (Claude Code)" };
    if (args.join(" ") === "auth status") return { code: 0, out: '{"loggedIn": true, "authMethod": "claude.ai"}' };
    return { code: 0, out: "Logged in using your plan" };
  };
  const env = { SOCHEN_CLAUDE: "/opt/fake/claude", SOCHEN_CODEX: "/opt/fake/codex --flag", PATH: "" };
  const catalog = [
    { id: "claude", label: "Claude Code", available: true },
    { id: "codex", label: "Codex", available: true },
    { id: "an-acp-agent", label: "an ACP agent", available: false },
  ];
  const [claude, codex, other] = await describeAgents(catalog, { env, exec });
  assert.equal(claude.path, "/opt/fake/claude");
  assert.equal(claude.version, "2.1.3");
  assert.equal(claude.signIn.state, "signed-in");
  assert.equal(claude.login, "claude");
  assert.equal(codex.path, "/opt/fake/codex --flag");
  assert.equal(codex.version, "0.98.0");
  assert.equal(codex.signIn.state, "signed-in");
  assert.equal(codex.login, "codex login");
  assert.equal(other.path, null);
  assert.deepEqual(ran, ["/opt/fake/claude --version", "/opt/fake/codex --flag --version", "/opt/fake/claude auth status", "/opt/fake/codex --flag login status"]);
});

test("a missing agent shows its maker's install command for this system and its docs; nothing is run", async () => {
  const ran = [];
  const exec = async (command, args) => (ran.push(command), { code: 0, out: "" });
  const catalog = [
    { id: "goose", label: "Goose", available: false },
    { id: "kiro", label: "Kiro", available: false },
    { id: "claude", label: "Claude Code", available: false },
  ];
  const [linux, kiroWin, claudeWin] = [
    (await describeAgents([catalog[0]], { env: { PATH: "" }, exec, platform: "linux" }))[0],
    (await describeAgents([catalog[1]], { env: { PATH: "" }, exec, platform: "win32" }))[0],
    (await describeAgents([catalog[2]], { env: { PATH: "" }, exec, platform: "win32" }))[0],
  ];
  assert.match(linux.install.command, /^curl -fsSL https:\/\/github\.com\/aaif-goose\//);
  assert.match(linux.install.docs, /^https:\/\//);
  assert.equal(kiroWin.install.command, null, "no one-line install: the docs say how");
  assert.equal(claudeWin.install.command, "irm https://claude.ai/install.ps1 | iex");
  assert.equal(linux.login, "goose configure");
  assert.deepEqual(ran, []);
});

test("each card says which key variables reach the agent, and which of its own are set, by name only", async () => {
  assert.equal(LOGIN.kimi, "kimi login");
  assert.match(envNote("claude"), /^API key variables are removed before it starts, so it uses your plan; it keeps its own CLAUDE_CODE_OAUTH_TOKEN\.$/);
  assert.match(envNote("vibe"), /^MISTRAL_API_KEY reaches it only once it is signed in with an API key; other vendors'/);
  assert.match(envNote("vibe", policyFor("vibe", { signIn: "api-key" }).passEnv), /^It gets its own MISTRAL_API_KEY; other vendors'/);
  assert.match(envNote("codex-acp", policyFor("codex-acp").passEnv), /^It gets its own OPENAI_API_KEY, CODEX_API_KEY;/);
  assert.match(envNote("node my-agent.mjs"), /as it is, API key variables included/);
  const [info] = await describeAgents([{ id: "codex-acp", label: "Codex (API key)", available: false }], { env: { PATH: "", OPENAI_API_KEY: "not-a-real-value" }, exec: async () => ({ code: 0, out: "" }), policy: (id) => policyFor(id) });
  assert.deepEqual(info.keysSet, ["OPENAI_API_KEY"]);
  assert.equal(JSON.stringify(info).includes("not-a-real-value"), false, "a key's value never reaches the page");
});

test("a CLI found as a .cmd shim under a folder with a space is run through cmd.exe as one quoted line", () => {
  const shim = "C:\\Users\\First Lást\\AppData\\Roaming\\npm\\agent.cmd";
  assert.deepEqual(execSpec(shim, ["--version"], "win32"), {
    file: "cmd.exe",
    args: ["/d", "/s", "/c", '""C:\\Users\\First Lást\\AppData\\Roaming\\npm\\agent.cmd" "--version""'],
    verbatim: true,
  });
  const exe = "C:\\Program Files\\x\\agent.exe";
  assert.deepEqual(execSpec(exe, ["--version"], "win32"), { file: exe, args: ["--version"], verbatim: false });
  assert.deepEqual(execSpec("/opt/My Agent/agent", ["--version"], "linux"), { file: "/opt/My Agent/agent", args: ["--version"], verbatim: false });
});

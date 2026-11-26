/**
 * The Accounts page's facts come from each CLI on this computer, and
 * only the modes a driver can keep are offered.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { describeAgents, parseCodexLogin, parseVersion, permissionsFor } from "../main/agents-info.mjs";

test("versions and codex's own login status are read, never guessed", () => {
  assert.equal(parseVersion("2.1.3 (Claude Code)\n"), "2.1.3");
  assert.equal(parseVersion("codex-cli 0.98.0"), "0.98.0");
  assert.equal(parseVersion(""), null);
  assert.equal(parseCodexLogin(0, "Logged in using your plan\n").state, "signed-in");
  assert.equal(parseCodexLogin(1, "Not logged in\n").state, "signed-out");
  assert.equal(parseCodexLogin(2, "error: unrecognized subcommand 'status'").state, "unknown");
});

test("Codex never offers Ask: headless, it cannot ask mid-run", () => {
  assert.deepEqual(permissionsFor("codex").modes.map((m) => m.id), ["edits", "read-only"]);
  assert.match(permissionsFor("codex").note, /can't ask mid-run/);
  assert.deepEqual(permissionsFor("claude").modes.map((m) => m.id), ["ask", "edits", "read-only"]);
  assert.deepEqual(permissionsFor("an-acp-agent").modes.map((m) => m.id), ["ask"]);
});

test("installed agents get their path, version and sign-in; missing ones run nothing", async () => {
  const ran = [];
  const exec = async (command, args) => {
    ran.push([command, ...args].join(" "));
    if (args.at(-1) === "--version") return { code: 0, out: command.includes("codex") ? "codex-cli 0.98.0" : "2.1.3 (Claude Code)" };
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
  assert.equal(claude.signIn.state, "unknown");
  assert.equal(claude.login, "claude");
  assert.equal(codex.path, "/opt/fake/codex --flag");
  assert.equal(codex.version, "0.98.0");
  assert.equal(codex.signIn.state, "signed-in");
  assert.equal(codex.login, "codex login");
  assert.equal(other.path, null);
  assert.deepEqual(ran, ["/opt/fake/claude --version", "/opt/fake/codex --flag --version", "/opt/fake/codex --flag login status"]);
});

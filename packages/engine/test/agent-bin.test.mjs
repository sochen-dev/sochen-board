import { test } from "node:test";
import assert from "node:assert/strict";
import { win32, posix } from "node:path";
import { agentEnv, commandFromLine, quoteWindowsArg, resolveAgentBinary, splitCommandLine, unwrapCmdShim, windowsCmdLine } from "../src/agent-bin.mjs";
import { resolveAgent } from "../src/acp.mjs";
import { claudeSpec } from "../src/drivers/claude.mjs";
import { codexSpec } from "../src/drivers/codex-exec.mjs";
import { fleetAgentCatalog } from "../src/fleet.mjs";

const { join } = win32;

// The shim npm wrote for Claude Code 2.1.289 on Windows, verbatim.
const CLAUDE_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*
`;

const NODE_SHIM = `@ECHO off
SETLOCAL
CALL :find_dp0
IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
)
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\opencode-ai\\bin\\cli.js" %*
`;

const fakeFs = (files) => ({
  exists: (p) => p in files,
  read: (p) => {
    if (!(p in files)) throw new Error("ENOENT");
    return files[p];
  },
});

test("an npm shim that wraps a native exe resolves to the exe itself", () => {
  const npm = "C:\\Users\\you\\AppData\\Roaming\\npm";
  const exe = join(npm, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
  const fs = fakeFs({ [join(npm, "claude.cmd")]: CLAUDE_SHIM, [exe]: "" });
  const found = resolveAgentBinary("claude", { env: { Path: npm, USERPROFILE: "C:\\Users\\you" }, platform: "win32", ...fs });
  assert.deepEqual(found, { command: exe, args: [], via: "shim" });
});

test("a node-script shim resolves to node plus the script", () => {
  const npm = "C:\\npm";
  const script = join(npm, "node_modules", "opencode-ai", "bin", "cli.js");
  const node = join("C:\\node", "node.exe");
  const shim = join(npm, "opencode.cmd");
  assert.deepEqual(unwrapCmdShim(shim, { ...fakeFs({ [shim]: NODE_SHIM, [script]: "" }), node }), {
    command: node,
    args: [script],
  });
});

test("a native installer outside PATH is still found", () => {
  const codex = join("C:\\Users\\you\\AppData\\Local", "Programs", "OpenAI", "Codex", "bin", "codex.exe");
  const found = resolveAgentBinary("codex", {
    env: { PATH: "C:\\Windows", USERPROFILE: "C:\\Users\\you", LOCALAPPDATA: "C:\\Users\\you\\AppData\\Local" },
    platform: "win32",
    ...fakeFs({ [codex]: "" }),
  });
  assert.equal(found?.command, codex);
});

test("an exe on PATH wins over a shim later on PATH", () => {
  const fs = fakeFs({ [join("C:\\a", "codex.exe")]: "", [join("C:\\b", "codex.cmd")]: "@echo off" });
  const found = resolveAgentBinary("codex", { env: { PATH: "C:\\a;C:\\b" }, platform: "win32", ...fs });
  assert.equal(found?.via, "exe");
});

test("a shim we cannot read through falls back to cmd.exe, which gets one fully quoted line", () => {
  const dir = "C:\\Users\\First Lást\\AppData\\Roaming\\npm";
  const shim = join(dir, "some-agent.cmd");
  const found = resolveAgentBinary("some-agent", { env: { PATH: dir }, platform: "win32", ...fakeFs({ [shim]: "@echo off\r\nweird" }) });
  assert.deepEqual(found, { command: shim, args: [], via: "cmd" });
  // cmd.exe /d /s /c strips the outer pair only: the path with a space stays one word.
  const line = windowsCmdLine(found.command, ["--acp", "a&b"]);
  assert.equal(line, '""C:\\Users\\First Lást\\AppData\\Roaming\\npm\\some-agent.cmd" "--acp" "a&b""');
  assert.equal(line.slice(1, -1), '"C:\\Users\\First Lást\\AppData\\Roaming\\npm\\some-agent.cmd" "--acp" "a&b"');
});

test("a Windows argument is quoted the way the C runtime splits it again", () => {
  assert.equal(quoteWindowsArg("plain"), '"plain"');
  assert.equal(quoteWindowsArg("C:\\Program Files\\x"), '"C:\\Program Files\\x"');
  assert.equal(quoteWindowsArg('say "hi"'), '"say \\"hi\\""');
  assert.equal(quoteWindowsArg("C:\\dir\\"), '"C:\\dir\\\\"', "a trailing backslash must not escape the closing quote");
  assert.equal(quoteWindowsArg('a\\"b'), '"a\\\\\\"b"');
  assert.equal(quoteWindowsArg(""), '""');
});

test("override command lines keep a quoted path with spaces as one word", () => {
  assert.deepEqual(splitCommandLine('"C:\\Program Files\\x\\agent.exe" acp', "win32"), ["C:\\Program Files\\x\\agent.exe", "acp"]);
  assert.deepEqual(splitCommandLine("C:\\tools\\agent.exe --acp  --x", "win32"), ["C:\\tools\\agent.exe", "--acp", "--x"]);
  assert.deepEqual(splitCommandLine('"C:\\Users\\O\'Brien\\a.exe" it\'s', "win32"), ["C:\\Users\\O'Brien\\a.exe", "it's"], "Windows: single quotes are text");
  assert.deepEqual(splitCommandLine('"/opt/My Agent/bin/agent" --acp', "linux"), ["/opt/My Agent/bin/agent", "--acp"]);
  assert.deepEqual(splitCommandLine("'/opt/My Agent/agent' a\\ b \"c \\\" d\"", "linux"), ["/opt/My Agent/agent", "a b", 'c " d']);
  assert.deepEqual(splitCommandLine('"" x', "linux"), ["", "x"]);
  assert.deepEqual(splitCommandLine("ends\\", "linux"), ["ends\\"]);
  assert.deepEqual(splitCommandLine("   ", "linux"), []);
  assert.equal(commandFromLine("  ", "win32"), null);
  assert.equal(commandFromLine(undefined, "linux"), null);
});

test("SOCHEN_CLAUDE, SOCHEN_CODEX and SOCHEN_ACP_* take a quoted path with spaces", (t) => {
  const keep = { ...process.env };
  t.after(() => {
    for (const key of ["SOCHEN_CLAUDE", "SOCHEN_CODEX", "SOCHEN_ACP_GOOSE"]) {
      if (keep[key] === undefined) delete process.env[key];
      else process.env[key] = keep[key];
    }
  });
  const exe = "C:\\Program Files\\x\\agent.exe";
  process.env.SOCHEN_CLAUDE = `"${exe}" --verbose`;
  process.env.SOCHEN_CODEX = `"${exe}"`;
  process.env.SOCHEN_ACP_GOOSE = `"${exe}" acp`;
  assert.deepEqual(claudeSpec(), { label: "claude code", command: exe, args: ["--verbose"], overridden: true });
  assert.deepEqual(codexSpec(), { label: "codex", command: exe, args: [], overridden: true });
  const goose = resolveAgent("goose");
  assert.deepEqual([goose.command, goose.args, goose.overridden], [exe, ["acp"], true]);
  const catalog = fleetAgentCatalog({ PATH: "", SOCHEN_CLAUDE: process.env.SOCHEN_CLAUDE });
  assert.ok(catalog.length > 0);
});

test("a missing agent resolves to null", () => {
  assert.equal(resolveAgentBinary("claude", { env: { PATH: "/usr/bin", HOME: "/home/you" }, platform: "linux", ...fakeFs({ [posix.join("/opt", "claude")]: "" }) }), null);
});

test("agents never inherit API keys or nesting markers, whatever their case", () => {
  const env = agentEnv({
    PATH: "x",
    ANTHROPIC_API_KEY: "sk-ant",
    openai_api_key: "sk-proj",
    CODEX_API_KEY: "k",
    CLAUDECODE: "1",
    CLAUDE_CODE_GIT_BASH_PATH: "C:\\Git\\bin\\bash.exe",
  });
  assert.deepEqual(env, { PATH: "x", CLAUDE_CODE_GIT_BASH_PATH: "C:\\Git\\bin\\bash.exe" });
});

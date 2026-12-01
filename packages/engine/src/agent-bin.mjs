/**
 * Finding an agent's real executable, and the environment it runs in.
 *
 * Windows is the hard case. Agents arrive as npm `.cmd` shims, native
 * installers that never touch PATH, or both. Node refuses to spawn a
 * `.cmd` without a shell, and a shell re-parses every argument. So we
 * look through the shim to the program it runs, usually a native
 * `.exe`, and spawn that directly with an argument array: no shell, no
 * quoting, no `%VAR%` expansion.
 *
 * The environment matters as much as the binary. An `ANTHROPIC_API_KEY`
 * or `OPENAI_API_KEY` in the parent silently switches an agent from the
 * user's subscription to pay-per-token API billing, and one vendor's key
 * has no business in another vendor's agent. So a launched agent sees
 * only its own key variables (launchEnv, from the agent registry), and
 * never the markers that make Claude Code refuse to start inside another
 * Claude Code session.
 */
import { existsSync, readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import { agentEntry, knownKeyEnv, loginKeyEnv } from "./agents/registry.mjs";

/** Where native installers put agents without adding them to PATH. */
function extraDirs(name, env, platform) {
  const { join } = platform === "win32" ? win32 : posix;
  const home = env.USERPROFILE || env.HOME || "";
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
    if (name === "claude") return [join(home, ".local", "bin")];
    if (name === "codex") return [join(local, "Programs", "OpenAI", "Codex", "bin")];
    return [];
  }
  if (name === "claude") return [join(home, ".local", "bin"), join(home, ".claude", "local")];
  return [join(home, ".local", "bin")];
}

/** Windows env names are case-insensitive; a copied env object is not. */
function lookup(env, key) {
  const hit = Object.keys(env).find((k) => k.toUpperCase() === key);
  return hit === undefined ? undefined : env[hit];
}

/**
 * The program an npm `.cmd` shim runs, or null.
 *
 * npm writes one of two shapes: a direct call to a bundled executable
 * (`"%dp0%\node_modules\…\claude.exe" %*`) or node plus a script
 * (`"%_prog%" "%dp0%\node_modules\…\cli.js" %*`).
 */
export function unwrapCmdShim(shimPath, { read = readFileSync, exists = existsSync, node = null } = {}) {
  let text;
  try {
    text = read(shimPath, "utf8");
  } catch {
    return null;
  }
  const dir = win32.dirname(shimPath);
  const local = (raw) => win32.resolve(dir, raw.replace(/^%~?dp0%?\\?/i, ""));
  const exe = text.match(/"(%~?dp0%?\\[^"]+\.exe)"/i);
  if (exe) {
    const path = local(exe[1]);
    if (exists(path)) return { command: path, args: [] };
  }
  const script = text.match(/"(%~?dp0%?\\[^"]+\.[cm]?js)"/i);
  if (script && node) {
    const path = local(script[1]);
    if (exists(path)) return { command: node, args: [path] };
  }
  return null;
}

/**
 * Resolve an agent name to `{ command, args, via }`, or null when it is
 * not installed. `via` says how it was found, for doctor-style reports.
 */
export function resolveAgentBinary(
  name,
  { env = process.env, platform = process.platform, exists = existsSync, read = readFileSync } = {},
) {
  const { join, delimiter } = platform === "win32" ? win32 : posix;
  const path = lookup(env, "PATH") ?? "";
  const dirs = [...path.split(delimiter).filter(Boolean), ...extraDirs(name, env, platform)];

  if (platform !== "win32") {
    for (const dir of dirs) {
      const candidate = join(dir, name);
      if (exists(candidate)) return { command: candidate, args: [], via: "path" };
    }
    return null;
  }

  const node = dirs.map((d) => join(d, "node.exe")).find((p) => exists(p)) ?? null;
  for (const dir of dirs) {
    const exe = join(dir, `${name}.exe`);
    if (exists(exe)) return { command: exe, args: [], via: "exe" };
    const shim = join(dir, `${name}.cmd`);
    if (exists(shim)) {
      const inner = unwrapCmdShim(shim, { read, exists, node });
      if (inner) return { ...inner, via: "shim" };
      // spawnAgent runs a .cmd through cmd.exe, with the line quoted for it (windowsCmdLine).
      return { command: shim, args: [], via: "cmd" };
    }
  }
  return null;
}

/**
 * One argument for a Windows program's command line, quoted the way the
 * C runtime splits it again (backslashes are literal unless they come
 * before a quote). Always quoted, so cmd.exe treats `&`, `|`, `<`, `>`
 * and `^` inside it as text.
 */
export function quoteWindowsArg(arg) {
  const text = String(arg);
  return `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/**
 * The single argument `cmd.exe /d /s /c` gets for a program and its
 * arguments, every part quoted, spawned with windowsVerbatimArguments.
 * `/s` strips exactly the outer pair of quotes, leaving
 * `"C:\Users\First Last\…\x.cmd" "arg"`, so a path with a space stays
 * one word. (Node's own quoting of a separate argument would be stripped
 * by /s instead, splitting the path at its space.)
 */
export function windowsCmdLine(command, args = []) {
  return `"${[command, ...args].map(quoteWindowsArg).join(" ")}"`;
}

/**
 * A command line from an environment variable or a person (SOCHEN_CLAUDE,
 * SOCHEN_CODEX, SOCHEN_ACP_*, a custom ACP command), split into words
 * with quotes honoured: `"C:\Program Files\x\agent.exe" acp` is two
 * words. On Windows only double quotes group and a backslash is a path
 * separator; elsewhere single quotes group too, and a backslash escapes
 * the next character (inside double quotes, only `"`, `\`, `$` and `` ` ``).
 */
export function splitCommandLine(text, platform = process.platform) {
  const s = String(text ?? "");
  const win = platform === "win32";
  const words = [];
  let word = null;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
      i++;
      continue;
    }
    word ??= "";
    if (c === '"') {
      for (i++; i < s.length && s[i] !== '"'; i++) {
        if (!win && s[i] === "\\" && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) i++;
        word += s[i];
      }
      i++;
    } else if (!win && c === "'") {
      for (i++; i < s.length && s[i] !== "'"; i++) word += s[i];
      i++;
    } else if (!win && c === "\\" && i + 1 < s.length) {
      word += s[i + 1];
      i += 2;
    } else {
      word += c;
      i++;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

/** `{ command, args }` from an override variable's value, or null when it is empty. */
export function commandFromLine(text, platform = process.platform) {
  const [command, ...args] = splitCommandLine(text, platform);
  return command ? { command, args } : null;
}

/** Variables a launched agent must never inherit (compared case-insensitively). */
export const STRIPPED_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "GEMINI_API_KEY",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
];

/**
 * Keys a command the person named never gets: GEMINI_API_KEY belongs to
 * Antigravity in API-key mode. Everything else in the app's environment
 * reaches such a command as it is, and the pages say so.
 */
export const HELD_ENV = ["GEMINI_API_KEY"];

/** The environment for a command the person named: `base` and `extra`, minus held keys it was not given. */
export function acpEnv(base = process.env, extra = {}, pass = []) {
  const allowed = new Set(pass.map((k) => k.toUpperCase()));
  const drop = new Set(HELD_ENV.filter((k) => !allowed.has(k)));
  const env = {};
  for (const [key, value] of Object.entries({ ...base, ...extra })) {
    if (!drop.has(key.toUpperCase())) env[key] = value;
  }
  return env;
}

/**
 * The key variables an agent from the registry may see: its own account
 * tokens (`loginEnv`) always, and its own API keys (`passEnv`, from its
 * policy) only when it is signed in with an API key.
 */
export function ownEnvOf(id, passEnv = []) {
  const entry = agentEntry(id);
  if (!entry) return null;
  if (entry.anyApiKey) {
    // Runs on the person's own keys: every pay-per-use key, no other agent's sign-in token.
    const logins = new Set(loginKeyEnv().map((k) => k.toUpperCase()));
    return [...entry.loginEnv, ...knownKeyEnv().filter((k) => !logins.has(k.toUpperCase()))];
  }
  return [...entry.loginEnv, ...passEnv.filter((k) => entry.apiKeyEnv.includes(k))];
}

/**
 * The environment for an agent from the registry: `base` and `extra`
 * with every known vendor key variable removed except the agent's own
 * (`own`, from ownEnvOf), and without the markers that stop Claude Code
 * starting inside another Claude Code session. Compared case-insensitively.
 */
export function scopedEnv(base = process.env, extra = {}, own = []) {
  const keep = new Set(own.map((k) => k.toUpperCase()));
  const drop = new Set([...knownKeyEnv(), ...STRIPPED_ENV].map((k) => k.toUpperCase()).filter((k) => !keep.has(k)));
  const env = {};
  for (const [key, value] of Object.entries({ ...base, ...extra })) {
    if (!drop.has(key.toUpperCase())) env[key] = value;
  }
  return env;
}

/**
 * The environment for launching fleet agent `id`; a command not in the
 * registry keeps acpEnv's. `withLogin: false` (a command the person put in
 * place of the agent's own) also drops the agent's login token.
 */
export function launchEnv(id, { base = process.env, extra = {}, passEnv = [], withLogin = true } = {}) {
  let own = ownEnvOf(id, passEnv);
  if (own && !withLogin) {
    const logins = new Set(loginKeyEnv().map((k) => k.toUpperCase()));
    own = own.filter((k) => !logins.has(k.toUpperCase()));
  }
  return own ? scopedEnv(base, extra, own) : acpEnv(base, extra, passEnv);
}

/** A copy of `base` that is safe to hand to an agent. */
export function agentEnv(base = process.env, extra = {}) {
  const drop = new Set(STRIPPED_ENV);
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (!drop.has(key.toUpperCase())) env[key] = value;
  }
  return { ...env, ...extra };
}

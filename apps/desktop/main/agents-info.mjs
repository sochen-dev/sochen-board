/**
 * What the Accounts page knows about each agent, all of it read from the
 * agent's own CLI on this computer:
 *
 *   - where its binary is (agent-bin's lookup, the same one a launch uses);
 *   - its version (`<cli> --version`);
 *   - whether it is signed in, only where the CLI itself reports that
 *     (`codex login status`, `claude auth status`). A version too old to
 *     have the command reads as not reported; the page never guesses and
 *     never looks at the agent's files.
 *
 * For an agent that is not installed: its maker's install command and docs
 * (from the agent registry), for the person to run. Nothing is installed.
 *
 * Nothing is run at start-up: only when the page asks. Every command runs
 * with agentEnv, so no API key reaches it.
 */
import { execFile } from "node:child_process";
import { agentEnv, commandFromLine, resolveAgentBinary, windowsCmdLine } from "@sochen/engine/agent-bin.mjs";
import { FLEET_AGENTS } from "@sochen/engine/fleet.mjs";
import { agentEntry, installFor, keysSet } from "@sochen/engine/agents/registry.mjs";

/**
 * What each agent may do, per its driver: only modes the driver can
 * really enforce are offered. Codex's headless run cannot ask mid-run.
 */
export const PERMISSIONS = {
  claude: {
    modes: [
      { id: "ask", label: "Ask before edits", hint: "Whatever it would ask comes to you: the app, the tray or the pill." },
      { id: "edits", label: "Edits in its worktree", hint: "File edits in its folder go ahead; anything else still asks." },
      { id: "read-only", label: "Read-only", hint: "Plan mode: it reads and answers, and edits nothing." },
    ],
    note: null,
  },
  codex: {
    modes: [
      { id: "edits", label: "Edits in its sandbox", hint: "Writes inside its folder, in Codex's own sandbox." },
      { id: "read-only", label: "Read-only", hint: "Codex's read-only sandbox." },
    ],
    note: "Runs in its sandbox; can't ask mid-run. Sochen Board checks the tests after each turn instead.",
  },
  acp: {
    modes: [{ id: "ask", label: "Ask before edits", hint: "It asks through the protocol, and you answer here." }],
    note: "Agents over ACP run with Ask only: the protocol has no common way to set a mode.",
  },
  // Kept in its read-only mode by the ACP driver (the registry's askMode).
  "codex-acp": {
    modes: [{ id: "ask", label: "Ask before edits", hint: "Edits ask you; commands run in its read-only sandbox without asking, and ask before they write or reach the network." }],
    note: "Kept in Codex's read-only mode: it asks before every edit, not before a command that only reads.",
  },
};

export const permissionsFor = (id) => PERMISSIONS[id] ?? PERMISSIONS[FLEET_AGENTS[id]?.driver === "acp" ? "acp" : id] ?? PERMISSIONS.acp;

/** The commands a person runs to sign in, in their own terminal, from the registry. */
export const LOGIN = Object.fromEntries(
  Object.keys(FLEET_AGENTS).map((id) => [id, agentEntry(id)?.signIn.command ?? null]).filter(([, command]) => command),
);

const list = (names) => names.join(", ");

/**
 * Which key variables reach an agent, in a sentence: only its own, from
 * its registry entry and how it is signed in now (`passEnv`).
 */
export function envNote(id, passEnv = []) {
  const entry = agentEntry(id);
  if (!entry) return "A command you named starts with this app's environment as it is, API key variables included (all but GEMINI_API_KEY, which only Antigravity gets).";
  const passed = [...entry.loginEnv, ...passEnv.filter((k) => entry.apiKeyEnv.includes(k))];
  const held = entry.apiKeyEnv.filter((k) => !passed.includes(k));
  if (entry.kind === "native") return `API key variables are removed before it starts, so it uses your plan${passed.length ? `; it keeps its own ${list(passed)}` : ""}.`;
  const parts = [];
  if (passed.length) parts.push(`It gets its own ${list(passed)}`);
  if (held.length) parts.push(`${list(held)} ${held.length > 1 ? "reach" : "reaches"} it only once it is signed in with an API key`);
  parts.push("other vendors' API key variables are removed before it starts");
  const text = parts.join("; ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

/** "claude 2.1.3 (Claude Code)" → "2.1.3"; otherwise the first line, short. */
export function parseVersion(text) {
  const out = String(text ?? "").trim();
  const m = /\b(\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?)\b/.exec(out);
  if (m) return m[1];
  return out.split(/\r?\n/)[0].slice(0, 40) || null;
}

/** `codex login status`: its exit code and words are the only source. */
export function parseCodexLogin(code, text) {
  const out = String(text ?? "").trim();
  if (code === 0 && /logged in/i.test(out) && !/not logged in/i.test(out)) {
    return { state: "signed-in", detail: out.split(/\r?\n/)[0].slice(0, 120), source: "codex login status" };
  }
  if (/not logged in/i.test(out)) return { state: "signed-out", detail: "Not logged in", source: "codex login status" };
  return { state: "unknown", detail: "codex did not say", source: "codex login status" };
}

/**
 * `claude auth status`: JSON with `loggedIn`, and exit code 0 only when
 * signed in (Claude Code's CLI reference). Only the yes or no and the
 * kind of sign-in are kept; nothing else it prints is read.
 */
export function parseClaudeAuth(code, text) {
  let status = null;
  try {
    const out = String(text ?? "");
    status = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
  } catch {
    status = null;
  }
  if (typeof status?.loggedIn !== "boolean") {
    return { state: "unknown", detail: "This version of Claude Code does not report its sign-in; if a task asks you to log in, run claude and sign in there.", source: null };
  }
  if (!status.loggedIn || code !== 0) return { state: "signed-out", detail: "Not signed in", source: "claude auth status" };
  const how = { "claude.ai": "with your Claude account", oauth_token: "with a Claude sign-in token", api_key: "with an API key" }[status.authMethod];
  return { state: "signed-in", detail: how ? `Signed in ${how}` : "Signed in", source: "claude auth status" };
}

/**
 * How a CLI is run for `--version` and the like: directly, or on Windows,
 * a .cmd shim (or a bare name) through cmd.exe with one quoted line, as
 * the engine's spawnAgent does, so a profile folder with a space works.
 */
export function execSpec(command, args, platform = process.platform) {
  if (platform !== "win32" || /\.(exe|com)$/i.test(command)) return { file: command, args, verbatim: false };
  return { file: "cmd.exe", args: ["/d", "/s", "/c", windowsCmdLine(command, args)], verbatim: true };
}

function run(command, args, { timeout = 6_000 } = {}) {
  const spec = execSpec(command, args);
  return new Promise((resolve) => {
    execFile(spec.file, spec.args, { timeout, windowsHide: true, windowsVerbatimArguments: spec.verbatim, env: agentEnv(process.env), maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, out: `${stdout ?? ""}${stderr ?? ""}` });
    });
  });
}

/** The binary a fleet agent launches with, or null. */
function binaryOf(id, env) {
  const override = id === "claude" ? env.SOCHEN_CLAUDE : id === "codex" ? env.SOCHEN_CODEX : null;
  const parsed = commandFromLine(override);
  if (parsed) return { ...parsed, via: "override" };
  const name = agentEntry(id)?.launch.command;
  if (!name || name === "npx") return null;
  return resolveAgentBinary(name, { env });
}

/**
 * Describe the agents in `catalog` (fleetAgentCatalog()). Only agents
 * that are installed get their CLI run.
 */
export async function describeAgents(catalog, { env = process.env, exec = run, platform = process.platform, policy = () => ({}) } = {}) {
  return Promise.all(
    catalog.map(async (a) => {
      const perms = permissionsFor(a.id);
      const entry = agentEntry(a.id);
      const info = {
        ...a,
        path: null,
        version: null,
        signIn: null,
        login: LOGIN[a.id] ?? null,
        signInHow: entry?.signIn.description ?? null,
        // The maker's install command for this platform, to copy; never run here.
        install: entry && !a.available ? installFor(entry, platform) : null,
        // Names of its own key variables that are set; never their values.
        keysSet: entry ? keysSet(entry, env) : [],
        envNote: envNote(a.id, policy(a.id)?.passEnv ?? []),
        permissions: perms.modes,
        permissionNote: perms.note,
      };
      if (!a.available) return info;
      // An adapter that only runs on an API key from the environment is not
      // ready until one is set; the page says which, never its value.
      if (entry && entry.policy.plan === null && !entry.signIn.command && entry.apiKeyEnv.length && !info.keysSet.length) {
        info.signIn = { state: "signed-out", detail: `No API key: set ${entry.apiKeyEnv.join(" or ")}`, source: null };
      }
      const bin = binaryOf(a.id, env);
      if (!bin) return info;
      info.path = bin.args?.length ? `${bin.command} ${bin.args.join(" ")}` : bin.command;
      const version = await exec(bin.command, [...(bin.args ?? []), "--version"]);
      info.version = version.code === 0 ? parseVersion(version.out) : null;
      if (a.id === "codex") {
        const status = await exec(bin.command, [...(bin.args ?? []), "login", "status"]);
        info.signIn = parseCodexLogin(status.code, status.out);
      } else if (a.id === "claude") {
        const status = await exec(bin.command, [...(bin.args ?? []), "auth", "status"]);
        info.signIn = parseClaudeAuth(status.code, status.out);
      }
      return info;
    }),
  );
}

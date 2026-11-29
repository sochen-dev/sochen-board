/**
 * What the Accounts page knows about each agent, all of it read from the
 * agent's own CLI on this computer:
 *
 *   - where its binary is (agent-bin's lookup, the same one a launch uses);
 *   - its version (`<cli> --version`);
 *   - whether it is signed in, only where the CLI itself reports that
 *     (`codex login status`). Claude Code has no status command to ask, so
 *     the page says so rather than guess, and never looks at its files.
 *
 * Nothing is run at start-up: only when the page asks. Every command runs
 * with agentEnv, so no API key reaches it.
 */
import { execFile } from "node:child_process";
import { agentEnv, resolveAgentBinary } from "@sochen/engine/agent-bin.mjs";
import { ACP_AGENTS, FLEET_AGENTS } from "@sochen/engine/fleet.mjs";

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
};

export const permissionsFor = (id) => PERMISSIONS[id] ?? PERMISSIONS[FLEET_AGENTS[id]?.driver === "acp" ? "acp" : id] ?? PERMISSIONS.acp;

/** The commands a person runs to sign in, in their own terminal. */
export const LOGIN = { claude: "claude", codex: "codex login", antigravity: "agy" };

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

function run(command, args, { timeout = 6_000 } = {}) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout, windowsHide: true, env: agentEnv(process.env), maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, out: `${stdout ?? ""}${stderr ?? ""}` });
    });
  });
}

/** The binary a fleet agent launches with, or null. */
function binaryOf(id, env) {
  const override = id === "claude" ? env.SOCHEN_CLAUDE : id === "codex" ? env.SOCHEN_CODEX : null;
  if (override) {
    const [command, ...args] = override.trim().split(/\s+/);
    return { command, args, via: "override" };
  }
  const entry = FLEET_AGENTS[id];
  const name = id === "claude" || id === "codex" ? id : ACP_AGENTS[entry?.acp]?.command;
  if (!name || name === "npx") return null;
  return resolveAgentBinary(name, { env });
}

/**
 * Describe the agents in `catalog` (fleetAgentCatalog()). Only agents
 * that are installed get their CLI run.
 */
export async function describeAgents(catalog, { env = process.env, exec = run } = {}) {
  return Promise.all(
    catalog.map(async (a) => {
      const perms = permissionsFor(a.id);
      const info = { ...a, path: null, version: null, signIn: null, login: LOGIN[a.id] ?? null, permissions: perms.modes, permissionNote: perms.note };
      if (!a.available) return info;
      const bin = binaryOf(a.id, env);
      if (!bin) return info;
      info.path = bin.args?.length ? `${bin.command} ${bin.args.join(" ")}` : bin.command;
      const version = await exec(bin.command, [...(bin.args ?? []), "--version"]);
      info.version = version.code === 0 ? parseVersion(version.out) : null;
      if (a.id === "codex") {
        const status = await exec(bin.command, [...(bin.args ?? []), "login", "status"]);
        info.signIn = parseCodexLogin(status.code, status.out);
      } else if (a.id === "claude") {
        info.signIn = { state: "unknown", detail: "Claude Code has no command that reports its sign-in; if it asks, run claude and sign in there.", source: null };
      }
      return info;
    }),
  );
}

/**
 * Official launches only.
 *
 * Every ACP preset must launch what its maker publishes: the entry in the
 * official ACP registry (a trimmed snapshot of it is committed next to
 * this file, refreshed by `scripts/refresh-agent-registry.mjs`), or, where
 * the maker's own docs say something else, an allowlisted launch with the
 * reason and the page that says so.
 *
 * Some launches are refused outright, as presets, overrides and commands
 * a person names alike: options and adapters that copy one agent's login
 * into another program, and community adapters that wrap a vendor's
 * agent without the vendor.
 */
import { REGISTRY } from "./registry.mjs";

export const REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

/**
 * Presets whose launch differs from the registry's entry, or which have
 * none, each with why and the maker's page that gives the launch used.
 */
export const OFFICIAL_ALLOWLIST = {
  antigravity: {
    reason: "The registry ships Google's ACP server as a separate download; the Antigravity CLI's own docs start the same server as `agy acp`, from the CLI the person installed.",
    source: "https://antigravity.google/docs/ide/extensions/acp/",
  },
  cursor: {
    reason: "The registry's package names the binary cursor-agent; Cursor's docs name the installed CLI `agent` (formerly cursor-agent) and its ACP server `agent acp`.",
    source: "https://cursor.com/docs/cli/acp",
  },
  qwen: {
    reason: "The registry adds --experimental-skills, an experimental feature; Qwen Code's own docs launch `qwen --acp`.",
    source: "https://qwenlm.github.io/qwen-code-docs/en/users/integration-zed/",
  },
  grok: {
    reason: "The registry runs `grok agent stdio`; Grok Build's docs add `--no-auto-update` when ACP runs in scripts, CI or other automated environments, which a queued or workflow task is.",
    source: "https://docs.grok.com/build/cli/headless-scripting",
  },
  hermes: {
    reason: "Not in the ACP registry; Hermes Agent's docs start its ACP mode with `hermes acp`.",
    source: "https://hermes-agent.nousresearch.com/docs/user-guide/features/acp",
  },
  openclaw: {
    reason: "Not in the ACP registry; OpenClaw's docs start its ACP bridge with `openclaw acp`.",
    source: "https://docs.openclaw.ai/cli/acp",
  },
};

/**
 * Registry entries that are never offered: community adapters around a
 * vendor's agent, an archived CLI, and an entry that is not a coding agent.
 */
export const DENIED_REGISTRY_IDS = {
  "amp-acp": "a third-party adapter, not Amp's own",
  "glm-acp-agent": "a third-party adapter around a coding plan",
  "pi-acp": "a third-party adapter",
  kimi: "archived by Moonshot AI; Kimi Code replaces it",
  "agoragentic-acp": "an agent marketplace, not a coding agent",
};

/** npm packages and binaries refused in any launch, with why. */
export const DENIED_PROGRAMS = {
  "amp-acp": DENIED_REGISTRY_IDS["amp-acp"],
  "glm-acp-agent": DENIED_REGISTRY_IDS["glm-acp-agent"],
  "pi-acp": DENIED_REGISTRY_IDS["pi-acp"],
  "agoragentic-mcp": DENIED_REGISTRY_IDS["agoragentic-acp"],
  "agy-acp": "an unofficial adapter around Antigravity's login",
};

/** Options that copy another program's login. */
export const DENIED_OPTIONS = [
  { pattern: /^--from-(codex|claude|chatgpt|openai|gemini|antigravity|copilot|cursor|kiro|qwen|kimi|devin|grok|xai|auggie|augment|qoder)\b/i, why: "it copies another CLI's login" },
  { pattern: /^--(import|reuse|copy|borrow)-(login|auth|token|credentials|session)\b/i, why: "it copies another program's login" },
];

/** "@scope/name@1.2.3" or "name@1.2.3" → "@scope/name" or "name". */
export const packageName = (spec) => String(spec).replace(/^(@[^/]+\/[^@]+|[^@]+)@.*$/, "$1");

/** A path's last part without "./", directories or ".exe": what a person types. */
export const programName = (cmd) => String(cmd).split(/[\\/]/).pop().replace(/\.(exe|cmd|bat)$/i, "");

/**
 * Every name a launch word could be a denied program by, lowercased (Windows
 * matches names in any case): the word itself as a package or a program,
 * the value of an option (`--package=amp-acp`), and each folder or file
 * in a path (`node …/amp-acp/index.js`), without a version or extension.
 */
function namesIn(word) {
  const values = [word, ...(word.includes("=") ? [word.slice(word.indexOf("=") + 1)] : [])];
  const out = new Set();
  for (const value of values) {
    out.add(programName(packageName(value)).toLowerCase());
    for (const part of value.split(/[\\/]/)) {
      if (part) out.add(packageName(part).replace(/\.(exe|cmd|bat|ps1|js|mjs|cjs)$/i, "").toLowerCase());
    }
  }
  return out;
}

/** Why a launch `{ command, args }` is refused, or null. */
export function launchRefusal({ command, args = [] }) {
  const words = [command, ...args].map(String);
  for (const word of words) {
    for (const { pattern, why } of DENIED_OPTIONS) {
      const flag = word.split("=")[0];
      if (pattern.test(flag)) return `Sochen Board does not launch ${flag}: ${why}. Sign in to each agent in its own CLI.`;
    }
    for (const name of namesIn(word)) {
      if (Object.hasOwn(DENIED_PROGRAMS, name)) return `Sochen Board does not launch ${name}: ${DENIED_PROGRAMS[name]}.`;
    }
  }
  return null;
}

/** The fields the checks need from the registry's JSON. */
export function trimRegistry(raw, { fetched = null } = {}) {
  const agents = (raw?.agents ?? []).map((a) => {
    const d = a.distribution ?? {};
    const out = { id: a.id, name: a.name, version: a.version ?? null, source: a.repository ?? a.website ?? null };
    if (d.npx) out.npx = { package: d.npx.package, args: d.npx.args ?? [], ...(d.npx.env && Object.keys(d.npx.env).length ? { env: d.npx.env } : {}) };
    if (d.uvx) out.uvx = { package: d.uvx.package, args: d.uvx.args ?? [] };
    if (d.binary) {
      const platforms = Object.keys(d.binary).sort();
      const one = d.binary["linux-x86_64"] ?? d.binary[platforms[0]];
      out.binary = { cmd: one.cmd, args: one.args ?? [], platforms };
    }
    return out;
  });
  agents.sort((a, b) => a.id.localeCompare(b.id));
  return { source: REGISTRY_URL, fetched, agents };
}

const sameArgs = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * How a registry entry's launch matches the official one in `snapshot`:
 * `{ ok, how, note }`. `how` is "npx" (the same package, run by npx),
 * "binary" (the same program and arguments), "package" (the program the
 * same npm package installs, with the same arguments), "allowlisted", or
 * null when it does not match.
 */
export function matchOfficial(entry, snapshot, { allowlist = OFFICIAL_ALLOWLIST } = {}) {
  const official = entry.acpRegistry ? snapshot.agents.find((a) => a.id === entry.acpRegistry) : null;
  const { command, args } = entry.launch;
  if (official) {
    if (command === "npx" && official.npx) {
      const [, spec, ...rest] = args;
      if (args[0] === "-y" && packageName(spec) === packageName(official.npx.package) && sameArgs(rest, official.npx.args)) {
        const pinned = spec.slice(packageName(spec).length + 1) || null;
        const latest = official.npx.package.slice(packageName(official.npx.package).length + 1) || null;
        return { ok: true, how: "npx", note: pinned !== latest ? `pinned ${pinned}; the registry has ${latest}` : null };
      }
    }
    if (official.binary && programName(official.binary.cmd) === command && sameArgs(args, official.binary.args)) {
      return { ok: true, how: "binary", note: null };
    }
    if (official.npx && entry.package && entry.package === packageName(official.npx.package) && sameArgs(args, official.npx.args)) {
      return { ok: true, how: "package", note: null };
    }
  }
  if (Object.hasOwn(allowlist, entry.id)) return { ok: true, how: "allowlisted", note: allowlist[entry.id].reason };
  return { ok: false, how: null, note: official ? `does not match the registry's "${official.id}"` : `"${entry.acpRegistry}" is not in the registry` };
}

/** Every ACP preset with its match against `snapshot`. */
export const officialReport = (snapshot, registry = REGISTRY) =>
  registry.filter((e) => e.kind === "acp").map((e) => ({ id: e.id, ...matchOfficial(e, snapshot) }));

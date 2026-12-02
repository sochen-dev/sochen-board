/**
 * Agents that speak ACP, the Agent Client Protocol, over stdio.
 *
 * ACP is the universal connector: one client implementation drives any
 * agent that speaks it — coding agents (OpenCode, Goose, Kiro…)
 * and personal assistants alike (Hermes and OpenClaw both ship an `acp`
 * mode whose permission requests carry real approvals). This module
 * knows how to launch them and how to record what they said.
 *
 * Claude Code and Codex have native drivers (drivers/claude.mjs,
 * drivers/codex-exec.mjs) that run the user's own CLI on their own
 * login. Their ACP adapters are listed too, for people who bring an API
 * key: the adapters authenticate through SDKs whose terms do not cover
 * routing a personal subscription through someone else's app.
 */
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { appendFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { commandFromLine, splitCommandLine, windowsCmdLine } from "./agent-bin.mjs";
import { REGISTRY, launchFor } from "./agents/registry.mjs";

/** Where recorded ACP sessions land. */
export const acpArchiveDir = () => join(homedir(), ".sochen", "acp");

/**
 * Agents that speak ACP over stdio, by short name, from the agent
 * registry (agents/registry.mjs). Adapters fetched with npx are pinned,
 * so a launch is the version that was reviewed. `fixed` presets take no
 * override: Antigravity is always Google's own ACP server.
 */
export const AGENTS = Object.fromEntries(
  REGISTRY.filter((e) => e.kind === "acp").map((e) => {
    const { command, args, env } = launchFor(e);
    return [e.acpKey, { label: e.label, command, args, ...(env ? { env } : {}), ...(e.fixed ? { fixed: true } : {}) }];
  }),
);

/**
 * Resolve an agent key, or a raw command line, into a launch spec.
 * A raw command is labelled by its script or binary name, so
 * "node test/fake-acp-agent.mjs" reads as "fake-acp-agent".
 */
export function resolveAgent(agent) {
  if (AGENTS[agent]) {
    // SOCHEN_ACP_HERMES="…" swaps the launch command for a known
    // agent — a custom install, a wrapper, a pinned version — while it
    // keeps its name everywhere it's shown.
    const override = AGENTS[agent].fixed ? null : commandFromLine(process.env[`SOCHEN_ACP_${agent.toUpperCase()}`]);
    if (override) {
      // Not the agent's own launch: it gets no login token of the agent's (agent-bin's launchEnv).
      return { label: AGENTS[agent].label, ...override, overridden: true };
    }
    return AGENTS[agent];
  }
  const parts = splitCommandLine(agent);
  if (!parts.length) parts.push(String(agent));
  const named = parts.length > 1 ? parts.at(-1) : parts[0];
  const label =
    named
      .split(/[\\/]/)
      .pop()
      .replace(/\.[a-z]+$/i, "") || String(agent);
  return { label, command: parts[0], args: parts.slice(1) };
}

/**
 * Launch an agent as a child process.
 *
 * A resolved executable is spawned directly everywhere (see
 * agent-bin.mjs). An unresolved Windows `.cmd` shim (or a bare name
 * that may be one) still needs cmd.exe, and a shell handed a *separate*
 * args array concatenates them unescaped (Node's DEP0190), so for that
 * case alone we build the one line cmd.exe reads, every part quoted
 * (windowsCmdLine), and pass it verbatim.
 */
export function spawnAgent(spec, cwd, env = process.env) {
  const stdio = ["pipe", "pipe", "pipe"];
  // Agents that read $PWD (as Claude Code does) must see the launch
  // directory there, not the shell Sochen Board happened to start from.
  const childEnv = { ...env, PWD: cwd };
  delete childEnv.OLDPWD;
  if (process.platform !== "win32" || /\.exe$/i.test(spec.command)) {
    return spawn(spec.command, spec.args, { cwd, stdio, env: childEnv, windowsHide: true });
  }
  const line = windowsCmdLine(spec.command, spec.args);
  return spawn("cmd.exe", ["/d", "/s", "/c", line], { cwd, stdio, env: childEnv, windowsHide: true, windowsVerbatimArguments: true });
}

// Headers whose value is a credential: an MCP server's bearer token, a key, a cookie.
const SECRET_HEADER = /^(authorization|proxy-authorization|x-api-key|api-key|cookie|x-sochen-token)$/i;
const REDACTED = "[redacted]";
// A cheap look at a frame's JSON before walking it: most frames carry none of these.
const MAYBE_SECRET = /authorization|api-key|cookie|bearer|x-sochen-token/i;

/**
 * `msg` with every credential in it replaced: the value of a header named
 * as one (as `{ name, value }`, as ACP's `mcpServers[].headers` are, or as
 * a key of a `headers` object), and any "Bearer …" string. Recordings and
 * the thread never hold an MCP server's token. Returns `msg` itself when
 * there is nothing to take out.
 */
export function redactSecrets(msg) {
  if (!MAYBE_SECRET.test(JSON.stringify(msg) ?? "")) return msg;
  const walk = (v, key = null) => {
    if (typeof v === "string") return /^bearer\s+\S/i.test(v.trim()) ? `Bearer ${REDACTED}` : v;
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (!v || typeof v !== "object") return v;
    const out = {};
    const named = typeof v.name === "string" && SECRET_HEADER.test(v.name) && "value" in v;
    for (const [k, x] of Object.entries(v)) {
      if (named && k === "value") out[k] = REDACTED;
      else if (key === "headers" && SECRET_HEADER.test(k)) out[k] = REDACTED;
      else out[k] = walk(x, k);
    }
    return out;
  };
  return walk(msg);
}

/**
 * A recorder writes one line per frame, plus a header, in batches. It is
 * append-only and never blocks the session: a failed write loses the
 * recording, never the work. The file is the owner's only (0600: it holds
 * the whole conversation), and no frame in it carries a credential
 * (redactSecrets).
 */
export class Recorder {
  constructor(file, header, { everyMs = 100, maxBytes = 64 * 1024 } = {}) {
    this.file = file;
    this.everyMs = everyMs;
    this.maxBytes = maxBytes;
    this.pending = [];
    this.bytes = 0;
    this.timer = null;
    this.inflight = 1;
    // The mode applies when the file is made; chmod covers one that was already there.
    this.chain = appendFile(file, JSON.stringify(header) + "\n", { mode: 0o600 })
      .then(() => chmod(file, 0o600))
      .catch(() => {})
      .finally(() => this.inflight--);
  }
  /**
   * Frames are written together every 100 ms (or each 64 KB), not one
   * write each: an agent streaming 200 messages a second was 200 appends.
   */
  frame(dir, msg) {
    let line = JSON.stringify({ t: new Date().toISOString(), dir, msg }) + "\n";
    if (MAYBE_SECRET.test(line)) line = JSON.stringify({ t: new Date().toISOString(), dir, msg: redactSecrets(msg) }) + "\n";
    this.pending.push(line);
    this.bytes += line.length;
    if (this.bytes >= this.maxBytes) this.flush();
    else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.everyMs);
      this.timer.unref?.();
    }
  }
  /** Write what is waiting now; resolves once every frame so far has landed. */
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.pending.length) {
      const chunk = this.pending.join("");
      this.pending = [];
      this.bytes = 0;
      // Serialize appends so frames keep their order on disk.
      this.inflight++;
      this.chain = this.chain.then(() =>
        appendFile(this.file, chunk, { mode: 0o600 })
          .catch(() => {})
          .finally(() => this.inflight--),
      );
    }
    return this.chain;
  }
  /**
   * At the end of a session: what is waiting is written before this
   * returns, so a crash or quit right after loses nothing. When an earlier
   * batch is still being written, this one follows it instead, to keep
   * the frames in order.
   */
  close() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.pending.length) return this.chain;
    if (this.inflight > 0) return this.flush();
    const chunk = this.pending.join("");
    this.pending = [];
    this.bytes = 0;
    try {
      appendFileSync(this.file, chunk, { mode: 0o600 });
    } catch {
      // A failed write loses the recording, never the work.
    }
    return this.chain;
  }
  /** Every append so far, landed (what is waiting is written first). */
  get queue() {
    return this.flush();
  }
}

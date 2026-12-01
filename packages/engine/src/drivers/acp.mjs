/**
 * Fleet driver: any agent that speaks ACP over stdio.
 *
 * A driver owns the transport and nothing else. It launches the agent,
 * hands every frame to the session (which records it, builds the
 * document and derives evidence), and turns the protocol's permission
 * requests into a driver-neutral "this agent is blocked on you". The
 * session core never sees JSON-RPC.
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnAgent } from "../acp.mjs";
import { launchEnv } from "../agent-bin.mjs";
import { agentEntry, isSet } from "../agents/registry.mjs";
import { terminateProcessTree } from "./process.mjs";

const CLIENT_INFO = { name: "sochen-board", title: "Sochen Board", version: "0.4.0" };

/** ACP's "authentication required" error code. */
export const AUTH_REQUIRED = -32000;

/**
 * The sign-in to send in `authenticate`, or null. Only a method the
 * registry entry names for its own API key (never a browser sign-in, and
 * never another program's login), only when that key reaches the agent
 * (it is signed in with an API key), and only when the agent offers the
 * method, or its maker documents it for clients like this one.
 */
export function authMethodFor(entry, advertised, env) {
  const offered = new Set((advertised ?? []).map((m) => m?.id ?? m?.methodId).filter(Boolean));
  for (const m of entry?.acpAuth ?? []) {
    if (!offered.has(m.methodId) && !m.documented) continue;
    if (m.env.some((name) => entry.apiKeyEnv.includes(name) && isSet(env, name))) return m;
  }
  return null;
}

/** What to tell the person when an agent wants a sign-in the app will not do for them. */
export function signInHint(entry, label) {
  if (!entry) return `${label} is not signed in: sign in with its own CLI, then start it again.`;
  if (!entry.signIn.command) return `${entry.label} is not signed in. ${entry.signIn.description}`;
  return `${entry.label} is not signed in: run ${entry.signIn.command} in a terminal, then start it again.`;
}

/**
 * The mode to switch a new session to, or null: only when the agent's
 * registry entry names the modes it knows skip asking (read from the
 * adapter's source), the session is in one of them, and the asking mode
 * is on offer.
 */
export function askModeFor(entry, modes) {
  const rule = entry?.askMode;
  const current = modes?.currentModeId;
  if (!rule || !current || !rule.skips.includes(current)) return null;
  if (!(modes.availableModes ?? []).some((m) => m.id === rule.mode)) return null;
  return { from: current, to: rule.mode };
}

/** The agent's own home folder, where its entry keeps it apart from the person's own CLI. */
export function ownHomeEnv(entry, home = homedir(), make = (dir) => mkdirSync(dir, { recursive: true, mode: 0o700 })) {
  if (!entry?.ownHome) return {};
  const dir = join(home, ...entry.ownHome.path);
  make(dir);
  return { [entry.ownHome.env]: dir };
}

/**
 * `id` is the agent's registry id, so it gets only its own key variables
 * (launchEnv); null for a command the person named.
 */
export function createAcpDriver({ spec, cwd, id = null, env: extraEnv = {}, passEnv = [], home = homedir(), log, onFrame, onPermission }) {
  const entry = id ? agentEntry(id) : null;
  let child = null;
  let buffered = "";
  let env = null;
  let rpcId = 0;
  const pending = new Map();
  const driver = { kind: "acp", sessionId: null };

  const send = (msg) => {
    onFrame("c2a", msg);
    child?.stdin.write(JSON.stringify(msg) + "\n");
  };

  const rpc = (method, params, { timeout = 90_000 } = {}) =>
    new Promise((resolve, reject) => {
      const id = rpcId++;
      const timer =
        timeout > 0
          ? setTimeout(() => {
              pending.delete(id);
              reject(new Error(`${method} timed out`));
            }, timeout)
          : null;
      pending.set(id, {
        resolve: (v) => {
          if (timer) clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          if (timer) clearTimeout(timer);
          reject(e);
        },
      });
      send({ jsonrpc: "2.0", id, method, params });
    });

  const failPending = (why) => {
    for (const [, p] of pending) p.reject(new Error(why));
    pending.clear();
  };

  function receive(msg) {
    onFrame("a2c", msg);
    if (msg.id !== undefined && msg.method === undefined) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message ?? "agent error"), { code: msg.error.code, data: msg.error.data }));
      else p.resolve(msg.result);
    } else if (msg.method && msg.id !== undefined) {
      if (msg.method === "session/request_permission") {
        onPermission({
          requestId: msg.id,
          toolCall: msg.params?.toolCall ?? {},
          options: msg.params?.options ?? [],
        });
      } else {
        // We advertised no fs/terminal capabilities; say so honestly.
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Sochen Board does not provide ${msg.method}` },
        });
      }
    }
    // Notifications (session/update) are handled by the session via onFrame.
  }

  driver.start = async ({ onExit }) => {
    env = launchEnv(id, { extra: { ...spec.env, ...ownHomeEnv(entry, home), ...extraEnv }, passEnv });
    child = spawnAgent(spec, cwd, env);
    child.stdout.on("data", (chunk) => {
      buffered += chunk.toString("utf8");
      let nl;
      while ((nl = buffered.indexOf("\n")) !== -1) {
        const line = buffered.slice(0, nl).trim();
        buffered = buffered.slice(nl + 1);
        if (!line) continue;
        try {
          receive(JSON.parse(line));
        } catch {
          // banners and warnings are not protocol
        }
      }
    });
    child.stderr.on("data", (c) => log(c.toString().trim()));
    child.on("error", (err) => {
      failPending(err.message);
      onExit(null, err);
    });
    child.on("exit", (code) => {
      failPending("agent exited");
      onExit(code);
    });

    const init = await rpc("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      clientInfo: CLIENT_INFO,
    });
    const label = entry?.label ?? spec.label ?? "The agent";
    let r;
    try {
      r = await rpc("session/new", { cwd, mcpServers: [] });
    } catch (err) {
      if (err.code !== AUTH_REQUIRED) throw err;
      // Signed in with its own API key: that sign-in, then one more try.
      const method = authMethodFor(entry, init?.authMethods, env);
      if (!method) throw new Error(signInHint(entry, label));
      log(`signing in with ${method.methodId}, from its own API key`);
      await rpc("authenticate", { methodId: method.methodId, ...(method.meta ? { _meta: method.meta } : {}) });
      try {
        r = await rpc("session/new", { cwd, mcpServers: [] });
      } catch (again) {
        if (again.code === AUTH_REQUIRED) throw new Error(signInHint(entry, label));
        throw again;
      }
    }
    driver.sessionId = r?.sessionId ?? null;
    // A session that would act without asking is put in its asking mode.
    const change = askModeFor(entry, r?.modes);
    if (change) {
      await rpc("session/set_mode", { sessionId: driver.sessionId, modeId: change.to });
      driver.mode = change;
      log(`mode ${change.from} skips asking; switched to ${change.to}, which asks before edits and commands`);
    } else {
      driver.mode = r?.modes?.currentModeId ? { from: r.modes.currentModeId, to: r.modes.currentModeId } : null;
    }
  };

  driver.prompt = (text) =>
    rpc(
      "session/prompt",
      { sessionId: driver.sessionId, prompt: [{ type: "text", text }] },
      { timeout: 0 },
    ).then((r) => ({ stopReason: r?.stopReason ?? "end_turn" }));

  driver.answerPermission = (requestId, optionId) => {
    send({
      jsonrpc: "2.0",
      id: requestId,
      result: { outcome: { outcome: "selected", optionId } },
    });
  };

  driver.cancel = ({ pendingRequestId } = {}) => {
    if (pendingRequestId !== undefined) {
      send({
        jsonrpc: "2.0",
        id: pendingRequestId,
        result: { outcome: { outcome: "cancelled" } },
      });
    }
    send({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: driver.sessionId },
    });
  };

  driver.close = () => {
    terminateProcessTree(child);
    failPending("session closed");
  };

  return driver;
}

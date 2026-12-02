/**
 * Fleet driver: any agent that speaks ACP over stdio.
 *
 * A driver owns the transport and nothing else. It launches the agent,
 * hands every frame to the session (which records it, builds the
 * document and derives evidence), and turns the protocol's permission
 * requests into a driver-neutral "this agent is blocked on you". The
 * session core never sees JSON-RPC.
 */
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { redactSecrets, spawnAgent } from "../acp.mjs";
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
 * The switch a session needs, or null. An agent whose entry names its
 * asking mode is kept in exactly that mode: any other mode, whatever set
 * it (a repo's settings included), is switched. A session that reports no
 * modes, or does not offer the asking one, throws: it does not run.
 */
export function askModeFor(entry, modes) {
  const rule = entry?.askMode;
  if (!rule) return null;
  const current = modes?.currentModeId;
  if (!current || !(modes.availableModes ?? []).some((m) => m.id === rule.mode)) {
    throw new Error(`${entry.label} did not offer its "${rule.mode}" mode, the one that asks before it acts, so it was not started.`);
  }
  return current === rule.mode ? null : { from: current, to: rule.mode };
}

/** The mode a session update reports, or undefined when it says nothing about the mode. */
export function modeIn(update) {
  if (update?.sessionUpdate === "current_mode_update") return update.currentModeId;
  if (update?.sessionUpdate === "config_option_update") {
    const option = (update.configOptions ?? []).find((o) => o?.category === "mode" || o?.id === "mode");
    return option?.currentValue;
  }
  return undefined;
}

/**
 * The agent's own home folder, where its entry keeps it apart from the
 * person's own CLI: made private, and without the `fresh` files a
 * launch must not reuse (a saved sign-in).
 */
export function ownHomeEnv(entry, home = homedir(), platform = process.platform) {
  if (!entry?.ownHome) return {};
  const dir = join(home, ...entry.ownHome.path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform !== "win32") chmodSync(dir, 0o700);
  for (const name of entry.ownHome.fresh ?? []) rmSync(join(dir, name), { force: true });
  return { [entry.ownHome.env]: dir };
}

/** Its own home's `fresh` files made readable by the person only, where the agent left them looser. */
export function tightenOwnHome(entry, home = homedir(), platform = process.platform) {
  if (!entry?.ownHome || platform === "win32") return [];
  const tightened = [];
  for (const name of entry.ownHome.fresh ?? []) {
    const file = join(home, ...entry.ownHome.path, name);
    if (existsSync(file) && (statSync(file).mode & 0o077) !== 0) {
      chmodSync(file, 0o600);
      tightened.push(name);
    }
  }
  return tightened;
}

/** A path and, where it differs (a symlink on the way), its real path. */
const pathsOf = (p) => {
  const out = [resolve(p)];
  try {
    const real = realpathSync(p);
    if (!out.includes(real)) out.push(real);
  } catch {
    // not there: the lexical path is all there is
  }
  return out;
};

/** The folders from `start` up to the repo's top (the first with `.git`), and that top, or null. */
function upToRepoTop(start) {
  const dirs = [];
  for (let dir = start; ; dir = dirname(dir)) {
    dirs.push(dir);
    if (existsSync(join(dir, ".git"))) return { dirs, top: dir };
    if (dirname(dir) === dir) return { dirs, top: null };
  }
}

/**
 * The agent's own settings folder in the project, where its entry says
 * it would apply one without asking: in `cwd` or a folder above it, up
 * to the repo's top (the first with `.git`), along the path as given and
 * its real path. The one in the home folder is the person's own, and does
 * not count, unless the home folder is where it works or is in that repo.
 * Null when there is none.
 */
export function projectSettingsIn(entry, cwd, home = homedir()) {
  if (!entry?.refuseDir) return null;
  const homes = new Set(pathsOf(home));
  for (const start of pathsOf(cwd)) {
    const { dirs, top } = upToRepoTop(start);
    for (const dir of dirs) {
      const found = join(dir, entry.refuseDir);
      if (!existsSync(found)) continue;
      const personsOwn = homes.has(dir) && dir !== start && top === null;
      if (!personsOwn) return found;
    }
  }
  return null;
}

/** `env` without the variables the entry's adapter reads to pick a mode or a sign-in. */
export function withoutStripped(entry, env) {
  const drop = new Set((entry?.stripEnv ?? []).map((k) => k.toUpperCase()));
  return Object.fromEntries(Object.entries(env).filter(([k]) => !drop.has(k.toUpperCase())));
}

/**
 * The app's inbox in session/new's `mcpServers`, as ACP's HTTP transport,
 * only for an agent whose initialize said it takes one
 * (`agentCapabilities.mcpCapabilities.http`); an agent that did not gets
 * none, since every ACP agent must take only stdio servers.
 */
export function acpInboxServers(inbox, init) {
  if (!inbox || init?.agentCapabilities?.mcpCapabilities?.http !== true) return [];
  return [{ type: "http", name: "sochen-inbox", url: inbox.url, headers: [{ name: "Authorization", value: `Bearer ${inbox.token}` }] }];
}

/** A session that leaves its asking mode more than this often within MODE_WINDOW is stopped. */
const MODE_LEAVES = 3;
const MODE_WINDOW = 10 * 60_000;

/**
 * `id` is the agent's registry id, so it gets only its own key variables
 * (launchEnv); null for a command the person named.
 */
export function createAcpDriver({ spec, cwd, id = null, env: extraEnv = {}, passEnv = [], home = homedir(), inbox = null, log, onFrame, onPermission }) {
  const entry = id ? agentEntry(id) : null;
  let child = null;
  let buffered = "";
  let env = null;
  let exited = null;
  let leaves = []; // when the session left its asking mode, for MODE_WINDOW
  let rpcId = 0;
  const pending = new Map();
  // ACP has no message mid-turn (agentclientprotocol.com, "Prompt Turn",
  // read 2 Dec 2026: the client's only mid-turn message is session/cancel,
  // and the prompt then ends with stopReason "cancelled"). Stop and send is
  // session/cancel, then session/prompt.
  // inboxTools: whether session/new gave it the inbox, known once it has started.
  const driver = { kind: "acp", sessionId: null, steering: { now: false, stop: true }, inboxTools: false };

  const send = (msg) => {
    // The thread and the recording get it without credentials: session/new carries the inbox's bearer token.
    onFrame("c2a", redactSecrets(msg));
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
    } else if (msg.method === "session/update") {
      keepAskMode(msg.params);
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

  /** Stops the agent with `why`, for the task to show. */
  const stop = (why) => {
    log(why);
    exited?.(null, new Error(why));
    exited = null;
    terminateProcessTree(child);
    failPending(why);
  };

  /** Mid-session, a mode other than the asking one is switched back, or the session stops. */
  function keepAskMode(params) {
    const rule = entry?.askMode;
    const mode = modeIn(params?.update);
    if (!rule || !driver.sessionId || params?.sessionId !== driver.sessionId || mode === undefined) return;
    if (mode === rule.mode) return;
    // Counted per window, not reset by an update in the asking mode (the switch back reports one).
    const now = Date.now();
    leaves = [...leaves.filter((t) => now - t < MODE_WINDOW), now];
    if (leaves.length > MODE_LEAVES) {
      stop(`${entry.label} kept leaving its ${rule.mode} mode; it was stopped.`);
      return;
    }
    log(`mode changed to ${mode} mid-session; switching back to ${rule.mode}`);
    rpc("session/set_mode", { sessionId: driver.sessionId, modeId: rule.mode }).then(
      () => {
        driver.mode = { from: mode, to: rule.mode };
      },
      (err) => stop(`${entry.label} left its ${rule.mode} mode (now ${mode}) and could not be switched back (${err.message}); it was stopped.`),
    );
  }

  driver.start = async ({ onExit }) => {
    const settings = projectSettingsIn(entry, cwd, home);
    if (settings) {
      throw new Error(`${entry.label} does not start here: ${settings} holds its own settings, which it would apply without asking, commands it starts included. Use the plain entry for this agent here, or remove that folder.`);
    }
    exited = onExit;
    env = withoutStripped(entry, launchEnv(id, { extra: { ...spec.env, ...ownHomeEnv(entry, home), ...extraEnv }, passEnv, withLogin: !spec.overridden }));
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
      exited?.(null, err);
      exited = null;
    });
    child.on("exit", (code) => {
      failPending("agent exited");
      exited?.(code);
      exited = null;
    });

    const init = await rpc("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      clientInfo: CLIENT_INFO,
    });
    const label = entry?.label ?? spec.label ?? "The agent";
    // An entry's own session options, such as which settings files its adapter loads.
    const servers = acpInboxServers(inbox, init);
    const newSession = { cwd, mcpServers: servers, ...(entry?.sessionMeta ? { _meta: entry.sessionMeta } : {}) };
    driver.inboxTools = servers.length > 0;
    let r;
    try {
      r = await rpc("session/new", newSession);
    } catch (err) {
      if (err.code !== AUTH_REQUIRED) throw err;
      // Signed in with its own API key: that sign-in, then one more try.
      const method = authMethodFor(entry, init?.authMethods, env);
      if (!method) throw new Error(signInHint(entry, label));
      log(`signing in with ${method.methodId}, from its own API key`);
      await rpc("authenticate", { methodId: method.methodId, ...(method.meta ? { _meta: method.meta } : {}) });
      for (const name of tightenOwnHome(entry, home)) log(`${name} in its own folder made readable by you only`);
      try {
        r = await rpc("session/new", newSession);
      } catch (again) {
        if (again.code === AUTH_REQUIRED) throw new Error(signInHint(entry, label));
        throw again;
      }
    }
    driver.sessionId = r?.sessionId ?? null;
    // An agent with an asking mode runs in that mode, and only in that mode.
    const change = askModeFor(entry, r?.modes);
    if (change) {
      await rpc("session/set_mode", { sessionId: driver.sessionId, modeId: change.to });
      driver.mode = change;
      log(`mode ${change.from} is not ${change.to}; switched to ${change.to}, the mode that asks`);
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

/**
 * Running the context server as a child of the app.
 *
 * It listens on 127.0.0.1 only, on a free port picked here, and refuses any
 * request without a token made fresh from node:crypto for each start. Its
 * memory is one SQLite file under the app's data folder. In that mode the
 * server makes no outbound connections, and nothing here makes any either.
 *
 * It fails open: a missing binary, a crash at start, a server that never
 * gets healthy or one that dies later all leave a context whose calls
 * resolve to `{ available: false, reason }`.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { findBinary } from "./binary.mjs";
import { createClient, notAvailable } from "./client.mjs";

export const HOST = "127.0.0.1";

/**
 * The only variables the server inherits: enough to run on Windows and
 * Linux. Keys, tokens and anything else in the app's environment stay out.
 */
const PASSED_ENV = ["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "LANG", "LC_ALL"];

const STDERR_TAIL = 2_000;

/** The context database inside the app's data folder. */
export function databasePath(dataDir) {
  return join(dataDir, "context", "context.db");
}

/**
 * The server's whole environment for one start. `parentPid` asks the server
 * to stop by itself once that process is gone (servers that predate the
 * option ignore it).
 */
export function serverEnv(base, { port, token, db, parentPid }) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (PASSED_ENV.includes(key.toUpperCase()) && value !== undefined) env[key] = value;
  }
  return {
    ...env,
    PAGEFAULT_HOST: HOST,
    PORT: String(port),
    PAGEFAULT_API_KEY: token,
    PAGEFAULT_STORE: "sqlite",
    PAGEFAULT_DB: db,
    PAGEFAULT_DASHBOARD: "0",
    ...(parentPid ? { PAGEFAULT_PARENT_PID: String(parentPid) } : {}),
  };
}

/** A port nothing listens on right now (the server may still lose a race for it). */
export function freePort(host = HOST) {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, host, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A context that cannot help: every call says so, and close does nothing. */
function unavailableContext(reason) {
  const no = async () => notAvailable(reason);
  return {
    available: false,
    reason,
    baseUrl: null,
    startSession: no,
    addEvents: no,
    compact: no,
    recall: no,
    check: no,
    endSession: no,
    close: async () => {},
  };
}

/** Start the child and follow it: exit, spawn errors and the tail of stderr. */
function launch(spawn, command, args, env) {
  const state = { exited: false, reason: null, stderr: "" };
  let child;
  try {
    child = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  } catch (err) {
    return { child: null, state: { exited: true, reason: `could not start the context server: ${err.message}`, stderr: "" } };
  }
  const tail = () => (state.stderr.trim() ? `: ${state.stderr.trim().split("\n").slice(-3).join(" | ")}` : "");
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    state.stderr = (state.stderr + chunk).slice(-STDERR_TAIL);
  });
  child.once("error", (err) => {
    state.exited = true;
    state.reason ??= `could not start the context server: ${err.message}`;
  });
  child.once("exit", (code, signal) => {
    state.exited = true;
    state.reason ??= `the context server exited (${signal ?? `code ${code}`})${tail()}`;
  });
  state.exitedPromise = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  return { child, state };
}

async function waitHealthy(baseUrl, state, { fetch, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (state.exited) return state.reason;
    try {
      const r = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(1_000) });
      if (r.ok && (await r.text()).trim() === "ok") return null;
    } catch {
      // Not listening yet.
    }
    await sleep(100);
  }
  return state.exited ? state.reason : `the context server did not get healthy within ${timeoutMs} ms`;
}

async function stop(child, state, graceMs = 5_000) {
  if (!child || state.exited) return;
  child.kill();
  const timer = sleep(graceMs).then(() => "late");
  if ((await Promise.race([state.exitedPromise, timer])) === "late") {
    child.kill("SIGKILL");
    await state.exitedPromise;
  }
}

/**
 * Start the context server and resolve to a context, available or not.
 *
 * `binary` is a path from settings, `{ command, args }` for a program that
 * needs arguments in front, or empty to search PATH. `dataDir` is the app's
 * data folder.
 */
export async function startContext({
  binary = null,
  dataDir,
  env = process.env,
  platform = process.platform,
  exists,
  spawn = nodeSpawn,
  fetch = globalThis.fetch,
  startTimeoutMs = 15_000,
  timeoutMs,
  attempts = 3,
  parentPid = process.pid,
} = {}) {
  if (!dataDir) return unavailableContext("no data folder for the context server");
  let command;
  let prefix = [];
  if (binary && typeof binary === "object") {
    command = binary.command;
    prefix = binary.args ?? [];
  } else {
    const found = findBinary({ path: binary || null, env, platform, ...(exists ? { exists } : {}) });
    if (!found.command) return unavailableContext(found.reason);
    command = found.command;
  }

  const db = databasePath(dataDir);
  try {
    mkdirSync(dirname(db), { recursive: true });
  } catch (err) {
    return unavailableContext(`cannot create ${dirname(db)}: ${err.message}`);
  }

  let reason = "the context server did not start";
  for (let attempt = 0; attempt < attempts; attempt++) {
    let port;
    try {
      port = await freePort();
    } catch (err) {
      return unavailableContext(`no free port on ${HOST}: ${err.message}`);
    }
    const token = randomBytes(32).toString("hex");
    const baseUrl = `http://${HOST}:${port}`;
    const { child, state } = launch(spawn, command, prefix, serverEnv(env, { port, token, db, parentPid }));
    const failed = await waitHealthy(baseUrl, state, { fetch, timeoutMs: startTimeoutMs });
    if (!failed) return liveContext({ child, state, baseUrl, token, fetch, timeoutMs });
    reason = failed;
    await stop(child, state);
    // Only an early exit may be a lost race for the port; a hang will hang again.
    if (!state.exited || !child) break;
  }
  return unavailableContext(reason);
}

function liveContext({ child, state, baseUrl, token, fetch, timeoutMs }) {
  let closed = false;
  const down = () => (closed ? "the context server was closed" : state.exited ? state.reason : null);
  const client = createClient({ baseUrl, token, fetch, down, ...(timeoutMs ? { timeoutMs } : {}) });
  // A normal app exit takes the server with it.
  const onExit = () => child.kill();
  process.once("exit", onExit);
  return {
    get available() {
      return down() === null;
    },
    get reason() {
      return down();
    },
    baseUrl,
    ...client,
    async close() {
      if (closed) return;
      closed = true;
      process.removeListener("exit", onExit);
      await stop(child, state);
    },
  };
}

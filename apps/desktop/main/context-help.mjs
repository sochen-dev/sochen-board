/**
 * Context help in the main process: the local context server, started the
 * first time a task asks for a context session, never before, and only once
 * the person has turned context help on in settings.
 *
 * The binary is pagefault-server, shipped inside the app (built from
 * crates/pagefault), unless settings name another; @sochen/context finds
 * it, and nothing is ever downloaded. Its data is SQLite in the app's data
 * folder. It runs under context-watchdog.mjs, so it stops when
 * the app quits and also when the app is killed.
 *
 * If it exits while running it is started again once, after a short wait;
 * if that one exits too, or fails to start, it stays off until the app
 * restarts or the path in settings changes. Every call fails open: it
 * resolves to `{ available: false, reason }` and the agent compacts on
 * its own.
 */
import { execFile, spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findBinary, freePort, notAvailable, serverEnv, startContext } from "@sochen/context";

// A separate process: in a packaged app it runs from the unpacked copy.
export const WATCHDOG = fileURLToPath(new URL("./context-watchdog.mjs", import.meta.url))
  .replace(/app\.asar([\\/])/, "app.asar.unpacked$1");

const CALLS = ["startSession", "addEvents", "compact", "recall", "check", "endSession"];
const OFF_REASON = "context help is off (Settings → Context help)";
const FOUND_TTL_MS = 10_000;

/**
 * A spawn for @sochen/context that puts the watchdog between the app and
 * the server. Stopping it closes the watchdog's stdin, which stops the
 * server on every platform; SIGKILL is kept for a watchdog that hangs.
 */
export function watchdogSpawn({ execPath = process.execPath, script = WATCHDOG, spawn = nodeSpawn } = {}) {
  return (command, args, options) => {
    const child = spawn(execPath, [script, command, ...args], {
      // Inside the app execPath is Electron, which runs a script as Node only when asked.
      env: { ...options.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
    });
    child.stdin?.on("error", () => {});
    const kill = child.kill.bind(child);
    child.kill = (signal) => {
      child.stdin?.end();
      return signal === "SIGKILL" ? kill("SIGKILL") : true;
    };
    return child;
  };
}

/**
 * The server's version from `<binary> --version`, or null when it does not
 * say. It runs with the server's own local-only environment and is
 * stopped after a few seconds, in case a build ignores the flag.
 */
export async function probeVersion(command, { env = process.env, timeoutMs = 3_000 } = {}) {
  const port = await freePort().catch(() => 0);
  const probeEnv = serverEnv(env, { port, token: randomBytes(16).toString("hex"), db: join(tmpdir(), "sochen-context-version.db") });
  return new Promise((resolve) => {
    execFile(command, ["--version"], { env: probeEnv, timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 }, (err, stdout) => {
      const m = String(stdout ?? "").match(/(?:^|[^\w.])v?(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/);
      resolve(!err && m ? m[1] : null);
    });
  });
}

/**
 * @param {object} options
 * @param {string} options.dataDir the app's data folder
 * @param {() => string | null} [options.binaryPath] the path from settings, read at each start
 * @param {() => boolean} [options.enabled] whether the person turned context help on, read at each ask
 */
export function createContextHelp({
  dataDir,
  binaryPath = () => null,
  enabled = () => true,
  start = startContext,
  spawn = watchdogSpawn(),
  probe = probeVersion,
  env = process.env,
  platform = process.platform,
  exists,
  restartDelayMs = 2_000,
  startOptions = {},
  log = () => {},
  onChange = () => {},
} = {}) {
  let ctx = null; // the running context
  let starting = null; // the start in progress
  let state = "idle"; // idle | missing | starting | running | restarting | failed | off
  let reason = null;
  let crashes = 0;
  let command = null;
  let via = null;
  let version = null;
  let generation = 0; // bumps when the path changes or the app quits; late starts are dropped
  let restartTimer = null;
  let found = null; // { at, result } cached for status()
  let closed = false; // the app is quitting: nothing starts again

  const changed = () => {
    try {
      onChange();
    } catch {
      // the page will ask again
    }
  };

  const look = () => findBinary({ path: binaryPath() || null, env, platform, ...(exists ? { exists } : {}) });

  function launch() {
    const gen = generation;
    const binary = look();
    found = { at: Date.now(), result: binary };
    if (!binary.command) {
      state = "missing";
      reason = binary.reason;
      changed();
      return Promise.resolve(null);
    }
    state = "starting";
    reason = null;
    command = binary.command;
    via = binary.via;
    changed();
    let child = null;
    const tracked = (c, a, o) => (child = spawn(c, a, o));
    starting = Promise.resolve()
      .then(() => start({ ...startOptions, binary: binary.command, dataDir, env, platform, ...(exists ? { exists } : {}), spawn: tracked }))
      .then((c) => {
        starting = null;
        if (gen !== generation) {
          c.close();
          return null;
        }
        if (!c.available) {
          state = "failed";
          reason = c.reason;
          log(`context help: ${c.reason}`);
          changed();
          return null;
        }
        ctx = c;
        state = "running";
        watch(child, c, gen);
        log(`context help: running ${binary.command}`);
        if (version === null) {
          Promise.resolve(probe(binary.command, { env })).then((v) => {
            if (gen === generation && v) {
              version = v;
              changed();
            }
          }, () => {});
        }
        changed();
        return c;
      })
      .catch((err) => {
        starting = null;
        if (gen === generation) {
          state = "failed";
          reason = String(err?.message ?? err);
          changed();
        }
        return null;
      });
    return starting;
  }

  /** A crash while running: one restart after a wait, then off for this run of the app. */
  function watch(child, c, gen) {
    if (!child) return;
    const crashed = () => {
      if (gen !== generation || ctx !== c) return;
      ctx = null;
      crashes += 1;
      const why = c.reason ?? "the context server exited";
      log(`context help: ${why}`);
      if (crashes > 1) {
        state = "off";
        reason = `stopped after exiting twice (${why}); off until Sochen Board restarts`;
        changed();
        return;
      }
      state = "restarting";
      reason = why;
      changed();
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (gen === generation) launch();
      }, restartDelayMs);
      restartTimer.unref?.();
    };
    if (child.exitCode !== null || child.signalCode !== null) crashed();
    else child.once("exit", crashed);
  }

  /** The running context, starting it if this is the first ask. */
  function ensure() {
    if (closed || !enabled()) return Promise.resolve(null);
    if (ctx?.available) return Promise.resolve(ctx);
    if (starting) return starting;
    if (state === "idle" || state === "missing") return launch();
    return Promise.resolve(null);
  }

  const why = () =>
    !enabled() ? OFF_REASON : (reason ?? (state === "idle" ? "context help has not started" : "context help is not running"));

  const client = Object.fromEntries(
    CALLS.map((name) => [
      name,
      async (...args) => {
        const c = name === "startSession" ? await ensure() : ctx;
        if (!c) return notAvailable(why());
        return c[name](...args);
      },
    ]),
  );

  /** Stop what runs and forget what was found; the next task starts afresh. */
  async function reset() {
    generation += 1;
    clearTimeout(restartTimer);
    restartTimer = null;
    const old = ctx;
    ctx = null;
    starting = null;
    state = "idle";
    reason = null;
    crashes = 0;
    command = null;
    via = null;
    version = null;
    found = null;
    changed();
    await old?.close();
  }

  async function stop(old, waitFor, graceMs) {
    if (waitFor) await Promise.race([Promise.resolve(waitFor).catch(() => {}), new Promise((r) => setTimeout(r, graceMs))]);
    await old?.close();
  }

  return {
    /** The calls the engine makes: @sochen/context's client, started on first use. */
    client,

    /** For the settings page. */
    status() {
      let shown = state;
      let shownReason = reason;
      if (!enabled() && (state === "idle" || state === "missing")) {
        // Off: say which binary it would run, so the person knows it is there.
        if (!found || Date.now() - found.at > FOUND_TTL_MS) found = { at: Date.now(), result: look() };
        return {
          state: "disabled",
          reason: found.result.command ? OFF_REASON : found.result.reason,
          command: found.result.command ?? null,
          via: found.result.via ?? null,
          version: null,
          path: binaryPath() || null,
        };
      }
      if (state === "idle") {
        if (!found || Date.now() - found.at > FOUND_TTL_MS) found = { at: Date.now(), result: look() };
        if (!found.result.command) {
          shown = "missing";
          shownReason = found.result.reason;
        }
      }
      return {
        state: shown,
        reason: shownReason,
        command: shown === "missing" ? null : (command ?? found?.result.command ?? null),
        via: shown === "missing" ? null : (via ?? found?.result.via ?? null),
        version,
        path: binaryPath() || null,
      };
    },

    /** The port the context server listens on right now, or null: the browser refuses it (browser-session.mjs). */
    port() {
      try {
        return ctx?.baseUrl ? Number(new URL(ctx.baseUrl).port) || null : null;
      } catch {
        return null;
      }
    },

    /** Context help was turned on or off, or the path in settings changed: stop what runs; the next task starts what is chosen now. */
    reset,

    /** The path in settings changed (the same as `reset`). */
    setPath: reset,

    /**
     * Stop the server. `waitFor` (sessions ending, say) gets up to
     * `graceMs` first; the kill itself is not held up by anything else.
     */
    close({ waitFor = null, graceMs = 1_000 } = {}) {
      closed = true;
      generation += 1;
      clearTimeout(restartTimer);
      restartTimer = null;
      const old = ctx;
      ctx = null;
      starting = null;
      state = "idle";
      return stop(old, waitFor, graceMs);
    },
  };
}

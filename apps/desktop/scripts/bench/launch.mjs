/**
 * A fresh data folder for one benchmark, and the app started on it.
 *
 * Like scripts/demo.mjs, nothing touches the person's own settings, agents
 * or repos: HOME, the app's data folder and the worktree root all point
 * into the folder, and the agent CLI is the load generator in
 * fake-agent.mjs. The app is started with a DevTools port for its pages
 * and, when asked, the inspector for its main process; both listen on
 * 127.0.0.1 only.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { git } from "@sochen/engine/worktree.mjs";
import { openStore } from "@sochen/store";
import { Cdp, listTargets, waitForTarget } from "./cdp.mjs";

export const APP = fileURLToPath(new URL("../../", import.meta.url));
export const AGENT = fileURLToPath(new URL("./fake-agent.mjs", import.meta.url));
export const ELECTRON = createRequire(import.meta.url)("electron");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function makeRepo(dir) {
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "bench-web", private: true, type: "module", scripts: { test: "node --test" } }, null, 2));
  writeFileSync(join(dir, "src", "total.mjs"), "export function total(items) {\n  return items.reduce((sum, item) => sum + item.price * item.qty, 0);\n}\n");
  writeFileSync(
    join(dir, "test", "total.test.mjs"),
    'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "../src/total.mjs";\ntest("sums", () => assert.equal(total([{ price: 2, qty: 3 }]), 6));\n',
  );
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "Bench"]);
  await git(dir, ["config", "user.email", "bench@example.invalid"]);
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "-m", "Start"]);
}

const WORDS = ["cart", "total", "price", "coupon", "refund", "invoice", "export", "paging", "search", "badge", "receipt", "shipping", "tax", "rounding", "filter", "sort", "cache", "retry", "login", "date"];

/**
 * Past tasks in the store, spread over the last `days` days so the
 * journal (which keeps 30 days in memory) holds them too. Deterministic.
 */
export function seedHistory(dbPath, { tasks, project, days = 20 }) {
  const store = openStore(dbPath);
  let seed = 11;
  const rand = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  const now = Date.now();
  store.transaction(() => {
    for (let i = 0; i < tasks; i++) {
      const id = `bench-past-${i}`;
      const [a, b, c] = [0, 1, 2].map(() => WORDS[Math.floor(rand() * WORDS.length)]);
      const title = `${a} ${b} ${c} fix ${i}`;
      const prompt = `Make the ${a} ${b} handle ${c} correctly, with a test for the ${a} case (task ${i}).`;
      const startedAt = now - (rand() * days * 86_400_000 + 3_600_000);
      const ms = (2 + rand() * 30) * 60_000;
      const at = (t) => new Date(t).toISOString();
      store.appendEvent({ kind: "started", taskId: id, ts: at(startedAt), payload: { name: title, agent: "Claude Code", project, prompt } });
      store.appendEvent({
        kind: "turn",
        taskId: id,
        ts: at(startedAt + ms),
        payload: { name: title, agent: "Claude Code", verdict: rand() < 0.85 ? "green" : "red", counts: { passed: 12, total: 12 }, ms, reply: `Done: ${prompt.toLowerCase()} All 12 tests pass.` },
      });
      if (rand() < 0.7) store.appendEvent({ kind: "merged", taskId: id, ts: at(startedAt + ms + 60_000), payload: { sha: Math.floor(rand() * 0xfffffff).toString(16) } });
    }
  });
  store.close();
}

/** Settings a run asks for on top (bench --settings '{"hardwareAcceleration":false}'). */
function benchSettings() {
  try {
    return JSON.parse(process.env.SOCHEN_BENCH_SETTINGS || "{}");
  } catch {
    return {};
  }
}

/** A data folder: one repo, settings that skip the first-run setup, and `history` past tasks. */
export async function prepare(root, { history = 0, pill = true } = {}) {
  rmSync(root, { recursive: true, force: true });
  const repo = join(root, "repos", "web");
  mkdirSync(repo, { recursive: true });
  await makeRepo(repo);
  const config = join(root, "config");
  const userData = join(config, "Sochen Board");
  mkdirSync(userData, { recursive: true });
  // The app's defaults, except what a benchmark must not do: open at login,
  // ask about updates (a dialog), or show the first-run setup.
  writeFileSync(
    join(userData, "settings.json"),
    JSON.stringify({ repos: [{ path: repo, name: "web" }], openAtLogin: false, pill, setupDone: true, checkForUpdates: false, displayName: "Bench", ...benchSettings() }, null, 2),
  );
  if (history) seedHistory(join(userData, "board.db"), { tasks: history, project: repo });
  // Quoted, because a Windows path may hold a space and the app splits the line into words.
  const agentLine = process.platform === "win32" ? `"${process.execPath}" "${AGENT}"` : `${process.execPath} ${AGENT}`;
  const env = {
    ...process.env,
    HOME: join(root, "home"),
    // Where Electron keeps its data on each OS: %APPDATA% on Windows, $XDG_CONFIG_HOME on Linux.
    ...(process.platform === "win32"
      ? { USERPROFILE: join(root, "home"), APPDATA: config, LOCALAPPDATA: join(root, "data") }
      : { XDG_CONFIG_HOME: config, XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache") }),
    SOCHEN_WORKTREES: join(root, "wt"),
    SOCHEN_CLAUDE: agentLine,
    SOCHEN_CODEX: agentLine,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  // Options meant for the person's own Node tools are not part of the measurement.
  delete env.NODE_OPTIONS;
  mkdirSync(env.HOME, { recursive: true });
  return { root, repo, userData, env };
}

/** Drop the page cache, so the next start reads the app from disk (Linux, as root; skipped otherwise, and on Windows). */
export function dropCaches() {
  if (process.platform !== "linux") return false;
  try {
    execFileSync("sync");
    writeFileSync("/proc/sys/vm/drop_caches", "3");
    return true;
  } catch {
    return false;
  }
}

/**
 * Start the app. `cores` pins every process to that many CPUs (taskset),
 * `inspect` opens the main process's inspector. Returns handles to the
 * main window's page and, when asked, the main process.
 */
export async function launch(data, { inspect = false, cores = null, throttle = 1, args = [], cgroups = [] } = {}) {
  // Pinning (taskset) and control groups are Linux's; index.mjs says so in the results on Windows.
  if (process.platform === "win32") {
    cores = null;
    cgroups = [];
  }
  const port = await freePort();
  const inspectPort = inspect ? await freePort() : null;
  const flags = [
    // As root Electron refuses its sandbox; CI runners may not allow it either (SOCHEN_BENCH_NO_SANDBOX=1). The data is invented.
    ...(process.getuid?.() === 0 || process.env.SOCHEN_BENCH_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
    "--password-store=basic",
    `--remote-debugging-port=${port}`,
    ...(inspect ? [`--inspect=127.0.0.1:${inspectPort}`] : []),
    APP,
    ...args,
  ];
  let command = cores ? "taskset" : ELECTRON;
  let argv = cores ? ["-c", Array.from({ length: cores }, (_, i) => i).join(","), ELECTRON, ...flags] : flags;
  // The old-laptop limits (limits.mjs): the first process joins the control groups, then
  // becomes the app, so every process the app starts is inside them from its first instruction.
  if (cgroups.length) {
    argv = ["-c", `${cgroups.map((f) => `echo $$ > '${f}'`).join(" && ")} && exec "$0" "$@"`, command, ...argv];
    command = "/bin/sh";
  }
  const spawnedAt = Date.now();
  const child = spawn(command, argv, { env: data.env, stdio: ["ignore", "pipe", "pipe"] });
  const output = [];
  let readyAt = null;
  const take = (chunk) => {
    const text = String(chunk);
    if (!readyAt && text.includes("[sochen] ready")) readyAt = Date.now();
    if (output.length < 400) output.push(text);
  };
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  const exited = new Promise((r) => child.on("exit", r));

  const { target: fullTarget, cdp: page } = await waitForTarget(port, (t) => t.type === "page" && t.url.includes("view=full"), { timeout: 90_000, every: 10 });
  const connectedAt = Date.now();
  if (throttle > 1) await page.send("Emulation.setCPUThrottlingRate", { rate: throttle });
  let main = null;
  if (inspect) {
    for (let i = 0; i < 300 && !main; i++) {
      try {
        const [t] = await (await fetch(`http://127.0.0.1:${inspectPort}/json/list`)).json();
        main = await Cdp.connect(t.webSocketDebuggerUrl);
      } catch {
        await sleep(20);
      }
    }
  }
  const app = {
    child,
    pid: child.pid,
    port,
    page,
    main,
    spawnedAt,
    connectedAt,
    get readyAt() {
      return readyAt;
    },
    output,
    /** Every page the app has open (main window, popup, pill), connected. */
    async pages() {
      const list = (await listTargets(port)).filter((t) => t.type === "page");
      return Promise.all(list.map(async (t) => ({ url: t.url, cdp: await Cdp.connect(t.webSocketDebuggerUrl) })));
    },
    // Throttling lasts as long as the connection that asked for it, so these stay open.
    throttled: [],
    async throttleAll(rate) {
      const list = (await listTargets(port)).filter((t) => t.type === "page" && t.id !== fullTarget.id);
      for (const t of list) {
        const cdp = await Cdp.connect(t.webSocketDebuggerUrl);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate }).catch(() => {});
        app.throttled.push(cdp);
      }
    },
    async close() {
      page.close();
      for (const c of app.throttled) c.close();
      main?.close();
      if (child.exitCode === null) {
        // Windows has no signals: end the whole tree, or helpers outlive the run and skew the next one.
        if (process.platform === "win32") {
          try {
            execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
          } catch {
            child.kill();
          }
        } else child.kill("SIGTERM");
        const t = setTimeout(() => (process.platform === "win32" ? child.kill() : child.kill("SIGKILL")), 8_000);
        await exited;
        clearTimeout(t);
      }
    },
  };
  if (throttle > 1) await app.throttleAll(throttle);
  return app;
}

/** Resolve when `selector` is in the page, with the time (epoch ms) it appeared. */
export async function whenShown(page, selector, { timeout = 90_000 } = {}) {
  // The window's first document is a blank one the real page replaces: start over when it goes.
  for (let i = 0; i < 200; i++) {
    try {
      const ready = await page.eval(`location.href.includes("view=") && document.readyState !== "loading"`);
      if (!ready) {
        await sleep(5);
        continue;
      }
      return await observe(page, selector, timeout);
    } catch (err) {
      if (!/context|destroyed|navigat/i.test(err.message)) throw err;
      await sleep(5);
    }
  }
  throw new Error(`the page never settled for ${selector}`);
}

function observe(page, selector, timeout) {
  return page.eval(
    `new Promise((resolve, reject) => {
      const at = () => performance.timeOrigin + performance.now();
      const hit = () => document.querySelector(${JSON.stringify(selector)});
      if (hit()) return resolve({ at: at(), already: true });
      const obs = new MutationObserver(() => { if (hit()) { obs.disconnect(); resolve({ at: at(), already: false }); } });
      obs.observe(document, { childList: true, subtree: true });
      setTimeout(() => { obs.disconnect(); reject(new Error("not shown: ${selector}")); }, ${timeout});
    })`,
    { timeout: timeout + 5_000 },
  );
}

/** Wait until `fn` (a page expression) is truthy. */
export async function until(page, expression, { timeout = 120_000, every = 100 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = await page.eval(expression).catch(() => null);
    if (v) return v;
    await sleep(every);
  }
  throw new Error(`timed out waiting for: ${expression.slice(0, 100)}`);
}

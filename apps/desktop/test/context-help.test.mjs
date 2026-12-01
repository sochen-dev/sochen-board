/**
 * Context help in the main process, against @sochen/context's fake server
 * (a real child process) run through the real watchdog: it starts only
 * when a task asks, stops on quit and when the app is killed, restarts
 * once after a crash and then stays off, and Claude Code's compaction hook
 * gets the summary through the relay. No real binary, no network.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startContext } from "@sochen/context";
import { Fleet } from "@sochen/engine/fleet.mjs";
import { createContextHelp, probeVersion, watchdogSpawn } from "../main/context-help.mjs";
import { compactAnswer, startRelay } from "../main/relay.mjs";

const FAKE = fileURLToPath(new URL("../node_modules/@sochen/context/test/fake-server.mjs", import.meta.url));
const FAKE_CLAUDE = fileURLToPath(new URL("../node_modules/@sochen/engine/test/fake-claude-stream.mjs", import.meta.url));
const APP = fileURLToPath(new URL("./context-app.mjs", import.meta.url));

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

const until = (fn, ms = 10_000) =>
  new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = async () => {
      const v = await fn();
      if (v) return resolve(v);
      if (Date.now() - t0 > ms) return reject(new Error("timed out waiting"));
      setTimeout(tick, 25);
    };
    tick();
  });

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};

const serverPid = async (report) => JSON.parse(await readFile(report, "utf8")).pid;

/** Context help on the fake server, with a spawn count. */
async function helpWith({ mode = "ok", path = FAKE, restartDelayMs = 50, ...rest } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "sochen-context-help-"));
  const report = join(dataDir, "report.json");
  const spawned = [];
  const base = watchdogSpawn();
  const help = createContextHelp({
    dataDir,
    binaryPath: () => path,
    probe: async () => "0.1.0",
    restartDelayMs,
    spawn: (command, args, options) => {
      const child = base(command, args, options);
      spawned.push(child);
      return child;
    },
    start: (options) =>
      startContext({ ...options, startTimeoutMs: 5_000, binary: { command: process.execPath, args: [FAKE, `--mode=${mode}`, `--report=${report}`] } }),
    ...rest,
  });
  cleanup.push(() => help.close());
  return { help, dataDir, report, spawned };
}

const post = (url, path, headers = {}, body = "{}") =>
  new Promise((resolve, reject) => {
    const req = request(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.end(body);
  });

test("nothing starts until a task asks; then it runs from the path in settings and answers", async () => {
  const changes = [];
  const { help, spawned, report, dataDir } = await helpWith({ onChange: () => changes.push(1) });
  assert.equal(spawned.length, 0);
  assert.deepEqual(help.status(), { state: "idle", reason: null, command: FAKE, via: "settings", version: null, path: FAKE });
  assert.equal((await help.client.addEvents("s1", [])).available, false, "no session can exist before a start");

  const s = await help.client.startSession({ repo: "acme/widgets", root: "/w" });
  assert.equal(s.available, true);
  assert.equal(spawned.length, 1);
  assert.ok((await help.client.addEvents(s.sessionId, [{ tool: "bash", args: { command: "npm test" }, output: "1 failed", isError: true }])).available);
  const c = await help.client.compact(s.sessionId);
  assert.match(c.summary, /Context paged out/);
  await until(() => help.status().version === "0.1.0");
  assert.equal(help.status().state, "running");
  assert.ok(changes.length > 0, "the settings page hears about it");

  // The server got its data folder and nothing of the app's environment.
  const seen = JSON.parse(await readFile(report, "utf8"));
  assert.equal(seen.env.PAGEFAULT_DB, join(dataDir, "context", "context.db"));
  assert.equal(seen.env.ELECTRON_RUN_AS_NODE, undefined, "only the watchdog runs as Node");
  assert.equal(seen.env.PAGEFAULT_HOST, "127.0.0.1");
});

test("a path that does not exist is 'not found', and every call fails open", async () => {
  const { help, spawned } = await helpWith({ path: join(tmpdir(), "no-such-context-server") });
  assert.equal(help.status().state, "missing");
  const r = await help.client.startSession({ repo: "r" });
  assert.equal(r.available, false);
  assert.match(r.reason, /no context server at/);
  assert.equal(spawned.length, 0, "nothing is downloaded or run");
});

test("quitting stops the server through its watchdog", async () => {
  const { help, report, spawned } = await helpWith();
  assert.ok((await help.client.startSession({ repo: "r" })).available);
  const pid = await serverPid(report);
  assert.ok(alive(pid));
  await help.close();
  await until(() => !alive(pid));
  assert.notEqual(spawned[0].exitCode ?? spawned[0].signalCode, null, "the watchdog is gone too");
  assert.equal((await help.client.startSession({ repo: "r" })).available, false, "nothing starts after quit");
});

test("a killed app does not leave the server behind", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sochen-context-app-"));
  const report = join(dataDir, "report.json");
  const app = spawn(process.execPath, [APP, dataDir, report], { stdio: ["ignore", "pipe", "inherit"] });
  cleanup.push(() => app.exitCode === null && app.kill("SIGKILL"));
  let out = "";
  app.stdout.on("data", (c) => (out += c));
  await until(() => out.includes("\n"));
  assert.equal(out.trim(), "ready");
  const pid = await serverPid(report);
  assert.ok(alive(pid));
  app.kill("SIGKILL"); // no exit handlers run, as when the app is force-closed
  await until(() => !alive(pid));
});

test("a crash while running restarts it once; a second crash leaves it off for the session", async () => {
  const { help, spawned } = await helpWith({ mode: "die-after-health" });
  await help.client.startSession({ repo: "r" });
  await until(() => help.status().state === "off");
  assert.equal(spawned.length, 2, "one start and one restart, no more");
  assert.match(help.status().reason, /exiting twice/);
  const r = await help.client.startSession({ repo: "r" });
  assert.equal(r.available, false);
  assert.equal(spawned.length, 2);

  // A new path in settings is a fresh start.
  await help.setPath();
  assert.equal(help.status().state, "idle");
});

test("a server that never gets healthy fails open and is not retried", async () => {
  const { help, spawned } = await helpWith({ mode: "crash" });
  const r = await help.client.startSession({ repo: "r" });
  assert.equal(r.available, false);
  assert.equal(help.status().state, "failed");
  await help.client.startSession({ repo: "r" });
  assert.equal(spawned.length, 3, "the package's own retries for a lost port race, then nothing");
});

test("a changed path stops the running server; the next task starts again", async () => {
  const { help, report, spawned } = await helpWith();
  await help.client.startSession({ repo: "r" });
  const pid = await serverPid(report);
  await help.setPath();
  await until(() => !alive(pid));
  assert.ok((await help.client.startSession({ repo: "r" })).available);
  assert.equal(spawned.length, 2);
});

test("turned off, nothing starts and every call says so; turning it off stops a running server", async () => {
  let on = false;
  const { help, report, spawned } = await helpWith({ enabled: () => on });
  const off = help.status();
  assert.equal(off.state, "disabled");
  assert.equal(off.command, FAKE, "the settings page still shows which binary it would run");
  const r = await help.client.startSession({ repo: "r" });
  assert.equal(r.available, false);
  assert.match(r.reason, /context help is off/);
  assert.equal(spawned.length, 0);

  on = true;
  await help.reset();
  assert.equal(help.status().state, "idle");
  assert.ok((await help.client.startSession({ repo: "r" })).available);
  const pid = await serverPid(report);

  on = false;
  await help.reset();
  await until(() => !alive(pid));
  assert.equal(help.status().state, "disabled");
  assert.match((await help.client.compact("s1")).reason, /context help is off/);
  assert.equal(spawned.length, 1);
});

test("turned off and nothing found, the reason is the lookup's", async () => {
  const { help } = await helpWith({ enabled: () => false, path: join(tmpdir(), "no-such-context-server") });
  assert.equal(help.status().state, "disabled");
  assert.equal(help.status().command, null);
  assert.match(help.status().reason, /no context server at/);
});

test("the version comes from --version when the binary prints one", async () => {
  assert.match(await probeVersion(process.execPath), /^\d+\.\d+\.\d+/);
  assert.equal(await probeVersion(join(tmpdir(), "no-such-binary")), null);
});

test("Claude Code's compaction hook gets the summary through the relay, or nothing", async () => {
  process.env.SOCHEN_CLAUDE = `node ${FAKE_CLAUDE}`;
  const { help } = await helpWith();
  const fleet = new Fleet({ record: false, defaults: { verify: false, context: help.client } });
  cleanup.push(() => fleet.closeAll());
  const relay = await startRelay(fleet, "relay-token");
  cleanup.push(() => new Promise((r) => relay.server.close(r)));
  fleet.defaults.relay = { url: relay.url, token: "relay-token" };
  const dir = await mkdtemp(join(tmpdir(), "sochen-context-task-"));
  const s = fleet.get(fleet.launch({ agent: "claude", cwd: dir, prompt: "edit then test", handoff: "t" }).id);
  await until(() => s.status === "done");

  const hook = await post(relay.url, `/api/fleet/${s.id}/context`, { "x-sochen-token": "relay-token" }, JSON.stringify({ hook_event_name: "SessionStart", source: "compact" }));
  assert.equal(hook.status, 200);
  assert.equal(hook.body.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(hook.body.hookSpecificOutput.additionalContext, /Context paged out/);

  assert.equal((await post(relay.url, `/api/fleet/${s.id}/context`, { "x-sochen-token": "wrong" })).status, 403);
  assert.deepEqual((await post(relay.url, "/api/fleet/nobody/context", { "x-sochen-token": "relay-token" })).body, {});
  assert.deepEqual(compactAnswer(null), {});

  // With the server gone, the hook answers nothing and Claude Code compacts on its own.
  await help.close();
  assert.deepEqual((await post(relay.url, `/api/fleet/${s.id}/context`, { "x-sochen-token": "relay-token" })).body, {});
});

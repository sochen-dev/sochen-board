/**
 * Side effects (Slack, the tray, what teammates see) run on their own
 * change signal: whether a window is open, how often windows are sent
 * state, or how far their Needs-you list is cut, never changes what is
 * posted or shown. OS notifications go through the gate once per item.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "@sochen/store";
import { createEffects } from "../main/effects.mjs";
import { createIntegrations } from "../main/integrations.mjs";
import { boundNeeds } from "../main/needs.mjs";
import { NotificationGate } from "../main/notify-policy.mjs";
import { SecretBox } from "../main/secrets.mjs";
import { throttle } from "../main/throttle.mjs";
import { fakeService } from "../node_modules/@sochen/integrations/test/fake-service.mjs";

const cleanups = [];
after(async () => {
  for (const fn of cleanups.reverse()) await fn();
});

const fakeSafeStorage = () => ({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "gnome_libsecret",
  encryptString: (s) => Buffer.from(`enc:${Buffer.from(s).map((b) => b ^ 0x5a).toString("base64")}`),
  decryptString: (b) => Buffer.from(Buffer.from(String(b).slice(4), "base64").map((x) => x ^ 0x5a)).toString(),
});

const SLACK_PATH = "/services/T1/B1/SECRETPATH";

async function dataDir() {
  const dir = await mkdtemp(join(tmpdir(), "sochen-effects-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** The app's integrations on `dir`, as a fresh start would open them: the same store and secrets file. */
async function openApp(dir, slack, clock) {
  const store = openStore(join(dir, "board.db"));
  const secrets = await new SecretBox({ file: join(dir, "integrations.secrets.json"), safeStorage: fakeSafeStorage(), platform: "linux" }).load();
  const config = { current: {} };
  const integrations = createIntegrations({
    secrets,
    getConfig: () => config.current,
    setConfig: async (next) => {
      config.current = JSON.parse(JSON.stringify(next));
    },
    store,
    bases: { slack: slack.base },
    now: () => clock.now,
  });
  return { store, secrets, integrations, config };
}

const need = (i, since) => ({ key: `task:t${i}`, since, name: `Task ${i}`, kind: "permission", project: "/src/web", agent: "Claude Code", tier: 0 });

test("the throttle runs at once, then at most once per wait, and never drops the last call", async () => {
  let t = 0;
  const queue = [];
  const timers = {
    setTimeout: (fn, ms) => {
      const h = { fn, at: t + ms };
      queue.push(h);
      return h;
    },
    clearTimeout: (h) => queue.splice(queue.indexOf(h), 1),
  };
  const advance = (ms) => {
    const end = t + ms;
    for (;;) {
      queue.sort((a, b) => a.at - b.at);
      const next = queue[0];
      if (!next || next.at > end) break;
      queue.shift();
      t = next.at;
      next.fn();
    }
    t = end;
  };
  const runs = [];
  const th = throttle(() => runs.push(t), { wait: 100, timers, now: () => t });
  // A call every 10 ms for a second: one run at the start, then one every 100 ms.
  for (let i = 0; i < 100; i++) {
    th.call();
    advance(10);
  }
  advance(200);
  assert.equal(runs[0], 0);
  const gaps = runs.slice(1).map((r, i) => r - runs[i]);
  assert.ok(gaps.every((g) => g === 100), `gaps ${gaps}`);
  // The last call (at 990 ms) is covered by a run after it.
  assert.ok(runs.at(-1) >= 990);
  assert.ok(runs.length >= 10 && runs.length <= 12, `${runs.length} runs`);
});

test("Slack gets one post per Needs-you item with no window open, however fast the work changes, and none again after a restart", async () => {
  const slack = await fakeService([{ method: "POST", path: SLACK_PATH, reply: () => ({ text: "ok" }) }]);
  cleanups.push(() => slack.close());
  const clock = { now: Date.parse("2026-11-27T10:00:00Z") };
  const dir = await dataDir();
  let app = await openApp(dir, slack, clock);
  await app.integrations.connect("slack", { token: `${slack.base}${SLACK_PATH}`, values: { mode: "webhook" } });
  await app.integrations.configure("slack", { notifyNeeds: true });
  clock.now = Date.parse("2026-11-27T10:01:00Z");

  // The work: items come and stay while the agents keep streaming.
  let needs = [];
  const windows = []; // no window is open; nothing here is ever sent state
  const effects = createEffects({
    view: () => ({ needs, runs: [] }),
    sinks: { slack: (v) => app.integrations.watch({ needs: v.needs, runs: v.runs }) },
    wait: 5,
  });
  for (let i = 0; i < 300; i++) {
    if (i % 30 === 0) needs = [...needs, need(i / 30, `2026-11-27T10:02:${String(i / 30).padStart(2, "0")}Z`)];
    effects.changed();
    if (i % 7 === 0) await new Promise((r) => setTimeout(r, 1));
  }
  await new Promise((r) => setTimeout(r, 20));
  await effects.flush();
  assert.equal(windows.length, 0);
  const posted = slack.requests.map((r) => r.body.text);
  assert.equal(posted.length, 10, posted.join("\n"));
  assert.equal(new Set(posted).size, 10);

  // A restart: the same store, a new process's memory. Nothing is posted twice.
  effects.stop();
  app.store.close();
  app = await openApp(dir, slack, clock);
  cleanups.push(() => app.store.close());
  const again = createEffects({ view: () => ({ needs, runs: [] }), sinks: { slack: (v) => app.integrations.watch(v) }, wait: 5 });
  for (let i = 0; i < 50; i++) again.changed();
  await new Promise((r) => setTimeout(r, 20));
  await again.flush();
  assert.equal(slack.requests.length, 10);
});

test("cutting the windows' Needs you to its top never hides an item from Slack", async () => {
  const slack = await fakeService([{ method: "POST", path: SLACK_PATH, reply: () => ({ text: "ok" }) }]);
  cleanups.push(() => slack.close());
  const clock = { now: Date.parse("2026-11-27T10:00:00Z") };
  const app = await openApp(await dataDir(), slack, clock);
  cleanups.push(() => app.store.close());
  await app.integrations.connect("slack", { token: `${slack.base}${SLACK_PATH}`, values: { mode: "webhook" } });
  await app.integrations.configure("slack", { notifyNeeds: true });
  clock.now = Date.parse("2026-11-27T10:01:00Z");
  const all = Array.from({ length: 120 }, (_, i) => need(i, new Date(Date.parse("2026-11-27T10:02:00Z") + i * 1000).toISOString()));

  const sent = [];
  const effects = createEffects({
    view: () => ({ needs: all, runs: [] }),
    sinks: {
      slack: (v) => app.integrations.watch(v),
      // What a window is sent: the top 50 and the count.
      window: (v) => sent.push(boundNeeds(v.needs, 50)),
    },
    wait: 5,
  });
  effects.changed();
  await new Promise((r) => setTimeout(r, 10));
  await effects.flush();
  assert.equal(sent[0].items.length, 50);
  assert.equal(sent[0].total, 120);
  assert.equal(slack.requests.length, 120);
});

test("an OS notification is shown once per item, under rapid changes and after a restart", async () => {
  const dir = await dataDir();
  let store = openStore(join(dir, "board.db"));
  const gateOn = (s) =>
    new NotificationGate({
      wasNotified: (key) => s.wasNotified(key),
      record: (key) => s.appendEvent({ kind: "notified", payload: { key } }),
      getSettings: () => ({ notify: true }),
    });
  let gate = gateOn(store);
  const item = { key: "ask:t1:req-1", kind: "ask", yourMove: true, taskId: "t1", project: "/src/web", title: "asks", body: "Bash" };
  const toasts = [];
  // Every change of the session asks again; only the first may show.
  for (let i = 0; i < 200; i++) if (gate.decide(item) === "toast") toasts.push(item.key);
  assert.deepEqual(toasts, ["ask:t1:req-1"]);
  store.close();
  store = openStore(join(dir, "board.db"));
  cleanups.push(() => store.close());
  gate = gateOn(store);
  assert.equal(gate.decide(item), "skip");
  assert.equal(gate.decide({ ...item, key: "ask:t1:req-2" }), "toast");
});

test("a sink that throws or rejects does not stop the others", async () => {
  const lines = [];
  const seen = [];
  const effects = createEffects({
    view: () => ({ n: 1 }),
    sinks: {
      a: () => {
        throw new Error("boom");
      },
      b: () => Promise.reject(new Error("later")),
      c: (v) => seen.push(v.n),
    },
    wait: 1,
    log: (l) => lines.push(l),
  });
  effects.changed();
  await new Promise((r) => setTimeout(r, 5));
  await effects.flush();
  assert.deepEqual(seen, [1]);
  assert.deepEqual(lines.sort(), ["a: boom", "b: later"]);
});

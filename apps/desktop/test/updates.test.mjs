import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { DAY_MS, allowedUpdateUrl, createUpdates, guardUpdaterSession, isDue, isNewer, scrubHeaders, updateSupport, versionFromReleaseUrl } from "../main/updates.mjs";

/** The settings file, in memory. */
function fakeSettings(value = {}) {
  const v = { checkForUpdates: null, lastUpdateCheck: null, ...value };
  return { get: () => v, set: async (patch) => Object.assign(v, patch) };
}

/** electron-updater's autoUpdater, as far as the app uses it. */
function fakeUpdater({ available = true, version = "0.2.0", fail = null } = {}) {
  const u = new EventEmitter();
  u.checks = 0;
  u.installs = [];
  u.cancelled = 0;
  u.checkForUpdates = async () => {
    u.checks++;
    if (fail) throw new Error(fail);
    if (!available) {
      u.emit("update-not-available", { version: "0.1.0" });
      return { isUpdateAvailable: false };
    }
    u.emit("update-available", { version });
    return { isUpdateAvailable: true, cancellationToken: { cancel: () => u.cancelled++ } };
  };
  u.quitAndInstall = (...args) => u.installs.push(args);
  return u;
}

/** Timers that fire only when told to. */
function fakeTimers() {
  const once = new Map();
  const every = new Map();
  let next = 0;
  return {
    once,
    every,
    setTimer: (fn) => (once.set(++next, fn), next),
    clearTimer: (id) => once.delete(id),
    setRepeat: (fn) => (every.set(++next, fn), next),
    clearRepeat: (id) => every.delete(id),
    fireAll() {
      for (const fn of [...once.values(), ...every.values()]) fn();
    },
  };
}

const settle = () => new Promise((r) => setImmediate(r));

function setup({ settings = fakeSettings(), support = { kind: "appimage", reason: null }, updater = fakeUpdater(), clock = { t: Date.parse("2026-11-01T09:00:00Z") } } = {}) {
  const timers = fakeTimers();
  let loads = 0;
  const updates = createUpdates({
    settings,
    support,
    load: () => {
      loads++;
      return updater;
    },
    now: () => clock.t,
    ...timers,
  });
  return { updates, settings, updater, timers, clock, loads: () => loads };
}

test("only the NSIS install and the AppImage update themselves", () => {
  const exe = join("C:", "Users", "a", "AppData", "Local", "Programs", "sochen-board", "Sochen Board.exe");
  const uninstaller = join("C:", "Users", "a", "AppData", "Local", "Programs", "sochen-board", "Uninstall Sochen Board.exe");
  assert.equal(updateSupport({ packaged: true, platform: "win32", execPath: exe, exists: (p) => p === uninstaller }).kind, "nsis");
  const portable = updateSupport({ packaged: true, platform: "win32", execPath: exe, exists: () => false });
  assert.equal(portable.kind, null);
  assert.match(portable.reason, /portable/);
  assert.equal(updateSupport({ packaged: true, platform: "linux", env: { APPIMAGE: "/home/a/sochen-board.AppImage", APPDIR: "/tmp/.mount_a" }, execPath: "/tmp/.mount_a/sochen-board" }).kind, "appimage");
  // Started from a terminal inside another AppImage: its variables are not this copy's.
  assert.equal(updateSupport({ packaged: true, platform: "linux", env: { APPIMAGE: "/opt/editor.AppImage", APPDIR: "/tmp/.mount_ed" }, execPath: "/usr/lib/sochen-board/sochen-board" }).kind, null);
  const deb = updateSupport({ packaged: true, platform: "linux", env: {} });
  assert.equal(deb.kind, null);
  assert.match(deb.reason, /package manager/);
  assert.equal(updateSupport({ packaged: false, platform: "linux", env: { APPIMAGE: "x" } }).kind, null);
});

test("a check is due at most once a day", () => {
  const now = Date.parse("2026-11-02T09:00:00Z");
  assert.equal(isDue(null, now), true);
  assert.equal(isDue("not a date", now), true);
  assert.equal(isDue(new Date(now - DAY_MS + 60_000).toISOString(), now), false);
  assert.equal(isDue(new Date(now - DAY_MS).toISOString(), now), true);
  assert.equal(isDue(new Date(now + 60_000).toISOString(), now), true, "a clock set back is due once");
});

test("update requests reach only GitHub's release hosts over https", () => {
  assert.equal(allowedUpdateUrl("https://github.com/sochen-dev/sochen-board/releases.atom"), true);
  assert.equal(allowedUpdateUrl("https://release-assets.githubusercontent.com/x"), true);
  assert.equal(allowedUpdateUrl("http://github.com/sochen-dev/sochen-board/releases.atom"), false);
  assert.equal(allowedUpdateUrl("https://github.com.example.net/x"), false);
  assert.equal(allowedUpdateUrl("https://user:pw@github.com/x"), false);
  assert.equal(allowedUpdateUrl("https://example.com/latest.yml"), false);
  assert.equal(allowedUpdateUrl("not a url"), false);
});

test("an update request carries no id, cookie or token", () => {
  const out = scrubHeaders({
    "x-user-staging-id": "1b6f0e9c-0000-4000-8000-000000000000",
    Cookie: "a=b",
    authorization: "placeholder",
    "User-Agent": "electron-builder",
    Accept: "application/xml",
    "Cache-Control": "no-cache",
    Range: "bytes=0-10",
  });
  assert.deepEqual(out, { Accept: "application/xml", "Cache-Control": "no-cache", Range: "bytes=0-10", "User-Agent": "Sochen-Board-Updater" });
});

test("the updater's session refuses other hosts, scrubs headers and keeps no cookies", () => {
  const handlers = {};
  const ses = { webRequest: { onBeforeRequest: (fn) => (handlers.request = fn), onBeforeSendHeaders: (fn) => (handlers.headers = fn), onHeadersReceived: (fn) => (handlers.received = fn) } };
  guardUpdaterSession(ses);
  let verdict;
  handlers.request({ url: "https://example.com/x" }, (v) => (verdict = v));
  assert.deepEqual(verdict, { cancel: true });
  handlers.request({ url: "https://github.com/sochen-dev/sochen-board/releases.atom" }, (v) => (verdict = v));
  assert.deepEqual(verdict, { cancel: false });
  handlers.headers({ requestHeaders: { "x-user-staging-id": "id", Accept: "*/*" } }, (v) => (verdict = v));
  assert.deepEqual(verdict.requestHeaders, { Accept: "*/*", "User-Agent": "Sochen-Board-Updater" });
  handlers.received({ responseHeaders: { "Set-Cookie": ["_octo=1"], "content-type": ["text/xml"] } }, (v) => (verdict = v));
  assert.deepEqual(verdict.responseHeaders, { "content-type": ["text/xml"] });
});

test("never answered: on by default, but nothing goes out before the notice is shown", async () => {
  const t = setup();
  assert.equal(t.updates.needsNotice(), true);
  assert.equal(t.updates.view().status, "notice");
  assert.equal(t.updates.view().choice, true);
  t.updates.start();
  t.timers.fireAll();
  await t.updates.checkNow();
  await settle();
  assert.equal(t.loads(), 0);
  assert.equal(t.updater.checks, 0);
  // Once it is shown, checks begin.
  await t.updates.acknowledge();
  assert.equal(t.updates.needsNotice(), false);
  assert.equal(t.settings.get().checkForUpdates, null, "an acknowledged notice is not an answer: still the default");
  t.timers.fireAll();
  await settle();
  assert.equal(t.updater.checks, 1);
});

test("someone who turned checks off stays off; nothing is loaded or sent", async () => {
  const t = setup({ settings: fakeSettings({ checkForUpdates: false }) });
  assert.equal(t.updates.needsNotice(), false);
  t.updates.start();
  t.timers.fireAll();
  await t.updates.checkNow();
  assert.equal(t.loads(), 0);
  assert.equal(t.updater.checks, 0);
  assert.equal(t.updates.view().status, "off");
});

test("a copy that cannot install still says a newer version exists", async () => {
  const support = { kind: null, manual: true, reason: "Installed from a .deb or .rpm" };
  let asked = 0;
  const t = setup({ support, settings: fakeSettings({ updateNoticeSeen: true }) });
  const updates = createUpdates({ settings: t.settings, support, load: () => assert.fail("never loads the updater"), latest: async () => (asked++, "0.2.0"), currentVersion: "0.1.1", ...t.timers });
  await updates.checkNow();
  assert.equal(updates.view().status, "available");
  assert.equal(updates.view().version, "0.2.0");
  assert.equal(updates.view().supported, false);
  assert.equal(asked, 1);
  const same = createUpdates({ settings: t.settings, support, load: () => assert.fail("never loads"), latest: async () => "0.1.1", currentVersion: "0.1.1", ...t.timers });
  await same.checkNow();
  assert.equal(same.view().status, "current");
});

test("release versions: read from the tag address, compared by number", () => {
  assert.equal(versionFromReleaseUrl("https://github.com/sochen-dev/sochen-board/releases/tag/v0.2.0"), "0.2.0");
  assert.equal(versionFromReleaseUrl("https://github.com/sochen-dev/sochen-board/releases"), null);
  assert.equal(isNewer("0.10.0", "0.9.9"), true);
  assert.equal(isNewer("0.1.1", "0.1.1"), false);
  assert.equal(isNewer("0.1.0", "0.1.1"), false);
  assert.equal(isNewer("junk", "0.1.1"), false);
});

test("a copy that never checks shows no notice", () => {
  const t = setup({ support: { kind: null, manual: false, reason: "Running from source" } });
  assert.equal(t.updates.needsNotice(), false);
  assert.equal(t.updates.view().status, "unsupported");
});

test("on: checks once a day, downloads, and restarts to install", async () => {
  const t = setup({ settings: fakeSettings({ checkForUpdates: true }) });
  await t.updates.choose(true);
  assert.equal(t.settings.get().checkForUpdates, true);
  t.timers.fireAll();
  await settle();
  assert.equal(t.updater.checks, 1);
  assert.equal(t.updater.autoDownload, true);
  assert.equal(t.updater.autoInstallOnAppQuit, true);
  assert.equal(t.updater.allowPrerelease, false);
  assert.equal(t.updates.view().status, "downloading");
  assert.equal(t.updates.view().version, "0.2.0");
  assert.ok(t.settings.get().lastUpdateCheck);

  // An hour later: not due again.
  t.clock.t += 60 * 60 * 1000;
  t.timers.fireAll();
  await settle();
  assert.equal(t.updater.checks, 1);

  t.updater.emit("download-progress", { percent: 41.6 });
  assert.equal(t.updates.view().percent, 42);
  t.updater.emit("update-downloaded", { version: "0.2.0" });
  assert.equal(t.updates.view().status, "ready");
  const r = await t.updates.restart();
  assert.equal(r.restarted, true);
  assert.deepEqual(t.updater.installs, [[true, true]]);
});

test("a failed check still waits a day, and says why plainly", async () => {
  const t = setup({ settings: fakeSettings({ checkForUpdates: true }), updater: fakeUpdater({ fail: "net::ERR_NAME_NOT_RESOLVED" }) });
  t.updates.start();
  t.timers.fireAll();
  await settle();
  assert.equal(t.updates.view().status, "error");
  assert.equal(t.updates.view().error, "Could not reach GitHub.");
  t.clock.t += 2 * 60 * 60 * 1000;
  t.timers.fireAll();
  await settle();
  assert.equal(t.updater.checks, 1);
  t.clock.t += DAY_MS;
  t.timers.fireAll();
  await settle();
  assert.equal(t.updater.checks, 2);
});

test("nothing newer: says it is current", async () => {
  const t = setup({ settings: fakeSettings({ checkForUpdates: true }), updater: fakeUpdater({ available: false }) });
  await t.updates.checkNow();
  assert.equal(t.updates.view().status, "current");
});

test("turning checks off stops the download and the timers", async () => {
  const t = setup({ settings: fakeSettings({ checkForUpdates: true }) });
  t.updates.start();
  await t.updates.checkNow();
  assert.equal(t.updates.view().status, "downloading");
  await t.updates.choose(false);
  assert.equal(t.updater.cancelled, 1);
  assert.equal(t.updater.autoInstallOnAppQuit, false);
  assert.equal(t.updates.view().status, "off");
  assert.equal(t.timers.once.size + t.timers.every.size, 0);
  assert.equal((await t.updates.restart()).restarted, false);
});

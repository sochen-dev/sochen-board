/**
 * Updates, only when the person said yes.
 *
 * Off (or not answered yet) means no network call at all: electron-updater
 * is not even loaded. On, it asks GitHub Releases of sochen-dev/sochen-board
 * at most once a day, downloads a newer version in the background, checks
 * it against the sha512 in the release's latest.yml (and, on Windows, the
 * installer's signature when the build was signed), and installs it when
 * the app quits or the person picks Restart to update.
 *
 * What goes out is the request for the release feed and the files it
 * names: no ID, no usage data, no cookies. electron-updater would send a
 * random per-install id (`x-user-staging-id`, for staged rollouts); the
 * updater's own network session drops it, and every header but a few
 * plain ones, and refuses any host but GitHub's.
 *
 * Only two kinds of install can update themselves: the Windows installer
 * (NSIS) and the AppImage. A .deb or .rpm belongs to the system's package
 * manager, and the portable zip to whoever unpacked it.
 */
import { ownAppImage } from "./appimage.mjs";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const RELEASES_URL = "https://github.com/sochen-dev/sochen-board/releases";
/** The hosts an update check and download may reach: the feed, the release files, and where GitHub redirects them. */
export const UPDATE_HOSTS = ["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"];
/** electron-updater's own session partition (electronHttpExecutor.js). */
export const UPDATER_PARTITION = "electron-updater";
/** The headers an update request may carry; everything else is dropped. */
const KEEP_HEADERS = new Set(["accept", "range", "if-range", "cache-control"]);
const USER_AGENT = "Sochen-Board-Updater";

/**
 * Whether this copy can update itself, and if not, what to tell the person.
 * Returns `{ kind: "nsis" | "appimage" | null, reason }`.
 */
export function updateSupport({ packaged, platform, env = {}, execPath = "", productName = "Sochen Board", exists = existsSync }) {
  if (!packaged) return { kind: null, reason: "Updates are checked only in an installed copy, not when running from source." };
  if (platform === "win32") {
    // The NSIS installer leaves its uninstaller next to the app; the portable zip has none.
    if (exists(join(dirname(execPath), `Uninstall ${productName}.exe`))) return { kind: "nsis", reason: null };
    return { kind: null, reason: "This is the portable copy. Download a new one from the releases page when you want it." };
  }
  if (platform === "linux") {
    if (ownAppImage({ env, execPath })) return { kind: "appimage", reason: null };
    return { kind: null, reason: "Installed from a .deb or .rpm: update it the way you installed it (your package manager, or the new package from the releases page)." };
  }
  return { kind: null, reason: "Updates are not offered on this system." };
}

/** At most once a day. A clock that went backwards counts as due, once. */
export function isDue(lastCheck, now) {
  const last = Date.parse(lastCheck ?? "");
  if (!Number.isFinite(last)) return true;
  const elapsed = now - last;
  return elapsed >= DAY_MS || elapsed < 0;
}

/** Only https, only GitHub's release hosts. */
export function allowedUpdateUrl(url, hosts = UPDATE_HOSTS) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && !u.username && !u.password && hosts.includes(u.hostname);
  } catch {
    return false;
  }
}

/** The headers an update request goes out with: a few plain ones and a fixed user agent. */
export function scrubHeaders(headers = {}) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (KEEP_HEADERS.has(name.toLowerCase())) out[name] = value;
  }
  out["User-Agent"] = USER_AGENT;
  return out;
}

/** Lock the updater's network session: GitHub's hosts only, scrubbed headers, no cookies kept. */
export function guardUpdaterSession(ses, { hosts = UPDATE_HOSTS, allow = (url) => allowedUpdateUrl(url, hosts), log = () => {} } = {}) {
  ses.webRequest.onBeforeRequest((details, callback) => {
    const ok = allow(details.url);
    if (!ok) log(`updates: blocked a request to ${String(details.url).slice(0, 80)}`);
    callback({ cancel: !ok });
  });
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    callback({ requestHeaders: scrubHeaders(details.requestHeaders) });
  });
  // Nothing GitHub sets is kept for the next request.
  ses.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders };
    for (const name of Object.keys(headers)) if (name.toLowerCase() === "set-cookie") delete headers[name];
    callback({ responseHeaders: headers });
  });
}

/** A message short enough for the Settings row, without paths or tokens. */
function shortError(err) {
  const text = String(err?.message ?? err ?? "unknown error").split("\n")[0];
  if (/ENOTFOUND|EAI_AGAIN|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|net::ERR_/.test(text)) return "Could not reach GitHub.";
  if (/sha512|checksum/i.test(text)) return "The download did not match its checksum, so it was thrown away.";
  if (/signature|publisherName|not signed/i.test(text)) return "The download's signature did not check out, so it was thrown away.";
  if (/No published versions|404/.test(text)) return "No published release yet.";
  return text.slice(0, 160);
}

/**
 * The update checker. `load()` resolves electron-updater's `autoUpdater`;
 * it is called only once the person has turned checks on.
 */
export function createUpdates({
  settings,
  support,
  load,
  onChange = () => {},
  log = () => {},
  now = Date.now,
  startDelayMs = 60_000,
  tickMs = 60 * 60 * 1000,
  setTimer = setTimeout,
  setRepeat = setInterval,
  clearRepeat = clearInterval,
  clearTimer = clearTimeout,
}) {
  let updater = null;
  let loading = null;
  let status = "idle"; // idle | checking | downloading | ready | current | error
  let version = null;
  let percent = null;
  let error = null;
  let cancel = null; // the running download's cancellation token
  let first = null;
  let repeat = null;

  const choice = () => settings.get().checkForUpdates ?? null;
  const changed = () => onChange(view());

  function view() {
    const on = choice() === true;
    return {
      choice: choice(),
      supported: Boolean(support.kind),
      kind: support.kind,
      reason: support.reason,
      status: !support.kind ? "unsupported" : choice() === null ? "unanswered" : on || status === "ready" ? status : "off",
      version,
      percent,
      error,
      lastCheck: settings.get().lastUpdateCheck ?? null,
      releasesUrl: RELEASES_URL,
    };
  }

  async function getUpdater() {
    if (updater) return updater;
    loading ??= Promise.resolve(load()).then((u) => {
      u.logger = { info: (m) => log(`updates: ${m}`), warn: (m) => log(`updates: ${m}`), error: (m) => log(`updates: ${String(m).split("\n")[0]}`), debug: () => {} };
      u.autoDownload = true;
      u.autoInstallOnAppQuit = choice() === true;
      u.allowPrerelease = false;
      u.allowDowngrade = false;
      u.fullChangelog = false;
      u.disableWebInstaller = true;
      // Every install is in the rollout, so the per-install id is never
      // needed: no id file is made, and the header that would carry it is
      // dropped by guardUpdaterSession either way.
      u.isUserWithinRollout = () => true;
      u.stagingUserIdPromise = { value: Promise.resolve("00000000-0000-0000-0000-000000000000") };
      u.on("update-available", (info) => {
        status = "downloading";
        version = info?.version ?? null;
        percent = 0;
        changed();
      });
      u.on("update-not-available", () => {
        status = "current";
        changed();
      });
      u.on("download-progress", (p) => {
        percent = Math.round(Number(p?.percent ?? 0));
        changed();
      });
      u.on("update-downloaded", (info) => {
        status = "ready";
        version = info?.version ?? version;
        percent = 100;
        cancel = null;
        changed();
      });
      u.on("error", (err) => {
        if (status === "ready") return;
        status = "error";
        error = shortError(err);
        cancel = null;
        changed();
      });
      updater = u;
      return u;
    });
    return loading;
  }

  async function check() {
    if (choice() !== true || !support.kind) return { checked: false };
    if (["checking", "downloading", "ready"].includes(status)) return { checked: false };
    status = "checking";
    error = null;
    // Counted when it starts, so a failing check still waits a day.
    await settings.set({ lastUpdateCheck: new Date(now()).toISOString() });
    changed();
    try {
      const u = await getUpdater();
      const result = await u.checkForUpdates();
      cancel = result?.cancellationToken ?? null;
      if (!result?.isUpdateAvailable && status === "checking") status = "current";
    } catch (err) {
      if (status !== "ready") {
        status = "error";
        error = shortError(err);
      }
    }
    changed();
    return { checked: true };
  }

  function tick() {
    if (choice() === true && support.kind && isDue(settings.get().lastUpdateCheck, now())) {
      check().catch((err) => log(`updates: ${err.message}`));
    }
  }

  function schedule() {
    stop();
    if (choice() !== true || !support.kind) return;
    first = setTimer(tick, startDelayMs);
    repeat = setRepeat(tick, tickMs);
    first?.unref?.();
    repeat?.unref?.();
  }

  function stop() {
    if (first) clearTimer(first);
    if (repeat) clearRepeat(repeat);
    first = repeat = null;
  }

  return {
    view,
    /** Ask on first run: only when this copy can update and the person has not answered. */
    needsAnswer: () => Boolean(support.kind) && choice() === null,
    start: schedule,
    stop,
    async choose(on) {
      await settings.set({ checkForUpdates: Boolean(on) });
      if (updater) updater.autoInstallOnAppQuit = Boolean(on);
      if (!on) {
        cancel?.cancel?.();
        cancel = null;
        if (status !== "ready") status = "idle";
        percent = status === "ready" ? 100 : null;
      }
      schedule();
      changed();
      return view();
    },
    /** Check now, when the person asks; still only when checks are on. */
    checkNow: check,
    /** Quit, install and start again; only once an update is downloaded. */
    async restart() {
      if (status !== "ready" || !updater) return { restarted: false };
      updater.quitAndInstall(true, true);
      return { restarted: true };
    },
  };
}

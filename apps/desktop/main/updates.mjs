/**
 * Updates: on by default, off for anyone who said no.
 *
 * The one connection the app makes without being asked. It asks GitHub
 * Releases of sochen-dev/sochen-board at most once a day (a GET for the
 * release feed, or for the "latest release" page), downloads a newer
 * version in the background, checks it against the sha512 in the
 * release's latest.yml (and, on Windows, the installer's signature when
 * the build was signed), and installs it when the app quits or the person
 * picks Restart to update. Nothing is sent until the first-run notice has
 * been shown, and a person who turned checks off (or turns them off
 * there) is never asked again: electron-updater is then not even loaded.
 *
 * What goes out is the request for the release feed and the files it
 * names: no ID, no usage data, no cookies. electron-updater would send a
 * random per-install id (`x-user-staging-id`, for staged rollouts); the
 * updater's own network session drops it, and every header but a few
 * plain ones, and refuses any host but GitHub's.
 *
 * Only two kinds of install can update themselves: the Windows installer
 * (NSIS) and the AppImage. A .deb or .rpm belongs to the system's package
 * manager, and the portable zip to whoever unpacked it. Those still make
 * the daily check, only to say a newer version exists and link the
 * releases page ("manual" below); nothing is downloaded.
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
 * Returns `{ kind: "nsis" | "appimage" | null, manual, reason }`; `manual`
 * is an installed copy that cannot update itself but can still be told
 * that a newer version exists.
 */
export function updateSupport({ packaged, platform, env = {}, execPath = "", productName = "Sochen Board", exists = existsSync }) {
  if (!packaged) return { kind: null, manual: false, reason: "Updates are checked only in an installed copy, not when running from source." };
  if (platform === "win32") {
    // The NSIS installer leaves its uninstaller next to the app; the portable zip has none.
    if (exists(join(dirname(execPath), `Uninstall ${productName}.exe`))) return { kind: "nsis", manual: false, reason: null };
    return { kind: null, manual: true, reason: "This is the portable copy. Download a new one from the releases page when you want it." };
  }
  if (platform === "linux") {
    if (ownAppImage({ env, execPath })) return { kind: "appimage", manual: false, reason: null };
    return { kind: null, manual: true, reason: "Installed from a .deb or .rpm: update it the way you installed it (your package manager, or the new package from the releases page)." };
  }
  return { kind: null, manual: false, reason: "Updates are not offered on this system." };
}

/** The version a "latest release" redirect points at (.../releases/tag/v1.2.3), or null. */
export function versionFromReleaseUrl(url) {
  const m = /\/releases\/tag\/v?(\d+\.\d+\.\d+)\/?$/.exec(String(url ?? ""));
  return m ? m[1] : null;
}

/** Whether version `a` is newer than `b`, comparing x.y.z numbers. A pre-release suffix is ignored. */
export function isNewer(a, b) {
  const parts = (v) => String(v ?? "").replace(/^v/, "").split("-")[0].split(".").map((n) => Number.parseInt(n, 10));
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < 3; i++) {
    if (!Number.isFinite(x[i]) || !Number.isFinite(y[i])) return false;
    if (x[i] !== y[i]) return x[i] > y[i];
  }
  return false;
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
 * it is called only once checks are on and the notice has been shown.
 * `latest()` (manual installs) resolves the newest release's version.
 */
export function createUpdates({
  settings,
  support,
  load,
  latest = async () => null,
  currentVersion = "0.0.0",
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

  // On unless the person said no.
  const choice = () => settings.get().checkForUpdates ?? true;
  // Answering counts as having seen the notice; so does a person who opted in before checks were the default.
  const noticed = () => settings.get().checkForUpdates != null || settings.get().updateNoticeSeen === true;
  const canCheck = () => Boolean(support.kind || support.manual);
  // Whether a check may go out now: on, the notice shown, and a copy that checks at all.
  const active = () => choice() && noticed() && canCheck();
  const changed = () => onChange(view());

  function view() {
    return {
      choice: choice(),
      supported: Boolean(support.kind),
      checks: canCheck(),
      manual: Boolean(support.manual),
      kind: support.kind,
      reason: support.reason,
      status: !canCheck() ? "unsupported" : !noticed() ? "notice" : choice() || status === "ready" ? status : "off",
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
      u.autoInstallOnAppQuit = choice();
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
    if (!active()) return { checked: false };
    if (["checking", "downloading", "ready"].includes(status)) return { checked: false };
    status = "checking";
    error = null;
    // Counted when it starts, so a failing check still waits a day.
    await settings.set({ lastUpdateCheck: new Date(now()).toISOString() });
    changed();
    try {
      if (support.manual) {
        const newest = await latest();
        version = newest;
        status = newest && isNewer(newest, currentVersion) ? "available" : "current";
        changed();
        return { checked: true };
      }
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
    if (active() && isDue(settings.get().lastUpdateCheck, now())) {
      check().catch((err) => log(`updates: ${err.message}`));
    }
  }

  function schedule() {
    stop();
    if (!active()) return;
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
    /** Show the first-run notice: only when this copy checks and the person has not seen it. */
    needsNotice: () => canCheck() && !noticed(),
    /** The notice was shown (checks stay on); the first check follows. */
    async acknowledge() {
      await settings.set({ updateNoticeSeen: true });
      schedule();
      changed();
    },
    start: schedule,
    stop,
    async choose(on) {
      await settings.set({ checkForUpdates: Boolean(on), updateNoticeSeen: true });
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

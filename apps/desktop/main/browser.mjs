/**
 * The in-app browser: tabs the main process owns, drawn as native views
 * inside the board's window, with every piece of trusted interface (address
 * bar, tab strip, find bar, permission and download prompts) drawn by the
 * app's own page, never inside a tab.
 *
 * What this file holds, and what it does not:
 *  - Each tab is a WebContentsView whose preferences main forces: sandbox,
 *    context isolation, no Node, no preload, the browser's own in-memory
 *    session. A page gets no app API at all.
 *  - Tab ids live in a main-owned Set; the app-wide "deny everything"
 *    default (index.mjs) steps aside for those ids only, never otherwise.
 *  - Navigation, popups, downloads, permissions and external links all pass
 *    browser-policy.mjs, and what needs the person's yes is asked in the
 *    app's page, with the real origin.
 *  - Hidden tabs sleep: they are throttled, and discarded after N minutes.
 *    Nothing runs on a timer while no tab is hidden-and-live.
 *  - Nothing agent-facing: no tool, no MCP, no tab list reaches an agent.
 *
 * Electron is passed in (`electron`), so the module reads like plain code.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { copyFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BROWSER_PARTITION, GESTURE_MS, SEARCH_ENGINES, cleanBrowserSettings, cleanPinned, downloadFolderOk, externalLaunch, interpretAddress, permissionKey, permissionLabel, popupAllowed, riskyFile, safeFileName, shareChoices, shownOrigin, systemBrowserUrl, tabNavigation, uniqueName,
} from "./browser-policy.mjs";
import { configureBrowserSession, sessionViolation } from "./browser-session.mjs";
import { browserGate } from "./build-age.mjs";

/** How long a prompt waits before it counts as a no. */
const PROMPT_MS = 3 * 60_000;
/** Pages remembered in this run's history. */
const HISTORY_MAX = 500;
/** Downloads listed (this run). */
const DOWNLOADS_MAX = 20;

/**
 * The preferences every tab gets, set here and nowhere else: a page is
 * never trusted with more than the web gives it. `session` is named
 * explicitly so a tab can never fall back to the app's own.
 */
export function tabPreferences(session, { packaged = false } = {}) {
  return {
    session,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webviewTag: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    navigateOnDragDrop: false,
    spellcheck: false,
    safeDialogs: true,
    enableWebSQL: false,
    devTools: !packaged,
  };
}

/** Plain words for a load that failed (Chromium's net error number and name). */
export function loadFailure(code, description) {
  if (code <= -200 && code >= -299) return { title: "This site's security certificate is not trusted", message: "Sochen Board will not open a site whose certificate it cannot verify, and there is no way to continue past this. Check the address, or try again later.", detail: description };
  if (code === -105 || code === -137) return { title: "This address could not be found", message: "Check the spelling, or your connection.", detail: description };
  if (code === -106 || code === -109 || code === -118 || code === -102 || code === -101 || code === -100) return { title: "The connection failed", message: "The site did not answer. Check your connection, or try again later.", detail: description };
  if (code === -20 || code === -21) return { title: "This address is blocked", message: "Sochen Board does not load that address from a page.", detail: description };
  return { title: "This page could not be opened", message: "Something went wrong loading it.", detail: description };
}

export function createBrowser({ electron, getWindow, getSettings, saveSettings, boardPorts = () => [], repos = () => [], dataDir, sochenDir, packaged = false, ageDays = () => null, ownWindows = () => [], onChange = () => {}, openReleases = () => {}, log = () => {}, now = Date.now }) {
  const { WebContentsView, session: electronSession, shell, app, Menu, desktopCapturer, webContents: webContentsApi, clipboard } = electron;

  /** @type {Map<number, any>} */
  const tabs = new Map();
  /** contents id → tab, for the ones with a live view. This is the main-owned Set the app-wide default steps aside for. */
  const byContents = new Map();
  let order = [];
  let activeId = null;
  let nextId = 1;
  let ses = null;
  let bounds = null;
  let paneVisible = false; // the app's page says the browser is on screen and nothing covers it
  let windowShown = true;
  let ageOverride = false;
  let promptSeq = 0;
  let sweeping = null;
  let pushTimer = null;

  const memory = new Map(); // permission key → "allow" | "deny", this run only
  const httpAllowed = new Set(); // origins opened over http, this run
  const allowedSites = new Set(); // sites that may reach the person's network, this run
  const prompts = new Map(); // id → { ...data, resolve }
  const downloads = []; // newest first
  const downloadItems = new Map(); // id → { item, path }
  const history = [];
  const notices = [];

  const settings = () => cleanBrowserSettings(getSettings());
  const gate = () => browserGate(ageDays(), { override: ageOverride });
  const live = () => [...tabs.values()].filter((t) => t.contents);
  const activeTab = () => tabs.get(activeId) ?? null;
  const push = () => {
    // One push for a burst of changes.
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      onChange(view());
    }, 30);
    pushTimer.unref?.();
  };

  // ── Session ────────────────────────────────────────────────────────

  /** The browser's session, made once, with every handler set before any tab loads. */
  function session() {
    if (ses) return ses;
    ses = electronSession.fromPartition(BROWSER_PARTITION);
    configureBrowserSession(
      ses,
      {
        tabOf: (contents) => byContents.get(contents.id) ?? null,
        tabOfFrame: (frame) => {
          const contents = frame ? webContentsApi.fromFrame(frame) : null;
          return contents ? (byContents.get(contents.id) ?? null) : null;
        },
        topUrl: (contents) => contents.mainFrame?.url || contents.getURL(),
        memory,
        remember: (kind, requesting, top, value) => memory.set(permissionKey(kind, requesting, top), value),
        ask,
        pickScreen,
        boardPorts,
        allowedSites,
        httpAllowed,
        topFor,
        gate,
        blocked: noteBlocked,
        resolve: async (name) => {
          const r = await ses.resolveHost(name, { cacheUsage: "allowed" });
          return (r?.endpoints ?? []).map((e) => e.address);
        },
        trace: process.env.SOCHEN_BROWSER_TRACE && !packaged ? (d, verdict) => log(`browser request ${d.method} ${String(d.url).slice(0, 120)} [${d.resourceType}] tab=${d.webContentsId ?? "none"} ${verdict}`) : undefined,
      },
      { log },
    );
    ses.on("will-download", onDownload);
    return ses;
  }

  /** The page a request belongs to, for the network rules: what the tab shows, or what the person just typed. */
  function topFor(details) {
    const tab = byContents.get(details.webContentsId);
    if (!tab) return null;
    if (details.resourceType === "mainFrame" && tab.typed && tab.typed === details.url) return details.url;
    return tab.url || null;
  }

  function noteBlocked(info) {
    const tab = byContents.get(info.tabId);
    if (info.kind === "private" && tab) {
      const key = `${info.site}|${info.host}`;
      if (notices.some((n) => n.key === key)) return;
      notices.push({ key, id: `n${++promptSeq}`, kind: "private", tabId: tab.id, site: info.site, host: info.host, reason: info.reason });
      push();
    } else if (info.kind === "http" && tab && info.url) {
      showPage(tab, "http", { url: info.url });
    } else if (info.kind === "age" && tab) {
      showPage(tab, "age", {});
    }
  }

  // ── Prompts ────────────────────────────────────────────────────────

  /** Put a question in the app's own page. Resolves to the person's answer, or "deny" after a few minutes or when its tab goes. */
  function ask(data) {
    return new Promise((resolve) => {
      const id = `p${++promptSeq}`;
      const timer = setTimeout(() => settle(id, "deny"), PROMPT_MS);
      timer.unref?.();
      prompts.set(id, { ...data, id, resolve, timer });
      // A prompt for a tab the person is not looking at waits for it.
      push();
    });
  }

  function settle(id, answer) {
    const p = prompts.get(id);
    if (!p) return false;
    prompts.delete(id);
    clearTimeout(p.timer);
    p.resolve(answer);
    push();
    return true;
  }

  function dropPromptsOf(tabId) {
    for (const p of [...prompts.values()]) if (p.tabId === tabId) settle(p.id, p.kind === "external" || p.kind === "download" || p.kind === "screen" ? "cancel" : "deny");
    for (let i = notices.length - 1; i >= 0; i--) if (notices[i].tabId === tabId) notices.splice(i, 1);
  }

  /** The person's answer to a prompt, by id. Only the choices that kind offers count. */
  function answer(id, choice) {
    const p = prompts.get(id);
    if (!p) return { ok: false };
    const choices = { permission: ["allow", "deny"], external: ["open", "cancel"], download: ["save", "cancel"], screen: ["tab", "cancel"] }[p.kind] ?? [];
    // A screen or window is named by an id main itself listed.
    const source = p.kind === "screen" && typeof choice === "string" && choice.startsWith("source:") && p.sources?.has(choice.slice(7));
    if (!choices.includes(choice) && !source) return { ok: false };
    settle(id, choice);
    return { ok: true };
  }

  // ── Screen share ───────────────────────────────────────────────────

  async function pickScreen({ tabId, origin, audio }) {
    let sources = [];
    try {
      sources = await desktopCapturer.getSources({ types: ["screen", "window"], thumbnailSize: { width: 240, height: 135 }, fetchWindowIcons: false });
    } catch (err) {
      log(`screen sources: ${err.message}`);
    }
    const own = ownWindows().map((w) => w?.getMediaSourceId?.()).filter(Boolean);
    const offered = shareChoices(sources, { own });
    const board = sources.filter((s) => own.includes(s.id));
    const show = (s) => ({ id: s.id, name: String(s.name ?? "").slice(0, 80), thumb: s.thumbnail && !s.thumbnail.isEmpty() ? s.thumbnail.toDataURL() : null });
    const byId = new Map(sources.map((s) => [s.id, s]));
    const choice = await new Promise((resolve) => {
      const id = `p${++promptSeq}`;
      const timer = setTimeout(() => settle(id, "cancel"), PROMPT_MS);
      timer.unref?.();
      prompts.set(id, { id, kind: "screen", tabId, origin, audio: Boolean(audio), choices: offered.map(show), board: board.map(show), sources: new Set(sources.map((s) => s.id)), resolve, timer });
      push();
    });
    if (choice === "tab") return { kind: "tab" };
    if (typeof choice === "string" && choice.startsWith("source:")) return { kind: "source", source: byId.get(choice.slice(7)) };
    return null;
  }

  // ── Tabs ───────────────────────────────────────────────────────────

  function newTabRecord({ url = "", pinned = false, popupOf = null } = {}) {
    const tab = { id: nextId++, view: null, contents: null, url, title: "", loading: false, canBack: false, canForward: false, pinned, discarded: Boolean(url) && !popupOf, popupOf, popups: 0, lastGesture: 0, page: null, find: null, audible: false, playing: false, fullscreen: false, focused: false, typed: null, timer: null, hiddenAt: null, lastShown: now(), pip: false };
    tabs.set(tab.id, tab);
    order.push(tab.id);
    return tab;
  }

  /** Make room for one more live tab by discarding the one used longest ago; false when every live tab is in use. */
  function makeRoom() {
    const cap = settings().maxTabs;
    while (live().length >= cap) {
      const candidates = live().filter((t) => t.id !== activeId && !t.audible && !t.playing && !t.pip).sort((a, b) => a.lastShown - b.lastShown);
      if (!candidates.length) return false;
      discard(candidates[0], "over the tab limit");
    }
    return true;
  }

  /** The view for a tab, made on first need. Throws when there is no room. */
  function ensureLive(tab, adopt = null) {
    if (tab.contents) return tab.contents;
    if (!makeRoom()) throw new Error(`${settings().maxTabs} tabs are open and in use. Close one first.`);
    const s = session();
    // A popup arrives as a window the engine already made for its opener (so window.opener works); every other tab is made here with the forced preferences.
    const view = adopt ? new WebContentsView({ webContents: adopt }) : new WebContentsView({ webPreferences: tabPreferences(s, { packaged }) });
    const contents = view.webContents;
    tab.view = view;
    tab.contents = contents;
    tab.discarded = false;
    byContents.set(contents.id, tab);
    // A tab is never on the app's own session: stop here if it somehow were.
    const violation = sessionViolation({ isTab: true, onBrowserSession: contents.session === s, onDefaultSession: contents.session === electronSession.defaultSession });
    if (violation) {
      log(`browser: ${violation}`);
      destroyView(tab);
      throw new Error(violation);
    }
    // Chrome's default would show the machine's addresses to a page; only the route to the internet is used.
    contents.setWebRTCIPHandlingPolicy("default_public_interface_only");
    wire(tab);
    return contents;
  }

  function destroyView(tab) {
    const { view, contents } = tab;
    if (!contents) return;
    const win = getWindow();
    try {
      if (win && !win.isDestroyed() && view) win.contentView.removeChildView(view);
    } catch {
      // not attached
    }
    byContents.delete(contents.id);
    tab.view = null;
    tab.contents = null;
    tab.loading = false;
    tab.audible = false;
    tab.playing = false;
    tab.fullscreen = false;
    tab.pip = false;
    tab.find = null;
    if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
  }

  function discard(tab, why = "idle") {
    if (!tab.contents) return;
    clearTimeout(tab.timer);
    tab.timer = null;
    tab.hiddenAt = null;
    dropPromptsOf(tab.id);
    destroyView(tab);
    tab.discarded = true;
    tab.canBack = false;
    tab.canForward = false;
    tab.page = null;
    log(`browser: discarded "${tab.title || shownOrigin(tab.url)}" (${why})`);
    sweepSoon();
    push();
  }

  function closeTab(id) {
    const tab = tabs.get(id);
    if (!tab) return;
    clearTimeout(tab.timer);
    dropPromptsOf(id);
    destroyView(tab);
    tabs.delete(id);
    order = order.filter((x) => x !== id);
    if (activeId === id) {
      const next = tab.popupOf && tabs.has(tab.popupOf) ? tab.popupOf : (order[Math.min(order.indexOf(id), order.length - 1)] ?? order.at(-1) ?? null);
      activeId = null;
      if (next) activate(next);
    }
    const opener = tabs.get(tab.popupOf);
    if (opener) opener.popups = Math.max(0, opener.popups - 1);
    layout();
    sweepSoon();
    push();
  }

  /** When no tab is live, the session's service workers and idle connections go too: nothing of the browser runs on its own. */
  function sweepSoon() {
    if (sweeping || !ses) return;
    sweeping = setTimeout(async () => {
      sweeping = null;
      if (live().length || !ses) return;
      try {
        await ses.clearStorageData({ storages: ["serviceworkers", "cachestorage"] });
        await ses.closeAllConnections();
      } catch (err) {
        log(`browser sweep: ${err.message}`);
      }
    }, 2_000);
    sweeping.unref?.();
  }

  function activate(id) {
    const tab = tabs.get(id);
    if (!tab) return;
    const before = activeTab();
    if (before && before.id !== id) {
      before.lastShown = now();
      if (before.fullscreen) before.contents?.executeJavaScript("document.exitFullscreen?.()").catch(() => {});
    }
    activeId = id;
    tab.lastShown = now();
    if (tab.discarded && tab.url && !tab.contents) {
      try {
        load(tab, tab.url, { typed: false });
      } catch (err) {
        showPage(tab, "error", { title: "This tab could not be opened", message: err.message });
      }
    }
    layout();
    push();
  }

  // ── Showing tabs ───────────────────────────────────────────────────

  /** Whether a tab is on screen right now. */
  const shown = (tab) => tab.id === activeId && paneVisible && windowShown && !tab.page && Boolean(bounds);

  /** Put the active tab's view where the page says, take every other off the window, and start or stop sleep timers. */
  function layout() {
    const win = getWindow();
    for (const tab of tabs.values()) {
      if (!tab.view) continue;
      const on = shown(tab) && win && !win.isDestroyed();
      try {
        if (on) {
          win.contentView.addChildView(tab.view);
          tab.view.setBounds(bounds);
        } else if (win && !win.isDestroyed()) {
          win.contentView.removeChildView(tab.view);
        }
      } catch (err) {
        log(`browser layout: ${err.message}`);
      }
    }
    for (const tab of live()) {
      const visible = tab.id === activeId && paneVisible && windowShown;
      if (visible) {
        clearTimeout(tab.timer);
        tab.timer = null;
        tab.hiddenAt = null;
      } else if (!tab.timer) {
        tab.hiddenAt = now();
        sleepTimer(tab);
      }
    }
  }

  function sleepTimer(tab) {
    const minutes = settings().discardMinutes;
    if (!minutes) return;
    tab.timer = setTimeout(async () => {
      tab.timer = null;
      if (!tab.contents || (tab.id === activeId && paneVisible && windowShown)) return;
      // A tab playing sound, or floating as a picture-in-picture, keeps its page.
      let pip = false;
      try {
        pip = await tab.contents.executeJavaScript("Boolean(document.pictureInPictureElement)");
      } catch {
        // an unresponsive page is not floating
      }
      tab.pip = pip;
      if (tab.audible || tab.playing || pip) return sleepTimer(tab);
      discard(tab, `hidden for ${minutes} minutes`);
    }, Math.max(1, minutes) * 60_000);
    tab.timer.unref?.();
  }

  function setBounds(next) {
    const b = next && typeof next === "object" ? next : {};
    const n = (v) => Math.max(0, Math.round(Number(v) || 0));
    const rect = { x: n(b.x), y: n(b.y), width: n(b.width), height: n(b.height) };
    const before = JSON.stringify([bounds, paneVisible]);
    bounds = rect.width > 0 && rect.height > 0 ? rect : null;
    paneVisible = b.visible === true && Boolean(bounds);
    // The page reports on every draw; a report that changes nothing is not answered.
    if (JSON.stringify([bounds, paneVisible]) === before) return;
    // A pinned tab restored unloaded loads when it is first on screen.
    const a = activeTab();
    if (paneVisible && windowShown && a?.discarded && !a.contents && a.url && !a.page) return activate(a.id);
    layout();
    push();
  }

  function setWindowShown(on) {
    if (windowShown === on) return;
    windowShown = on;
    layout();
  }

  // ── Loading ────────────────────────────────────────────────────────

  function showPage(tab, kind, data = {}) {
    tab.page = { kind, ...data };
    tab.loading = false;
    layout();
    push();
  }

  /** The check every load passes, whoever asked: the address, then the build's age. Returns true when it may go ahead. */
  function admit(tab, url, { isMainFrame = true } = {}) {
    const verdict = tabNavigation(url, { isMainFrame, httpAllowed });
    if (!verdict.ok) {
      if (!isMainFrame) return false;
      if (verdict.kind === "external") offerExternal(tab, url);
      else if (verdict.kind === "http") showPage(tab, "http", { url: String(url), origin: shownOrigin(url) });
      else showPage(tab, "blocked", { url: String(url).slice(0, 200), message: `${verdict.why.charAt(0).toUpperCase()}${verdict.why.slice(1)}.` });
      return false;
    }
    if (isMainFrame && url !== "about:blank" && gate().state === "block") {
      showPage(tab, "age", {});
      return false;
    }
    return true;
  }

  /** Load an address in a tab. `typed`: the person asked for exactly this, so a private-network address is judged as theirs. */
  function load(tab, url, { typed = false } = {}) {
    if (!admit(tab, url)) return false;
    const contents = ensureLive(tab);
    tab.page = null;
    tab.url = url;
    tab.typed = typed ? url : null;
    tab.loading = true;
    contents.loadURL(url).catch(() => {
      // aborted by a newer load, or refused: did-fail-load tells the page
    });
    layout();
    push();
    return true;
  }

  /** A page asked to open mailto:, slack:, vscode:... in an app on this computer: ask, with the whole address, every time. */
  function offerExternal(tab, url) {
    const launch = externalLaunch(url);
    if (!launch) return;
    if ([...prompts.values()].some((p) => p.kind === "external" && p.tabId === tab.id)) return;
    ask({ kind: "external", tabId: tab.id, scheme: launch.scheme, url: launch.shown, origin: shownOrigin(tab.url || tab.contents?.getURL?.() || "") }).then((choice) => {
      // The address launched is the one main checked and showed, never one the page's later messages name.
      if (choice === "open") shell.openExternal(launch.url).catch((err) => log(`browser: could not open ${launch.scheme}: ${err.message}`));
    });
  }

  function wire(tab) {
    const contents = tab.contents;
    const on = (name, fn) => contents.on(name, fn);

    // Every way a page can move: only the allow-list's addresses. The app-wide default (index.mjs) stands aside for this tab.
    const check = (event) => {
      if (!admit(tab, event.url, { isMainFrame: event.isMainFrame ?? true })) event.preventDefault();
    };
    on("will-navigate", check);
    on("will-redirect", check);
    on("will-frame-navigate", check);

    contents.setWindowOpenHandler((details) => {
      const verdict = tabNavigation(details.url, { isMainFrame: true, httpAllowed });
      if (!verdict.ok) {
        // A popup to an app link is asked about like any other; the rest is dropped.
        if (verdict.kind === "external" && now() - tab.lastGesture <= GESTURE_MS) offerExternal(tab, details.url);
        else if (verdict.kind === "http") showPage(tab, "http", { url: details.url, origin: shownOrigin(details.url) });
        else log(`browser: refused a window for ${String(details.url).slice(0, 80)}`);
        return { action: "deny" };
      }
      const allowed = popupAllowed({ open: tab.popups, lastGesture: tab.lastGesture, now: now() });
      if (!allowed.ok) {
        log(`browser: ${allowed.why}`);
        return { action: "deny" };
      }
      if (gate().state === "block" || !makeRoom()) return { action: "deny" };
      return {
        action: "allow",
        outlivesOpener: false,
        // Forced again here, so a popup never depends on what it inherits from its opener or its feature string.
        overrideBrowserWindowOptions: { webPreferences: tabPreferences(session(), { packaged }) },
        // The new window is a tab of ours, with our preferences; the page's own feature string is never used.
        createWindow: (options) => {
          const child = newTabRecord({ popupOf: tab.id });
          child.url = details.url;
          tab.popups += 1;
          const childContents = ensureLive(child, options.webContents);
          activate(child.id);
          return childContents;
        },
      };
    });

    on("did-start-loading", () => {
      tab.loading = true;
      push();
    });
    on("did-stop-loading", () => {
      tab.loading = false;
      sync(tab);
      push();
    });
    on("did-navigate", (_e, url) => {
      tab.url = url;
      tab.typed = null;
      tab.page = null;
      sync(tab);
      note(url, tab.title);
      layout();
      push();
    });
    on("did-navigate-in-page", (_e, url, isMainFrame) => {
      if (isMainFrame) {
        tab.url = url;
        sync(tab);
        push();
      }
    });
    on("page-title-updated", (_e, title) => {
      tab.title = String(title).slice(0, 200);
      const last = history.at(0);
      if (last && last.url === tab.url) last.title = tab.title;
      push();
    });
    on("did-fail-load", (_e, code, description, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      showPage(tab, "error", { ...loadFailure(code, description), url: String(url).slice(0, 300) });
    });
    on("render-process-gone", (_e, details) => {
      showPage(tab, "error", { title: "This tab stopped working", message: details?.reason === "killed" ? "Its process was ended." : "Its page crashed. Reload to try again.", url: tab.url });
    });
    // A site's certificate problem is final.
    on("certificate-error", (event, _url, _error, _cert, callback) => {
      event.preventDefault();
      callback(false);
    });
    on("select-bluetooth-device", (event, _list, callback) => {
      event.preventDefault();
      callback("");
    });
    on("audio-state-changed", (event) => {
      tab.audible = Boolean(event.audible);
      push();
    });
    on("media-started-playing", () => (tab.playing = true));
    on("media-paused", () => (tab.playing = false));
    on("enter-html-full-screen", () => {
      tab.fullscreen = true;
      push();
    });
    on("leave-html-full-screen", () => {
      tab.fullscreen = false;
      push();
    });
    on("found-in-page", (_e, result) => {
      tab.find = { matches: result.matches, ordinal: result.activeMatchOrdinal };
      push();
    });
    on("focus", () => {
      tab.focused = true;
      push();
    });
    on("blur", () => {
      tab.focused = false;
      push();
    });
    // DevTools on a tab would read that site's whole session: off in a packaged app.
    on("devtools-opened", () => {
      if (packaged) contents.closeDevTools();
    });
    on("destroyed", () => {
      // A popup closed itself (window.close()), or the page's process ended the view.
      if (tab.contents === contents) {
        tab.contents = null;
        tab.view = null;
        byContents.delete(contents.id);
        if (tab.popupOf) closeTab(tab.id);
        else {
          tab.discarded = true;
          push();
        }
      }
    });
    on("input-event", (_e, input) => {
      if (input.type === "mouseDown" || input.type === "keyDown" || input.type === "rawKeyDown" || input.type === "touchStart") tab.lastGesture = now();
    });
    on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && shortcut(tab, input)) event.preventDefault();
    });
    on("context-menu", (_e, params) => contextMenu(tab, params));
  }

  /** The keys that always act on the browser, handled here so a page can neither swallow nor fake them. */
  function shortcut(tab, input) {
    const key = String(input.key).toLowerCase();
    if (input.alt && !input.control && (key === "arrowleft" || key === "arrowright")) {
      if (key === "arrowleft") back(tab.id);
      else forward(tab.id);
      return true;
    }
    if (key === "f5" || (input.control && !input.alt && key === "r")) {
      reload(tab.id);
      return true;
    }
    if (!input.control || input.alt) return false;
    if (key === "t") ui("new-tab");
    else if (key === "l") ui("address");
    else if (key === "w") closeTab(tab.id);
    else if (key === "f") ui("find");
    else if (key === "b") ui("toggle");
    else if (key === "tab" || key === "pagedown" || key === "pageup") cycle(key === "pageup" || input.shift ? -1 : 1);
    else return false;
    return true;
  }

  /** A word to the app's page: focus the address bar, open the find bar, toggle the split. */
  function ui(type) {
    if (type === "new-tab") {
      const tab = newTabRecord({});
      activate(tab.id);
    }
    const win = getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.focus();
      win.webContents.send("browser", { ui: type, view: view() });
    }
  }

  function cycle(step) {
    if (!order.length) return;
    const i = order.indexOf(activeId);
    activate(order[(i + step + order.length) % order.length]);
  }

  function contextMenu(tab, params) {
    const items = [];
    if (params.linkURL) {
      items.push(
        { label: "Open link in a new tab", click: () => open(params.linkURL, { background: false }) },
        { label: "Copy link address", click: () => clipboard.writeText(String(params.linkURL).slice(0, 2_000)) },
        { type: "separator" },
      );
    }
    if (params.isEditable) {
      items.push({ role: "cut", enabled: params.editFlags?.canCut }, { role: "copy", enabled: params.editFlags?.canCopy }, { role: "paste", enabled: params.editFlags?.canPaste }, { role: "selectAll" });
    } else if (params.selectionText) {
      items.push({ role: "copy" }, { type: "separator" }, { label: "Search for the selection", click: () => open(interpretAddress(params.selectionText.slice(0, 200), engine()).url ?? "", {}) });
    } else {
      items.push({ label: "Back", enabled: tab.canBack, click: () => back(tab.id) }, { label: "Forward", enabled: tab.canForward, click: () => forward(tab.id) }, { label: "Reload", click: () => reload(tab.id) });
    }
    Menu.buildFromTemplate(items).popup({ window: getWindow() ?? undefined });
  }

  const engine = () => ({ engine: settings().searchEngine, custom: settings().searchCustom });

  function sync(tab) {
    const contents = tab.contents;
    if (!contents || contents.isDestroyed()) return;
    tab.canBack = contents.navigationHistory.canGoBack();
    tab.canForward = contents.navigationHistory.canGoForward();
    const title = contents.getTitle();
    if (title) tab.title = title.slice(0, 200);
  }

  function note(url, title) {
    if (!/^https?:/.test(url) || history[0]?.url === url) return;
    history.unshift({ url, title: String(title ?? "").slice(0, 200), at: new Date(now()).toISOString() });
    if (history.length > HISTORY_MAX) history.length = HISTORY_MAX;
  }

  // ── What the page asks for ─────────────────────────────────────────

  /** Open an address in a tab: the current blank one, or a new one. */
  function open(url, { background = false } = {}) {
    let tab = activeTab();
    if (!tab || tab.url || tab.contents) tab = newTabRecord({});
    if (!background || !activeId) activate(tab.id);
    if (url) {
      try {
        load(tab, url, { typed: false });
      } catch (err) {
        showPage(tab, "error", { title: "This tab could not be opened", message: err.message });
      }
    }
    return tab.id;
  }

  function navigate(id, text) {
    const tab = tabs.get(id);
    if (!tab) return { error: "that tab is gone" };
    const parsed = interpretAddress(text, engine());
    if (parsed.error) return { error: parsed.error };
    activate(id);
    try {
      load(tab, parsed.url, { typed: true });
    } catch (err) {
      return { error: err.message };
    }
    return {};
  }

  const withContents = (id, fn) => {
    const tab = tabs.get(id);
    if (tab?.contents && !tab.contents.isDestroyed()) fn(tab.contents, tab);
  };
  function back(id) {
    const tab = tabs.get(id);
    if (tab?.page) tab.page = null;
    withContents(id, (c) => c.navigationHistory.canGoBack() && c.navigationHistory.goBack());
    layout();
  }
  function forward(id) {
    withContents(id, (c) => c.navigationHistory.canGoForward() && c.navigationHistory.goForward());
  }
  function reload(id) {
    const tab = tabs.get(id);
    if (!tab) return;
    if (tab.discarded || !tab.contents) return activate(id);
    if (tab.page?.kind === "error" || tab.page?.kind === "age") {
      tab.page = null;
      return load(tab, tab.url, { typed: false });
    }
    withContents(id, (c) => c.reload());
  }

  async function pip(id) {
    const tab = tabs.get(id);
    if (!tab?.contents) return { error: "open a page with a video first" };
    // A fixed script, run with a click's weight: it floats the biggest video on the page, or brings it back.
    const script = `(async () => {
      const v = [...document.querySelectorAll("video")].filter((x) => x.readyState > 0 && !x.disablePictureInPicture).sort((a, b) => b.videoWidth * b.videoHeight - a.videoWidth * a.videoHeight)[0];
      if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return "closed"; }
      if (!v) return "none";
      await v.requestPictureInPicture();
      return "open";
    })()`;
    try {
      const result = await tab.contents.executeJavaScript(script, true);
      tab.pip = result === "open";
      if (result === "none") return { error: "This page has no video that can float." };
    } catch {
      return { error: "This video cannot float." };
    }
    push();
    return {};
  }

  // ── Downloads ──────────────────────────────────────────────────────

  function onDownload(event, item, contents) {
    const tab = contents ? byContents.get(contents.id) : null;
    const cancel = (why) => {
      log(`browser: download refused (${why})`);
      item.cancel();
    };
    if (!tab) return cancel("not from a browser tab");
    const folder = app.getPath("downloads");
    if (!downloadFolderOk(folder, { dataDir, repos: repos(), sochenDir })) {
      noteDownload({ id: `d${++promptSeq}`, name: safeFileName(item.getFilename()), state: "failed", error: "The Downloads folder is inside a repo or the app's own data, so nothing is saved there.", at: now() });
      return cancel("the downloads folder is not a safe place");
    }
    try {
      mkdirSync(folder, { recursive: true });
    } catch {
      // saving will say so
    }
    const name = safeFileName(item.getFilename());
    const claimed = new Set([...downloadItems.values()].map((d) => d.name));
    const file = uniqueName(name, (n) => existsSync(join(folder, n)) || existsSync(join(folder, `${n}.crdownload`)) || claimed.has(n));
    const target = join(folder, file);
    // The file is first written to a private staging folder, so nothing is in Downloads before the person says yes.
    // The path comes from here, never from the page.
    const staged = join(stagingFolder(), `${promptSeq + 1}-${file}`);
    item.setSavePath(staged);
    item.pause();
    const record = { id: `d${++promptSeq}`, name: file, size: item.getTotalBytes() || null, origin: shownOrigin(item.getURL()), risky: riskyFile(file), state: "asking", received: 0, at: now(), tabId: tab.id };
    const entry = { item, path: target, name: file, staged, approved: false, finished: false };
    downloadItems.set(record.id, entry);
    noteDownload(record);
    // Moves the finished file into Downloads once it is both done and approved (the order they happen in does not matter).
    const place = async () => {
      if (!entry.approved || !entry.finished) return;
      try {
        // Re-pick the name now, in case another file took it while the person decided.
        const final = join(folder, uniqueName(name, (n) => existsSync(join(folder, n))));
        entry.path = final;
        await rename(staged, final).catch(async () => {
          await copyFile(staged, final);
          await rm(staged, { force: true });
        });
        if (process.platform === "win32") {
          // Mark it as from the internet, so Windows warns before running it.
          await writeFile(`${final}:Zone.Identifier`, `[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=${String(item.getURL()).slice(0, 500)}\r\n`).catch(() => {});
        }
        record.state = "done";
      } catch {
        record.state = "failed";
      }
      push();
    };
    ask({ kind: "download", tabId: tab.id, downloadId: record.id, name: file, size: record.size, origin: record.origin, top: shownOrigin(tab.url), risky: record.risky }).then((choice) => {
      if (choice !== "save") {
        item.cancel();
        rm(staged, { force: true }).catch(() => {});
        record.state = "cancelled";
        push();
        return;
      }
      entry.approved = true;
      record.state = "saving";
      item.resume();
      push();
      place();
    });
    item.on("updated", (_e, state) => {
      record.received = item.getReceivedBytes();
      if (state === "interrupted") record.state = "failed";
      push();
    });
    item.once("done", (_e, state) => {
      record.received = item.getReceivedBytes();
      if (state === "completed") {
        entry.finished = true;
        place();
      } else {
        record.state = state === "cancelled" ? "cancelled" : "failed";
        rm(staged, { force: true }).catch(() => {});
        push();
      }
    });
  }

  let staging = null;
  /** A folder of our own in the system's temp area for files waiting on a yes; removed on quit. */
  function stagingFolder() {
    if (!staging || !existsSync(staging)) staging = mkdtempSync(join(tmpdir(), "sochen-browser-"));
    return staging;
  }

  function noteDownload(record) {
    downloads.unshift(record);
    if (downloads.length > DOWNLOADS_MAX) downloads.length = DOWNLOADS_MAX;
    push();
  }

  /** "Show in folder", for a download this run made, by the path main kept; never a page's own. */
  function showDownload(id) {
    const d = downloadItems.get(String(id));
    if (!d) return { error: "that download is gone" };
    shell.showItemInFolder(d.path);
    return {};
  }

  // ── Settings, history, the person's data ───────────────────────────

  async function saveBrowserSettings(patch) {
    const next = cleanBrowserSettings(patch, settings());
    await saveSettings(next);
    // A shorter sleep takes effect on the tabs already hidden.
    for (const tab of live()) {
      clearTimeout(tab.timer);
      tab.timer = null;
    }
    layout();
    push();
    return {};
  }

  /** Clear everything the browser keeps: history, cookies and storage, cache, workers, remembered answers. Tabs stay open. */
  async function clearData() {
    history.length = 0;
    memory.clear();
    httpAllowed.clear();
    allowedSites.clear();
    downloads.length = 0;
    if (ses) {
      await ses.clearStorageData();
      await ses.clearCache();
      await ses.clearAuthCache();
      await ses.clearHostResolverCache();
      await ses.closeAllConnections();
    }
    push();
    return {};
  }

  /**
   * Sign out of every site: the browser session's cookies, site storage, cache and
   * cached passwords, nothing else (history and the answers given stay). Only the
   * browser's own session is touched, never the app's. Pages that are open reload,
   * so they show the signed-out state instead of an old one.
   */
  async function signOutAll() {
    if (ses) {
      await ses.clearStorageData();
      await ses.clearCache();
      await ses.clearAuthCache();
      await ses.closeAllConnections();
    }
    for (const tab of tabs.values()) if (tab.contents && !tab.contents.isDestroyed() && !tab.page) tab.contents.reload();
    push();
    return {};
  }

  /** Open the page a tab shows in the person's own browser: https only, the address main holds, never one a page or the app's page names. */
  function openInSystemBrowser(id) {
    const tab = tabs.get(id);
    const url = systemBrowserUrl(tab?.contents && !tab.contents.isDestroyed() ? tab.contents.getURL() : tab?.url);
    if (!url) return { error: "only a page on a secure connection (https) can be opened in your browser" };
    shell.openExternal(url).catch((err) => log(`browser: could not open the system browser: ${err.message}`));
    return {};
  }

  function revoke(key) {
    memory.delete(String(key));
    push();
    return {};
  }

  // ── The page's calls ───────────────────────────────────────────────

  /** One entry for everything the app's page may ask of a tab; each value is checked here. */
  async function act(spec) {
    const s = spec && typeof spec === "object" ? spec : {};
    const id = Number.isInteger(s.id) ? s.id : activeId;
    switch (s.action) {
      case "new": {
        const tab = newTabRecord({});
        activate(tab.id);
        if (typeof s.text === "string" && s.text.trim()) return navigate(tab.id, s.text);
        return { id: tab.id };
      }
      case "go":
        return navigate(id, s.text);
      case "activate":
        activate(id);
        return {};
      case "close":
        closeTab(id);
        return {};
      case "back":
        back(id);
        return {};
      case "forward":
        forward(id);
        return {};
      case "reload":
        reload(id);
        return {};
      case "stop":
        withContents(id, (c) => c.stop());
        return {};
      case "pin": {
        const tab = tabs.get(id);
        if (!tab) return { error: "that tab is gone" };
        tab.pinned = s.on === true;
        const pinned = [...tabs.values()].filter((t) => t.pinned && /^https:/.test(t.url)).map((t) => t.url);
        await saveSettings(cleanBrowserSettings({ pinned: cleanPinned(pinned) }, settings()));
        push();
        return {};
      }
      case "find":
        withContents(id, (c, tab) => {
          const text = String(s.text ?? "").slice(0, 200);
          if (!text) return c.stopFindInContent("clearSelection");
          tab.find = tab.find ?? { matches: 0, ordinal: 0 };
          c.findInContent(text, { forward: s.forward !== false, findNext: s.next === true, matchCase: false });
        });
        return {};
      case "stopFind":
        withContents(id, (c, tab) => {
          c.stopFindInContent("clearSelection");
          tab.find = null;
        });
        push();
        return {};
      case "pip":
        return pip(id);
      case "httpAllow": {
        const tab = tabs.get(id);
        const url = tab?.page?.kind === "http" ? tab.page.url : null;
        if (!url) return { error: "nothing to open" };
        httpAllowed.add(new URL(url).origin);
        tab.page = null;
        load(tab, url, { typed: false });
        return {};
      }
      case "privateAllow": {
        const n = notices.find((x) => x.id === s.notice);
        if (!n) return { error: "that is gone" };
        if (n.site) allowedSites.add(n.site);
        notices.splice(notices.indexOf(n), 1);
        // The page asked while loading; a reload gives it the chance it was refused.
        withContents(n.tabId, (c) => c.reload());
        push();
        return {};
      }
      case "dismissNotice": {
        const i = notices.findIndex((x) => x.id === s.notice);
        if (i >= 0) notices.splice(i, 1);
        push();
        return {};
      }
      case "ageOverride":
        ageOverride = true;
        for (const tab of tabs.values()) if (tab.page?.kind === "age") tab.page = null;
        layout();
        push();
        return {};
      case "openReleases":
        openReleases();
        return {};
      case "dismissPage": {
        const tab = tabs.get(id);
        if (tab) tab.page = null;
        layout();
        push();
        return {};
      }
      case "showDownload":
        return showDownload(s.download);
      case "clearData":
        return clearData();
      case "signOutAll":
        return signOutAll();
      case "openInBrowser":
        return openInSystemBrowser(id);
      case "clearHistory":
        history.length = 0;
        push();
        return {};
      case "revoke":
        return revoke(s.key);
      case "closeAll":
        for (const tabId of [...order]) closeTab(tabId);
        return {};
      default:
        return { error: "unknown browser action" };
    }
  }

  // ── What the page draws ────────────────────────────────────────────

  function view() {
    const g = gate();
    return {
      active: activeId,
      tabs: order.map((id) => {
        const t = tabs.get(id);
        return {
          id: t.id,
          title: t.title,
          url: t.url,
          origin: shownOrigin(t.url),
          secure: t.url.startsWith("https:"),
          loading: t.loading,
          pinned: t.pinned,
          discarded: t.discarded,
          canBack: t.canBack,
          canForward: t.canForward,
          audible: t.audible,
          popup: t.popupOf !== null,
          pip: t.pip,
          fullscreen: t.fullscreen,
          focused: t.focused,
          find: t.find,
          page: t.page,
        };
      }),
      prompts: [...prompts.values()].map(({ resolve: _r, timer: _t, sources: _s, ...p }) => ({ ...p, labels: p.kinds?.map(permissionLabel) })),
      notices,
      downloads: downloads.map(({ tabId: _t, ...d }) => d),
      age: { ...g, warnAfterDays: 30 },
      settings: settings(),
      engines: Object.entries(SEARCH_ENGINES).map(([id, e]) => ({ id, label: e.label })),
      remembered: [...memory].map(([key, value]) => {
        const [kind, origin, top] = key.split("|");
        return { key, kind: permissionLabel(kind), origin: shownOrigin(origin), top: shownOrigin(top), value };
      }),
      allowed: { http: [...httpAllowed], sites: [...allowedSites] },
    };
  }

  /** Pinned tabs, restored unloaded: they cost nothing and load when first shown. */
  function restorePinned() {
    for (const url of settings().pinned) if (![...tabs.values()].some((t) => t.url === url)) newTabRecord({ url, pinned: true });
    if (!activeId && order.length) activeId = order[0];
  }

  /**
   * A WebContents made by anything else must not be on the browser's session.
   * Called for every new WebContents, after the tab that made it had a chance
   * to register: a window on the browser's session is closed and logged.
   */
  function audit(contents) {
    setImmediate(() => {
      if (contents.isDestroyed() || !ses) return;
      const owned = byContents.has(contents.id);
      const violation = sessionViolation({ isTab: owned, onBrowserSession: contents.session === ses, onDefaultSession: contents.session === electronSession.defaultSession });
      if (violation) {
        log(`browser: ${violation}; closing it`);
        contents.close();
      }
    });
  }

  restorePinned();

  return {
    /** Whether this WebContents is one of the browser's tabs (the app-wide default steps aside for these ids only). */
    owns: (id) => byContents.has(id),
    audit,
    view,
    act,
    answer,
    setBounds,
    setWindowShown,
    /** Open the browser for the first time with a tab to type in. */
    ensureTab() {
      if (!order.length) activate(newTabRecord({}).id);
      else if (!activeId) activate(order[0]);
      return view();
    },
    open,
    saveSettings: saveBrowserSettings,
    history: () => history.map((h) => ({ ...h })),
    /** The ids of live tab contents; for checks. */
    liveIds: () => [...byContents.keys()],
    session: () => ses,
    isActive: () => paneVisible && windowShown,
    close() {
      for (const id of [...order]) closeTab(id);
      for (const p of [...prompts.values()]) settle(p.id, "cancel");
      if (staging) rmSync(staging, { recursive: true, force: true });
    },
  };
}

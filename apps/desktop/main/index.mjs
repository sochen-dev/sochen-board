/**
 * Sochen Board: the Electron main process.
 *
 * Sochen Board lives in the tray. One click on the icon opens a compact
 * panel anchored to it: what needs you, what your agents are doing, and
 * a line to start the next task. Everything else (diffs, history, the
 * terminal) opens in the full window, on demand.
 *
 * This process owns every agent session (@sochen/engine's fleet), the
 * local store and journal (@sochen/store), workflow runs
 * (@sochen/orchestrator, whose agent steps are sessions in the same
 * fleet), the permission relay Claude Code asks through (relay.mjs), the
 * OS notifications (notify.mjs) and the tray icon (tray-icon.mjs). The pages talk to it over IPC only; the
 * relay is the single loopback HTTP listener, guarded by a per-run token.
 * Nothing here opens an outbound connection.
 */
import { app, BrowserWindow, Menu, Tray, dialog, globalShortcut, ipcMain, nativeImage, nativeTheme, powerMonitor, powerSaveBlocker, screen, session as electronSession, shell } from "electron";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rank } from "@sochen/engine/attention.mjs";
import { ExternalSessions } from "@sochen/engine/external.mjs";
import { installedEditors, openInEditor } from "@sochen/engine/editors.mjs";
import { Fleet, fleetAgentCatalog } from "@sochen/engine/fleet.mjs";
import { sweepWorktrees } from "@sochen/engine/worktree.mjs";
import { Journal, digest, today } from "@sochen/engine/journal.mjs";
import { FleetRunner, Orchestrator, formatError } from "@sochen/orchestrator";
import { openStore } from "@sochen/store";
import * as claudeHooks from "./claude-hooks.mjs";
import { startHookServer } from "./hook-server.mjs";
import { createKeepAwake } from "./keep-awake.mjs";
import { createNotifier } from "./notify.mjs";
import { startRelay } from "./relay.mjs";
import { Settings } from "./settings.mjs";
import { trayPixels } from "./tray-icon.mjs";

const APP_ID = "dev.sochen.board";
// Windows routes notification button clicks to the app through this COM id.
const TOAST_CLSID = "{79A195A0-F559-41F6-87BF-FAADA8421260}";
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const PRELOAD = join(HERE, "..", "preload.cjs");
// 440 for the panel itself plus the 10 px margin its shadow lives in, each side.
const PANEL_WIDTH = 460;
const PILL_SIZE = { width: 380, height: 300 };
const TOKEN = randomBytes(24).toString("hex");
const DEV_URL = process.env.VITE_DEV_SERVER_URL || null;

let settings;
let store;
let fleet;
let external;
let journal;
let orchestrator = null; // null when the store could not open
let workflowRunner = null;
let keepAwake = null;
let onBattery = false;
let awayFrom = null; // when the panel was last put away
let away = null; // the digest shown after a while away, until dismissed
let hookServer = null;
let hookError = null;
let tray = null;
let panel = null;
let pill = null;
let full = null;
let quitting = false;
let agents = [];
let editors = []; // the editors installed here, for each task's Open menu
let taskbarDark = true;
const seen = new Set(); // "<id>:<turns>" the person has looked at

const log = (line) => console.log(`[sochen] ${line}`);

// ── State ────────────────────────────────────────────────────────────

function snapshot() {
  const sessions = rank([...fleet.list(), ...external.list()], seen);
  const runs = orchestrator && !orchestrator.stopped ? orchestrator.list({ limit: 20 }) : [];
  // A run waiting on an answer needs you as much as a task does.
  const needs = sessions.filter((s) => s.attention.tier <= 1).length + runs.filter((r) => r.waiting.length).length;
  const working = sessions.filter((s) => ["starting", "working", "checking", "blocked"].includes(s.status) && s.attention.tier > 1).length;
  return {
    sessions,
    agents,
    editors,
    // The hook token stays in this process.
    settings: { ...settings.get(), hookToken: undefined },
    hooks: { on: Boolean(settings.get().terminalSessions), error: hookError },
    today: digest(today(journal.events)),
    runs,
    away,
    counts: { needs, working },
    platform: process.platform,
  };
}

let pushTimer = null;
function pushState() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    const state = snapshot();
    for (const win of [panel, full, pill]) {
      if (win && !win.isDestroyed()) win.webContents.send("state", state);
    }
    updateTray(state);
  }, 40);
}

// ── Tray ─────────────────────────────────────────────────────────────

function trayState(state) {
  if (!settings.get().notify) return "paused";
  const urgent = state.sessions.filter((s) => s.attention.tier === 0);
  if (urgent.some((s) => s.verified?.verdict === "red" || s.held || s.status === "error")) return "red";
  if (state.counts.needs > 0) return "needs";
  if (state.counts.working > 0) return "working";
  return "quiet";
}

function trayImage(kind) {
  const buffer = trayPixels(kind, { size: 32, dark: taskbarDark });
  return nativeImage.createFromBitmap(buffer, { width: 32, height: 32, scaleFactor: 2 });
}

let lastTrayKind = null;
function updateTray(state = snapshot()) {
  if (!tray) return;
  const kind = trayState(state);
  if (kind !== lastTrayKind) {
    tray.setImage(trayImage(kind));
    lastTrayKind = kind;
  }
  const parts = [`${state.counts.needs} need you`, `${state.counts.working} working`];
  tray.setToolTip(`Sochen Board · ${parts.join(" · ")}`);
}

/** Windows' taskbar follows its own light/dark setting, separate from apps. */
function readTaskbarTheme() {
  if (process.platform !== "win32") {
    taskbarDark = nativeTheme.shouldUseDarkColors;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    execFile(
      "reg",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", "/v", "SystemUsesLightTheme"],
      { windowsHide: true },
      (err, stdout) => {
        if (!err) taskbarDark = !/0x1\b/.test(String(stdout));
        resolve();
      },
    );
  });
}

function trayMenu() {
  return Menu.buildFromTemplate([
    { label: "Open Sochen Board", click: () => showPanel() },
    { label: "Full view", accelerator: settings.get().shortcut, click: () => showFull() },
    { type: "separator" },
    {
      label: "Pause notifications",
      type: "checkbox",
      checked: !settings.get().notify,
      click: (item) => settings.set({ notify: !item.checked }).then(pushState),
    },
    {
      label: "Show the pill",
      type: "checkbox",
      checked: Boolean(settings.get().pill),
      click: (item) => settings.set({ pill: item.checked }).then(() => {
        syncPill();
        pushState();
      }),
    },
    { type: "separator" },
    { label: "Quit Sochen Board", click: () => app.quit() },
  ]);
}

function createTray() {
  tray = new Tray(trayImage("quiet"));
  tray.setToolTip("Sochen Board");
  tray.on("click", () => togglePanel());
  tray.on("right-click", () => tray.popUpContextMenu(trayMenu()));
  // Many Linux trays only ever show a menu, so the menu opens the panel too.
  if (process.platform === "linux") tray.setContextMenu(trayMenu());
}

// ── Windows ──────────────────────────────────────────────────────────

function loadView(win, view) {
  if (DEV_URL) return win.loadURL(`${DEV_URL}?view=${view}`);
  return win.loadFile(join(ROOT, "dist", "renderer", "index.html"), { query: { view } });
}

// Spellcheck is off: on Windows and Linux, Chromium would download its
// dictionaries from the internet, and this app makes no outbound connections.
const WEB_PREFERENCES = { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false };

const background = () => (nativeTheme.shouldUseDarkColors ? "#181B1E" : "#FFFFFF");

function createPanel() {
  panel = new BrowserWindow({
    width: PANEL_WIDTH,
    height: 560,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // The panel draws its own rounded body and shadow on a clear window.
    transparent: true,
    hasShadow: false,
    backgroundColor: "#00000000",
    title: "Sochen Board",
    webPreferences: WEB_PREFERENCES,
  });
  panel.on("blur", () => {
    if (!panel.webContents.isDevToolsOpened()) panel.hide();
  });
  panel.on("hide", () => {
    awayFrom = Date.now();
  });
  loadView(panel, "panel");
}

/** Open the panel just above the pill, inside the work area. */
function placeAbovePill() {
  const b = pill.getBounds();
  const area = screen.getDisplayMatching(b).workArea;
  const [w, h] = panel.getSize();
  const gap = 8;
  // The capsule sits in the window's bottom-right corner.
  const x = Math.min(Math.max(b.x + b.width - w, area.x + gap), area.x + area.width - w - gap);
  const y = Math.min(Math.max(b.y + b.height - 56 - h, area.y + gap), area.y + area.height - h - gap);
  panel.setPosition(x, y);
}

/** Anchor the panel to the tray icon, inside the work area, whatever edge the taskbar is on. */
function placePanel() {
  const bounds = tray?.getBounds();
  const point = bounds?.width
    ? { x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) }
    : screen.getCursorScreenPoint();
  const area = screen.getDisplayNearestPoint(point).workArea;
  const [w, h] = panel.getSize();
  const gap = 8;
  let x = point.x - Math.round(w / 2);
  let y = point.y - Math.round(h / 2);
  if (point.y >= area.y + area.height) y = area.y + area.height - h - gap;
  else if (point.y <= area.y) y = area.y + gap;
  if (point.x >= area.x + area.width) x = area.x + area.width - w - gap;
  else if (point.x <= area.x) x = area.x + gap;
  x = Math.min(Math.max(x, area.x + gap), area.x + area.width - w - gap);
  y = Math.min(Math.max(y, area.y + gap), area.y + area.height - h - gap);
  panel.setPosition(x, y);
}

/** Ten minutes or more away: summarise what happened meanwhile, if anything did. */
const AWAY_MS = 10 * 60_000;
function noteReturn() {
  if (!awayFrom || Date.now() - awayFrom < AWAY_MS) return;
  const d = digest(journal.since(new Date(awayFrom).toISOString()));
  const happened = d.green + d.red + d.errors + d.queueSent + d.held + d.merged;
  if (happened) away = { ...d, minutes: Math.round((Date.now() - awayFrom) / 60_000) };
}

function showPanel({ fromPill = false } = {}) {
  noteReturn();
  if (!panel || panel.isDestroyed()) createPanel();
  if (fromPill && pill && !pill.isDestroyed() && pill.isVisible()) placeAbovePill();
  else placePanel();
  panel.show();
  panel.focus();
  pushState();
}

// ── The pill ─────────────────────────────────────────────────────────

/** Bottom-right of the work area, above the taskbar, unless it was dragged elsewhere. */
function pillOrigin() {
  const saved = settings.get().pillPosition;
  if (saved && screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return saved.x >= a.x && saved.y >= a.y && saved.x < a.x + a.width && saved.y < a.y + a.height;
  })) return saved;
  const area = screen.getPrimaryDisplay().workArea;
  return { x: area.x + area.width - PILL_SIZE.width - 8, y: area.y + area.height - PILL_SIZE.height - 4 };
}

function createPill() {
  const at = pillOrigin();
  pill = new BrowserWindow({
    ...PILL_SIZE,
    ...at,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: "#00000000",
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: true,
    title: "Sochen Board pill",
    webPreferences: WEB_PREFERENCES,
  });
  pill.setAlwaysOnTop(true, "floating");
  // Clicks pass through the clear parts of the window to whatever is under them.
  pill.setIgnoreMouseEvents(true, { forward: true });
  let saveTimer = null;
  pill.on("moved", () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const [x, y] = pill.getPosition();
      settings.set({ pillPosition: { x, y } });
    }, 400);
  });
  pill.once("ready-to-show", () => pill.showInactive());
  loadView(pill, "pill");
}

function syncPill() {
  const want = Boolean(settings.get().pill);
  if (want && (!pill || pill.isDestroyed())) createPill();
  else if (!want && pill && !pill.isDestroyed()) {
    pill.destroy();
    pill = null;
  }
}

function togglePanel() {
  if (panel?.isVisible()) panel.hide();
  else showPanel();
}

function showFull(focusId = null) {
  if (!full || full.isDestroyed()) {
    full = new BrowserWindow({
      width: 1100,
      height: 760,
      minWidth: 720,
      minHeight: 480,
      show: false,
      title: "Sochen Board",
      backgroundColor: background(),
      autoHideMenuBar: true,
      webPreferences: WEB_PREFERENCES,
    });
    if (process.platform === "win32") full.setBackgroundMaterial?.("mica");
    // Closing the window returns to the tray; Quit is in the tray menu.
    full.on("close", (event) => {
      if (!quitting) {
        event.preventDefault();
        full.hide();
      }
    });
    loadView(full, "full");
    full.once("ready-to-show", () => full.show());
  } else {
    full.show();
    full.focus();
  }
  if (focusId) full.webContents.send("focus", focusId);
  panel?.hide();
  pushState();
}

function openSession(id) {
  if (panel?.isVisible() || !full?.isVisible()) showPanel();
  for (const win of [panel, full]) {
    if (win && !win.isDestroyed()) win.webContents.send("focus", id);
  }
}

// ── Sessions from the person's own terminal ──────────────────────────

function closeTask(id) {
  if (external.get(id)) external.get(id).close();
  else fleet.close(id);
}

const hookUrlNow = () => claudeHooks.hookUrl(settings.get().hookPort, settings.get().hookToken);

/** Listen for Claude Code's hooks while the person has them switched on. */
async function syncHookServer() {
  const want = settings.get().terminalSessions && settings.get().hookToken;
  if (!want && hookServer) {
    hookServer.close();
    hookServer = null;
  }
  if (want && !hookServer) {
    try {
      hookServer = await startHookServer({ port: settings.get().hookPort, token: settings.get().hookToken, external, log });
      hookError = null;
    } catch (err) {
      hookError = `port ${settings.get().hookPort} is busy (${err.code ?? err.message})`;
      log(`hook server: ${hookError}`);
    }
  }
  pushState();
}

// ── IPC ──────────────────────────────────────────────────────────────

function session(id) {
  const s = fleet.get(id) ?? external.get(id);
  if (!s) throw new Error("that task is gone");
  return s;
}

/** A task Sochen Board started itself: Run needs its folder and its ports. */
function ownTask(id) {
  const s = fleet.get(id);
  if (!s) throw new Error(external.get(id) ? "Run works for tasks Sochen Board started" : "that task is gone");
  return s;
}

/** Each handler answers { ok, ...result } or { error } so the page can say why. */
function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      const result = await fn(...args);
      pushState();
      return { ok: true, ...(result ?? {}) };
    } catch (err) {
      return { error: String(err?.message ?? err) };
    }
  });
}

function applySettings() {
  const s = settings.get();
  fleet.defaults.settingSources = s.useMySettings ? null : "project,local";
  fleet.defaults.codexModel = s.codexModel || null;
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: Boolean(s.openAtLogin) });
  globalShortcut.unregisterAll();
  if (s.shortcut) {
    try {
      globalShortcut.register(s.shortcut, () => togglePanel());
    } catch (err) {
      log(`shortcut ${s.shortcut} not available: ${err.message}`);
    }
  }
}

function registerIpc() {
  ipcMain.handle("state:get", () => snapshot());
  handle("task:start", async ({ agent, cwd, prompt, queue = [], worktree = true }) => {
    if (!cwd || !existsSync(cwd)) throw new Error("pick a folder that exists");
    if (!String(prompt ?? "").trim()) throw new Error("say what the agent should do");
    await settings.addRepo(cwd);
    const started = await fleet.launchTask({ agent, cwd, prompt: prompt.trim(), queue, worktree });
    journal.add({ type: "started", id: started.id, name: started.name, agent: started.agentLabel, project: started.worktree?.repo ?? cwd, prompt: prompt.trim() });
    return { session: started };
  });
  handle("task:answer", (id, optionId, text) => {
    session(id).answerPermission(optionId, text);
    journal.add({ type: "answered", from: "panel", id });
  });
  handle("digest:dismiss", () => {
    away = null;
  });
  handle("task:prompt", (id, text) => {
    const s = session(id);
    const prompt = String(text ?? "").trim();
    if (s.status === "idle" || s.status === "done") {
      s.prompt(prompt);
      journal.add({ type: "prompted", id, prompt });
    } else s.enqueue(text);
  });
  handle("task:enqueue", (id, text) => session(id).enqueue(text));
  handle("task:dequeue", (id, index) => session(id).dequeue(index));
  handle("task:sendNext", (id) => session(id).sendNext());
  handle("task:cancel", (id) => session(id).cancel());
  handle("task:close", (id) => {
    closeTask(id);
    journal.add({ type: "closed", id });
  });
  handle("task:seen", (id, turns) => {
    const key = `${id}:${turns}`;
    if (seen.has(key)) return;
    seen.add(key);
    journal.add({ type: "seen", id });
  });
  handle("task:openFolder", (id) => shell.openPath(session(id).cwd));
  handle("task:openIn", async (id, editor) => {
    const { cwd } = session(id);
    if (editor === "folder") return void (await shell.openPath(cwd));
    await openInEditor(editor, cwd);
  });
  handle("task:run", (id) => ownTask(id).startRun());
  handle("task:stopRun", (id) => ownTask(id).stopRun());
  // Only the task's own local server opens, and only over http to this machine.
  handle("task:openPreview", (id) => {
    const url = ownTask(id).devRun?.url;
    if (!url || !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(url)) throw new Error("this task's server is not running");
    return shell.openExternal(url);
  });
  handle("task:merge", async (id) => {
    const sha = await session(id).merge();
    fleet.close(id);
    return { sha };
  });
  handle("task:discard", async (id) => {
    await session(id).discard();
    fleet.close(id);
    journal.add({ type: "discarded", id });
  });
  handle("workflows:list", async (repo) => {
    if (!orchestrator) throw new Error("workflows need the local store, which could not open");
    if (!repo || !existsSync(repo)) throw new Error("pick a folder that exists");
    const { workflows, errors } = await orchestrator.loadRepo(repo);
    return {
      workflows: workflows.map(({ id, name, version, description, inputs }) => ({ id, name, version, description, inputs })),
      errors: errors.map(formatError),
    };
  });
  handle("run:start", ({ repo, workflow, inputs = {} } = {}) => {
    if (!orchestrator) throw new Error("workflows need the local store, which could not open");
    return { runId: orchestrator.startRun({ repo, workflow, inputs }) };
  });
  handle("run:answer", (runId, step, approve, text) => {
    orchestrator?.answer({ runId, step, approve: approve !== false, text: text ?? null });
  });
  handle("run:cancel", (runId) => orchestrator?.cancel(runId));
  handle("run:retry", (runId) => orchestrator?.retry(runId));
  handle("repo:pick", async () => {
    const pick = await dialog.showOpenDialog(panel?.isVisible() ? panel : full, { properties: ["openDirectory"] });
    if (pick.canceled || !pick.filePaths[0]) return { picked: null };
    await settings.addRepo(pick.filePaths[0]);
    return { picked: pick.filePaths[0] };
  });
  handle("settings:set", async (input = {}) => {
    // Hooks are switched only through hooks:enable / hooks:disable, after the person has seen the plan.
    const { hookToken, hookPort, terminalSessions, ...patch } = input;
    await settings.set(patch);
    applySettings();
  });
  handle("agents:refresh", () => {
    agents = fleetAgentCatalog();
    editors = installedEditors();
  });
  handle("hooks:plan", async () => {
    if (!settings.get().hookToken) await settings.set({ hookToken: randomBytes(18).toString("hex") });
    return { plan: claudeHooks.plan(hookUrlNow()) };
  });
  handle("hooks:enable", async () => {
    if (!settings.get().hookToken) await settings.set({ hookToken: randomBytes(18).toString("hex") });
    await claudeHooks.install(hookUrlNow());
    await settings.set({ terminalSessions: true });
    await syncHookServer();
  });
  handle("hooks:disable", async () => {
    await claudeHooks.uninstall();
    await settings.set({ terminalSessions: false });
    await syncHookServer();
  });
  ipcMain.on("panel:height", (_event, height) => {
    if (!panel || panel.isDestroyed()) return;
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const h = Math.max(240, Math.min(Math.round(height), area.height - 16));
    const [, current] = panel.getContentSize();
    if (Math.abs(current - h) < 2) return;
    panel.setContentSize(PANEL_WIDTH, h);
    if (panel.isVisible()) placePanel();
  });
  ipcMain.on("view:full", (_event, focusId) => showFull(focusId ?? null));
  ipcMain.on("view:panel", (_event, focusId) => {
    showPanel({ fromPill: true });
    if (focusId) panel.webContents.send("focus", focusId);
  });
  // The pointer is on the pill: take clicks; off it: let them through again.
  ipcMain.on("pill:expand", (_event, open) => {
    if (pill && !pill.isDestroyed()) pill.setIgnoreMouseEvents(!open, { forward: true });
  });
  ipcMain.on("view:hidePanel", () => panel?.hide());
  ipcMain.on("app:quit", () => app.quit());
}

// ── Windows notifications in development ─────────────────────────────

/** Notification buttons need a Start-menu shortcut with our AppUserModelID.
    The installer makes the real one; a development run makes its own. */
function ensureDevShortcut() {
  if (process.platform !== "win32" || app.isPackaged) return;
  const lnk = join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs", "Sochen Board (dev).lnk");
  shell.writeShortcutLink(lnk, existsSync(lnk) ? "update" : "create", {
    target: process.execPath,
    args: `"${ROOT}"`,
    appUserModelId: APP_ID,
    toastActivatorClsid: TOAST_CLSID,
    description: "Sochen Board (development build)",
  });
}

// ── App ──────────────────────────────────────────────────────────────

/** The local store, or, if it cannot open, one that keeps nothing: the
    agents still run, and the journal says why nothing is being kept. */
function openLocalStore(file) {
  try {
    return openStore(file);
  } catch (err) {
    log(`store: ${err.message}; this run keeps no history`);
    return {
      appendEvent() {
        throw new Error("the store is not open");
      },
      events: () => [],
      close() {},
    };
  }
}

/**
 * Workflow runs: their agent steps are sessions in the fleet, so they
 * show on the board and ask for permissions like any task. They start and
 * resume only on mains power when the setting says so, and the computer
 * stays awake only while one is working.
 */
function startOrchestrator() {
  if (typeof store.transaction !== "function") return;
  onBattery = powerMonitor.isOnBatteryPower();
  powerMonitor.on("on-battery", () => {
    onBattery = true;
  });
  powerMonitor.on("on-ac", () => {
    onBattery = false;
    orchestrator?.kick();
  });
  keepAwake = createKeepAwake(powerSaveBlocker, { log });
  workflowRunner = new FleetRunner(fleet);
  orchestrator = new Orchestrator({
    store,
    runner: workflowRunner,
    canStart: () => !(onBattery && settings.get().pauseRunsOnBattery),
    log,
  });
  orchestrator.on("change", () => {
    keepAwake.sync(orchestrator.busyRuns() > 0);
    pushState();
  });
  try {
    orchestrator.start();
  } catch (err) {
    log(`workflows: ${err.message}`);
    orchestrator = null;
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId(APP_ID);
  // No spellchecker. On Windows and Linux, Chromium downloads its
  // dictionaries from Google as soon as a session starts, and this app
  // makes no outbound connections; the download address points at this
  // machine as well, in case anything asks for one anyway.
  app.on("session-created", (created) => {
    created.setSpellCheckerEnabled(false);
    created.setSpellCheckerDictionaryDownloadURL("http://127.0.0.1:9/");
    created.setSpellCheckerLanguages([]);
  });
  app.on("second-instance", () => showPanel());

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    // The pages need no camera, microphone, location or anything else.
    electronSession.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    electronSession.defaultSession.setPermissionCheckHandler(() => false);
    await mkdir(app.getPath("userData"), { recursive: true });
    settings = new Settings(join(app.getPath("userData"), "settings.json"));
    await settings.load();
    store = openLocalStore(join(app.getPath("userData"), "board.db"));
    journal = await new Journal(store, { log }).load();
    // A journal kept as JSON lines comes in once, then is set aside.
    await journal.importJsonl(join(app.getPath("userData"), "journal.jsonl")).catch((err) => log(`journal import: ${err.message}`));

    fleet = new Fleet({ log, defaults: { verify: true } });
    const relay = await startRelay(fleet, TOKEN);
    fleet.defaults.relay = { url: relay.url, token: TOKEN };
    startOrchestrator();
    agents = fleetAgentCatalog();
    editors = installedEditors();
    // Folders an editor held open past Merge or Discard, last time.
    sweepWorktrees().then((gone) => gone.length && log(`swept ${gone.length} empty worktree folder(s)`), () => {});

    external = new ExternalSessions({ log });
    const notify = createNotifier({
      find: (id) => fleet.get(id) ?? external.get(id),
      closeTask,
      record: (event) => journal.add(event),
      getSettings: () => settings.get(),
      onOpen: openSession,
      log,
    });
    // A finished turn carries the agent's reply into the store, for search.
    fleet.on("event", (event) => {
      // A workflow step's session: its run records the turn itself.
      if (workflowRunner?.owns(event.id)) return;
      const reply = event.type === "turn" ? fleet.get(event.id)?.snapshot().lastReply : null;
      journal.add(reply ? { ...event, reply } : event);
    });
    for (const source of [fleet, external]) {
      source.on("change", (s) => {
        // A workflow's sessions come and go with its steps; only their
        // permission asks are worth interrupting the person for.
        if (!(s && workflowRunner?.owns(s.id) && s.status !== "blocked")) notify(s);
        pushState();
      });
    }
    await syncHookServer();

    ensureDevShortcut();
    await readTaskbarTheme();
    nativeTheme.on("updated", () => readTaskbarTheme().then(() => {
      lastTrayKind = null;
      updateTray();
    }));

    registerIpc();
    applySettings();
    createTray();
    createPanel();
    syncPill();
    updateTray();
    log(`ready · relay ${relay.url}`);
  });

  // A tray app keeps running with no windows open.
  app.on("window-all-closed", () => {});
  app.on("before-quit", () => {
    quitting = true;
    globalShortcut.unregisterAll();
    // Runs stop listening before their agents are closed: quitting is not
    // a failure, and the next start finds what was running and resumes it.
    orchestrator?.stop({ quitting: true });
    keepAwake?.release();
    fleet?.closeAll();
  });
  app.on("will-quit", () => store?.close());
}

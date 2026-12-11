/**
 * Sochen Board: the Electron main process.
 *
 * The app is a desktop window (the timeline, a workspace per task, the
 * Needs-you queue, workflows, accounts) plus a tray icon, its popup and
 * a pill above the taskbar. The window is frameless and draws its own
 * title bar.
 *
 * This process owns every agent session (@sochen/engine's fleet), the
 * local store and journal (@sochen/store), workflow runs
 * (@sochen/orchestrator, whose agent steps are sessions in the same
 * fleet), the permission relay Claude Code asks through (relay.mjs),
 * notifications (notify.mjs), passkey checks (passkey.mjs), connected
 * services and their tokens (integrations.mjs, secrets.mjs) and the tray
 * icon. The pages render what it sends and ask it to act over IPC; all
 * logic stays here.
 *
 * The pages are served to the app's own windows from 127.0.0.1 with a
 * per-run token (serve.mjs), because WebAuthn needs a localhost origin.
 * The windows' session refuses every request that is not to the app's
 * own pages or a task's own local dev server. The only outbound
 * connections the app makes are this process's own, to services the
 * person connected in Integrations, with their token, and the daily
 * update check (updates.mjs), on unless the person turned it off.
 */
import { useEnvProxy } from "@sochen/integrations";
import { app, BrowserWindow, Menu, Tray, WebContentsView, clipboard, desktopCapturer, dialog, globalShortcut, ipcMain, nativeImage, net, nativeTheme, powerMonitor, powerSaveBlocker, safeStorage, screen, session as electronSession, shell, webContents as webContentsApi } from "electron";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rank } from "@sochen/engine/attention.mjs";
import { markUnsent } from "@sochen/engine/claude-stream.mjs";
import { placeCard } from "@sochen/engine/card-part.mjs";
import { fileDiffText, parseDiff, taskDiff } from "@sochen/engine/diff.mjs";
import { ExternalSessions } from "@sochen/engine/external.mjs";
import { installedEditors, openInEditor } from "@sochen/engine/editors.mjs";
import { Fleet, fleetAgentCatalog } from "@sochen/engine/fleet.mjs";
import { testCommandFor } from "@sochen/engine/verify.mjs";
import { GIT_INSTALL_URL, GIT_MISSING, applyPatch, commitIn, commitTaskWork, createWorktree, git, gitVersion, hasCommits, pushBranch, remoteUrl, removeWorktree, repoRoot, sweepWorktrees, unpushedCount, worktreePatch } from "@sochen/engine/worktree.mjs";
import { Journal, digest } from "@sochen/engine/journal.mjs";
import { adoptLoginPath } from "@sochen/engine/login-path.mjs";
import { FleetRunner, Orchestrator, exampleWorkflow, formatError, writeExampleWorkflow } from "@sochen/orchestrator";
import { openStore } from "@sochen/store";
import { describeAgents, permissionsFor } from "./agents-info.mjs";
import { agentEntry } from "@sochen/engine/agents/registry.mjs";
import * as claudeHooks from "./claude-hooks.mjs";
import { startHookServer } from "./hook-server.mjs";
import { buildHandoff, defaultSummary, exclusive, handoffPrompt, mergeCodeWarning, mergeFlags, patchStats, repoChoices, sealedSize, steeringFiles, steeringWarning, HANDOFF_LIMIT } from "./handoff.mjs";
import { Inbox, fleetTasks, whoWrote } from "./inbox.mjs";
import { TOOLS as INBOX_TOOLS, callTool, readResource, startInboxMcp, withViews } from "./inbox-mcp.mjs";
import { McpAppHost, Presses, startAppServer } from "./mcp-apps.mjs";
import { Crew, helperPrompt } from "./crew.mjs";
import { Cards } from "./cards.mjs";
import { safeLink } from "../shared/genui.mjs";
import { createKeepAwake } from "./keep-awake.mjs";
import { createContextHelp } from "./context-help.mjs";
import { createEffects } from "./effects.mjs";
import { throttle } from "./throttle.mjs";
import { createFactoryHost } from "./factories.mjs";
import { createIntegrations, localBases } from "./integrations.mjs";
import { cloudConfig } from "./cloud-config.mjs";
import { createCloud } from "./cloud.mjs";
import { createProfile } from "./profile.mjs";
import { createSochenBrowser } from "./sochen-browser.mjs";
import { createSlackMentions, startPermissions, startRules } from "./slack-mentions.mjs";
import { createSlackSocket } from "./slack-socket.mjs";
import { createSlackStatus } from "./slack-status.mjs";
import { createSlackThreads } from "./slack-threads.mjs";
import { createCi } from "./ci.mjs";
import { createSwitcher } from "./switch-task.mjs";
import { leftOff } from "./left-off.mjs";
import { continueWith, requestAgent, reviewRefusal } from "./agent-use.mjs";
import { cleanApiKeyAgents, policyNow } from "./sign-in.mjs";
import { displayName as nameOf, fullNameFrom, suggestName } from "./me.mjs";
import { boundNeeds, browserFormItem, leadsToMerge, mergeWarning, needsQueue, repoOf, stepLine, testCommandItem } from "./needs.mjs";
import { TestTrust, recheckWaiting } from "./test-trust.mjs";
import { createNotifier } from "./notify.mjs";
import { NotificationGate, limitItemOf } from "./notify-policy.mjs";
import { cleanCaps, limitsView, meterOf, withCap } from "./plan-limits.mjs";
import { whenText } from "@sochen/engine/plan-limits.mjs";
import { Passkeys } from "./passkey.mjs";
import { startRelay } from "./relay.mjs";
import { SecretBox } from "./secrets.mjs";
import { TOKEN_HEADER, devServerUrl, navigationAllowed, onOrigin, servePages } from "./serve.mjs";
import { Settings, hardwareAccelerationOn } from "./settings.mjs";
import { SLICES, SliceHub, viewSlices } from "./slices.mjs";
import { overlaps } from "./conflicts.mjs";
import { Team } from "./team.mjs";
import { borrowPrompt, localReviewPrompt, requestView, teamItems, teamNote, teammateReviewPrompt, teammateSwitchItems } from "./team-board.mjs";
import { isShared, normalizeRemote, repoForRequest, repoTag, shareList, shareTask } from "./team-share.mjs";
import { createVault } from "./team-vault.mjs";
import { buildTimeline } from "./timeline.mjs";
import { trayPixels } from "./tray-icon.mjs";
import { ThreadFeed } from "./thread-feed.mjs";
import { TaskUiState } from "./ui-state.mjs";
import { OLD_BUILD_DAYS, buildAgeDays, builtAt } from "./build-age.mjs";
import { createBrowser } from "./browser.mjs";
import { createAgentBrowser } from "./agent-browser.mjs";
import { parsePtraceScope, presenceVerdict } from "./handover-policy.mjs";
import { createPeerCheck } from "./peer-process.mjs";
import { createSettingsCheck } from "./claude-settings.mjs";
import { createBrowserSessions } from "./browser-sessions.mjs";
import { debugSwitchIn } from "./debug-switches.mjs";
import { RELEASES_URL, UPDATER_PARTITION, createUpdates, guardUpdaterSession, updateSupport, versionFromReleaseUrl } from "./updates.mjs";
import { applyLoginItem, loginItemSupport } from "./autostart.mjs";

const APP_ID = "dev.sochen.board";
// Windows routes notification button clicks to the app through this COM id.
const TOAST_CLSID = "{79A195A0-F559-41F6-87BF-FAADA8421260}";
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const PRELOAD = join(ROOT, "preload.cjs");
const ICON = join(ROOT, "assets", "icon.png");
// The popup's own width plus the 10 px margin its shadow lives in, each side.
const PANEL_WIDTH = 400;
const PILL_SIZE = { width: 380, height: 300 };
const TOKEN = randomBytes(24).toString("hex");
const PAGE_TOKEN = randomBytes(24).toString("hex");
const DEV_URL = devServerUrl({ packaged: app.isPackaged, env: process.env });
const USER = (() => {
  try {
    return userInfo().username || "you";
  } catch {
    return "you";
  }
})();

/** What the first-run setup suggests for the person's name; they choose what is shown. */
const SUGGESTED_NAME = (() => {
  let passwd = "";
  try {
    if (process.platform !== "win32") passwd = readFileSync("/etc/passwd", "utf8");
  } catch {
    // no passwd file to read: the login is the suggestion
  }
  return suggestName({ login: USER, fullName: fullNameFrom(passwd, USER) });
})();

let settings;
let testTrust = null; // which test command the person approved, per repo (test-trust.mjs)
let store;
let fleet;
let external;
let journal;
let pages = null; // { origin } of the served renderer
let orchestrator = null; // null when the store could not open
let workflowRunner = null;
let factoryHost = null; // factories over the person's repos (factories.mjs)
let keepAwake = null;
let notifier = null;
let gate = null;
let passkeys = null;
let uiState = null;
let onBattery = false;
let awayFrom = null; // when the app was last put away
let sinceLeft = null; // the same, kept for the timeline's "since you left"
let away = null; // the digest shown after a while away, until dismissed
let hookServer = null;
let browser = null; // the in-app browser: tabs the main process owns (browser.mjs)
let agentBrowser = null; // the tabs agents drive on their own, one private session per task (agent-browser.mjs)
let browserSessions = null; // every browser session by kind, and the audit of new WebContents (browser-sessions.mjs)
let relayPort = null;
let hookError = null;
let contextHelp = null; // the local context server, started by the first task that needs it
let integrations = null; // connected services; their tokens never leave this process
let ci = null; // CI of pushed task branches, and the CI gate (ci.mjs)
let agentSwitch = null; // moving a task to another agent, and the offers to (switch-task.mjs)
let slackThreads = null; // Slack threads attached to tasks, and the result posted back (slack-threads.mjs)
let slackMentions = null; // @mentions of the app: offers to start a task, messages to a bound one, the owner's link (slack-mentions.mjs)
let slackSocket = null; // the Socket Mode listener that hears them (slack-socket.mjs)
let sochenBrowser = null; // the cloud browser tools for agents (sochen-browser.mjs)
let profile = null; // the Sochen account's name, email and picture (profile.mjs)
let cloud = null; // Sochen Cloud: the connection and the terminal on the cloud coding computer (cloud.mjs); idle until Connect
let slackStatus = null; // one edited status message per bound task, when its switch is on (slack-status.mjs)
let team = null; // this computer's team, if any (team.mjs)
let inbox = null; // messages between the person, their agents and teammates (inbox.mjs)
let crew = null; // helper threads one task's agent starts, with the person's OK (crew.mjs)
let inboxMcp = null; // the inbox's tools for launched agents, on 127.0.0.1 (inbox-mcp.mjs)
let cards = null; // cards and forms agents put in their threads (cards.mjs)
let appViews = null; // the loopback server MCP App views are framed from (mcp-apps.mjs)
let mcpApps = null; // MCP Apps: a tool call's ui:// view in its thread, for the servers the board can read (mcp-apps.mjs)
const presses = new Presses(); // the main window's real mouse presses: what lets a view's request through (mcp-apps.mjs)
let updates = null; // the daily update check: on unless the person said no (updates.mjs)
let askedAboutUpdates = false;
let loginItem = { kind: null, reason: null }; // how this copy starts at login (autostart.mjs)
let gitInfo = { installed: true, version: null }; // git --version, read at start and when a repo is added
let appliedLogin = null; // the start-at-login choice last applied, so a save of another setting leaves it alone
let trayHasRestart = false;
const repoTags = new Map(); // "<team id>|<repo path>" → the repo's tag, once git has said its remote
let tray = null;
let panel = null;
let pill = null;
let full = null;
let quitting = false;
let agents = [];
/** The fleet's agents, with the permission modes each driver can keep. */
// Each agent's automation policy, as it is signed in right now (sign-in.mjs).
const agentPolicy = policyNow(() => ({ apiKeyAgents: settings?.get().apiKeyAgents ?? [] }));
const catalog = () => fleetAgentCatalog(process.env, agentPolicy).map((a) => ({ ...a, permissions: permissionsFor(a.id).modes, permissionNote: permissionsFor(a.id).note }));
let editors = []; // the editors installed here, for each task's Open menu
let taskbarDark = true;
const seen = new Set(); // "<id>:<turns>" the person has looked at
const asked = new Map(); // session id → the permission request last journaled

const log = (line) => console.log(`[sochen] ${line}`);

// ── State ────────────────────────────────────────────────────────────

function liveSessions() {
  // A task whose agent hit its limit carries the offer to continue with another (never switched on its own).
  const mine = agentSwitch ? agentSwitch.withOffers(fleet.list()) : fleet.list();
  return rank([...mine, ...external.list()], seen);
}

function runList(limit = 40) {
  return orchestrator && !orchestrator.stopped ? orchestrator.list({ limit }) : [];
}

/**
 * A read of the store, kept until the store changes (its revision moves):
 * every state the windows are sent asks for these, and with a long history
 * each costs milliseconds.
 */
function storeRead(fn, fallback) {
  let at = -1;
  let value = fallback;
  return () => {
    const revision = store.revision ?? NaN;
    if (revision !== at) {
      try {
        value = fn();
      } catch {
        value = fallback;
      }
      at = revision;
    }
    return value;
  };
}

const runIds = storeRead(() => new Set(store.sql("SELECT id FROM runs").all().map((r) => r.id)), new Set());
const storedNeeds = storeRead(() => store.needsYou(), []);
const recentTasks = storeRead(() => store.listTasks({ limit: 60 }), []);
const passkeyCount = storeRead(() => (passkeys ? passkeys.registered().length : 0), 0);
const inboxNeeds = storeRead(() => inbox?.needs() ?? [], []);
const inboxView = storeRead(() => inbox?.view() ?? null, null);

/** Past tasks for the Threads list: the store's, without workflow runs and live ones. */
function history(live) {
  const runs = runIds();
  const ids = new Set(live.map((s) => s.id));
  return recentTasks()
    .filter((t) => !runs.has(t.id) && !ids.has(t.id))
    .map(({ id, title, agent, status, verdict, project, updatedAt }) => ({ id, title, agent, status, verdict, project, updatedAt, continueWith: continueWith(agents, agent) }));
}

function usage(day = journal.today()) {
  const cost = fleet.list().reduce((sum, s) => sum + (typeof s.costUsd === "number" ? s.costUsd : 0), 0);
  return { agentMs: day.digest.agentMs, turns: day.turns, green: day.digest.green, merged: day.digest.merged, costUsd: cost || null };
}

function repoList(live) {
  const known = settings.get().repos;
  return known.map((r) => {
    const here = live.filter((s) => (repoOf(s) ?? "").toLowerCase().startsWith(r.path.toLowerCase()));
    return { ...r, tasks: here.length, worktrees: here.filter((s) => s.worktree).length, needs: here.filter((s) => s.attention.tier <= 1).length };
  });
}

// ── Team ─────────────────────────────────────────────────────────────

/**
 * A repo's tag for the conflict radar and sharing: from its origin remote,
 * so teammates' copies match; from its path when it has none (then only
 * this computer's tasks match). Worked out once per repo, in the background.
 */
function tagFor(repo) {
  if (!repo) return null;
  const teamId = team?.data.team?.id ?? "";
  const key = `${teamId}|${repo}`;
  if (repoTags.has(key)) return repoTags.get(key);
  repoTags.set(key, null);
  git(repo, ["remote", "get-url", "origin"])
    .then((url) => normalizeRemote(url) || `path:${repo}`, () => `path:${repo}`)
    .then((identity) => {
      repoTags.set(key, repoTag(teamId, identity));
      pushState();
    });
  return null;
}


/** The Sochen account's name while signed in (unless turned off), else the one the person chose, else the one they gave their team; never the OS login. */
const displayName = () => nameOf(settings?.get(), team?.data?.name ?? null, profile?.view().profile?.name ?? null);

/** Signed in to Sochen Cloud, read from settings: cheap enough for every state the windows are sent (the tokens are not opened). */
const signedInToSochen = () => Boolean(cloud?.enabled() && settings?.get().cloud?.connected);

/** What the windows know of the Sochen account: whether it is offered, whether signed in, and the profile. */
function sochenAccount() {
  const { profile: shown, notShared } = profile?.view() ?? { profile: null, notShared: false };
  return { sochen: shown, useSochenName: settings?.get().useSochenName !== false, sochenAccount: { enabled: Boolean(cloud?.enabled()), connected: signedInToSochen(), notShared } };
}

function teammates() {
  return team?.view().teammates ?? [];
}

/** Live tasks on the same files, mine and teammates', keyed by row. */
function radar(sessions, mates) {
  return overlaps([
    ...sessions.map((s) => ({ key: s.id, owner: "you", mine: true, title: s.name, agent: s.agentLabel, repo: tagFor(repoOf(s)), paths: s.changes?.paths ?? [], status: s.status })),
    ...mates.flatMap((m) => m.tasks.map((x) => ({ key: `${m.key}:${x.id}`, owner: m.name, mine: false, title: x.title, agent: x.agent, repo: x.repoTag, paths: x.paths, status: x.status }))),
  ]);
}

/** Exactly what teammates get of this computer's work: the shared repos' tasks, as team-share.mjs builds them. */
function sharedNow(sessions) {
  const owner = team?.data.name ?? displayName() ?? "a teammate";
  return shareList(sessions, { owner, sharedRepos: settings.get().teamSharedRepos ?? [], tagOf: tagFor }).filter((x) => x.repoTag);
}

function teamView(sessions, mates) {
  if (!team) return null;
  const v = team.view();
  return { ...v, requests: v.requests.map(requestView), teammates: mates };
}

/** A repo the person shares with the team that matches a teammate's: by its tag, else by folder name. */
async function localRepoFor(r) {
  const repos = settings.get().repos.map((x) => x.path).filter((p) => existsSync(p));
  const teamId = team.data.team.id;
  const tagOf = (path) => git(path, ["remote", "get-url", "origin"]).then((url) => normalizeRemote(url) || `path:${path}`, () => `path:${path}`).then((identity) => repoTag(teamId, identity));
  return repoForRequest(r, repos, { sharedRepos: settings.get().teamSharedRepos ?? [], tagOf });
}

/** Accept a teammate's request: only now does an agent start, here, with this person's own CLI. */
async function acceptRequest(id) {
  const r = team.request(id);
  if (!r || r.direction !== "in" || r.state !== "waiting") throw new Error("that request is gone");
  const cwd = await localRepoFor(r);
  if (!cwd) throw new Error(`Add your copy of ${r.repo || "that repo"} in Repos and share it with the team (Settings, What your team sees), then accept.`);
  // A teammate's words are not the person typing: only an agent that may take others' work.
  const { agent: info, reason } = requestAgent(catalog(), settings.get().defaultAgent);
  if (!info) throw new Error(reason);
  const agent = info.id;
  const review = r.kind === "review";
  const modes = info.permissions.map((m) => m.id);
  const permission = review ? (modes.includes("read-only") ? "read-only" : "ask") : (settings.get().defaultPermission?.[agent] ?? "ask");
  const prompt = review ? teammateReviewPrompt(r) : borrowPrompt(r);
  await team.answer(id, true);
  const started = await fleet.launchTask({ agent, cwd, name: review ? `Review: ${r.title}` : r.title, prompt, queue: [], worktree: true, permission, by: "teammate" });
  journal.add({ type: "started", id: started.id, name: started.name, agent: started.agentLabel, project: started.worktree?.repo ?? cwd, prompt });
  team.attach(id, started.id);
  return { taskId: started.id };
}

/** Send back what an accepted request produced: the review's text, or the patch and its branch. */
async function sendBack(id) {
  const r = team.request(id);
  if (!r || r.direction !== "in") throw new Error("that request is gone");
  const s = r.taskId ? fleet.get(r.taskId) : null;
  if (r.kind === "review") {
    const reply = s?.snapshot().lastReply ?? store.listTasks({ limit: 500 }).find((x) => x.id === r.taskId)?.lastReply ?? null;
    if (!reply) throw new Error("the review has no reply to send yet");
    await team.sendResult(id, { text: reply });
    return;
  }
  if (!s?.worktree) throw new Error("the task's worktree is gone, so there is no patch to send");
  const patch = await worktreePatch(s.worktree);
  if (!patch) throw new Error("the task changed nothing");
  await team.sendResult(id, { text: s.snapshot().lastReply ?? "", patch, branch: s.worktree.branch });
}

// ── The inbox ────────────────────────────────────────────────────────

/** This computer's tasks as the inbox sees them: the fleet's own, never a workflow step's. */
function inboxTasks() {
  return fleetTasks(fleet, {
    owns: (id) => Boolean(workflowRunner?.owns(id)),
    onPrompt: (id, text) => journal.add({ type: "prompted", id, prompt: text, from: "inbox" }),
  });
}

/** The team as the inbox sees it: trusted teammates, their shared tasks, and a send sealed to one of them. */
function inboxTeam() {
  return {
    ready: () => Boolean(team?.data.team),
    nameOf: (key) => team?.nameOf(key) ?? null,
    mates() {
      const v = team?.view();
      if (!v?.team) return [];
      return v.team.members.filter((m) => !m.you && m.trusted).map((m) => ({
        key: m.key,
        name: m.name,
        tasks: (v.teammates.find((x) => x.key === m.key)?.tasks ?? []).map((x) => ({ id: x.id, title: x.title, repo: x.repo })),
      }));
    },
    // A teammate may write only to a task they can see: one in a repo this person shares.
    shared: (taskId) => sharedNow(liveSessions()).some((x) => x.id === taskId),
    send: (key, body) => team.sendDirect(key, body),
  };
}

/**
 * Start a helper's task for `parentId`'s agent (crew.mjs has the person's OK and the limits). Its own worktree is
 * branched from the parent's current HEAD, in the same repo; a shared one sits in the parent's folder, read-only.
 * `by: "helper"` means no browser for it and nothing an interactive agent's terms forbid.
 */
async function launchHelper({ parentId, agent, task, title, share }) {
  const parent = fleet.get(parentId);
  if (!parent) throw new Error("that task is gone");
  const info = catalog().find((a) => a.id === agent);
  const modes = (info?.permissions ?? []).map((p) => p.id ?? p);
  // A helper runs as any task of its agent does (the person's own default for it); a shared folder is read-only, always.
  const wanted = settings.get().defaultPermission?.[agent];
  const permission = share ? "read-only" : modes.includes(wanted) ? wanted : ["ask", "read-only", "edits"].find((m) => modes.includes(m)) ?? modes[0] ?? "ask";
  const repo = share ? null : await repoRoot(parent.cwd);
  const prompt = helperPrompt({ parentName: parent.name, parentAgent: parent.label, task, share: !repo });
  const common = { agent, name: title, named: false, prompt, queue: [], permission, helperOf: { id: parent.id, name: parent.name } };
  let started;
  if (repo) {
    // Branched from where the parent's branch is now, not from where the repo's own HEAD is.
    const base = await git(parent.cwd, ["rev-parse", "HEAD"]);
    started = await fleet.launchTask({ ...common, by: "helper", cwd: parent.worktree?.repo ?? repo, worktree: true, base });
  } else {
    if (!modes.includes("read-only")) throw new Error(`${info?.label ?? agent} has no read-only mode, and this folder is not a git repo, so it has no worktree of its own to give it.`);
    started = await fleet.launchTask({ ...common, by: "helper", permission: "read-only", cwd: parent.cwd, worktree: false, shareCheckout: true });
  }
  journal.add({ type: "started", id: started.id, name: started.name, agent: started.agentLabel, project: started.worktree?.repo ?? parent.cwd, prompt: task, helperOf: parent.id });
  return { id: started.id, shared: !started.worktree };
}

/** A notification for a helper the person is asked to allow: which task and agent, and what it asks. */
function crewNote(ask) {
  return { key: `crew:${ask.id}`, kind: "team", yourMove: true, taskId: null, project: null, title: `${ask.agent} in "${ask.taskName}" wants to start a ${ask.helperLabel} helper`, body: "Open Needs you to allow or deny it." };
}

/** A notification for a message that waits on the person: who, never what it says. */
function inboxNote(m) {
  return {
    key: `inbox:${m.id}`,
    kind: "team",
    yourMove: true,
    taskId: null,
    project: null,
    title: m.state === "asked" ? `${m.from.task?.name ? `"${m.from.task.name}"` : m.from.name} asks you` : m.direction === "out" ? `Your agent wants to message ${m.to.name}` : `${whoWrote(m)} wrote to "${m.to.name}"`,
    body: "Open Needs you to answer it.",
  };
}

// ── Handoffs ─────────────────────────────────────────────────────────

/** A repo's tag for the team, worked out now (tagFor may not know it yet). */
async function tagNow(repo) {
  const identity = await git(repo, ["remote", "get-url", "origin"]).then((url) => normalizeRemote(url) || `path:${repo}`, () => `path:${repo}`);
  return repoTag(team?.data.team?.id ?? "", identity);
}

/** The prompt a task started with, whole, from the store (the live transcript keeps only recent turns). */
function firstPrompt(taskId) {
  const started = store.events({ taskId }).find((e) => e.kind === "started");
  return started?.payload?.prompt ?? fleet.get(taskId)?.builder.cells[0]?.prompt ?? null;
}

/** What a handoff of a task would carry, for the person to look at and tick. Nothing is sent. */
async function handoffDraft(taskId) {
  const s = ownTask(taskId);
  const patch = s.worktree ? await worktreePatch(s.worktree) : "";
  // A task that read a handed-over tab keeps its own words (what the agent said, its plan) out of the draft: they may carry that page's text. The person writes the summary, or pastes what they have looked at.
  const marked = Boolean(s.marked);
  const summary = marked ? "" : defaultSummary(s.snapshot());
  const prompt = firstPrompt(taskId);
  return {
    title: s.name,
    summary,
    ...(marked ? { held: "This task read a tab you handed over, so the agent's own summary is left out: it may hold that page's text. Write the summary yourself." } : {}),
    prompt,
    diff: patchStats(patch),
    repo: s.worktree ? { name: basename(s.worktree.repo), base: s.worktree.base } : null,
    limitKb: Math.floor(HANDOFF_LIMIT / 1024),
    sizeKb: Math.ceil(sealedSize({ summary, patch, prompt }) / 1024),
  };
}

/** Hand a task off: only the parts the person ticked, sealed to that one teammate. */
async function handoffSend(taskId, { to, title, summary = "", note = "", parts = {} } = {}) {
  const s = ownTask(taskId);
  if (!team?.data.team) throw new Error("you are not in a team");
  const wanted = Object.fromEntries(Object.entries(parts ?? {}).map(([k, v]) => [k, v === true]));
  const patch = wanted.diff && s.worktree ? await worktreePatch(s.worktree) : null;
  const repo = s.worktree ? { name: basename(s.worktree.repo), tag: await tagNow(s.worktree.repo), base: s.worktree.base } : null;
  const body = buildHandoff({ id: randomBytes(8).toString("hex"), title: String(title || s.name), summary: String(summary ?? ""), note: String(note ?? ""), parts: wanted, patch, repo, prompt: wanted.prompt ? firstPrompt(taskId) : null });
  const r = await team.handOff({ to: String(to), body, taskId });
  return { request: requestView(r) };
}

/**
 * A handoff's diff as the person reads it before accepting: every file and
 * line of it, and the files that steer agents or run code, with the reason.
 */
function handoffDiff(patch) {
  const flags = steeringFiles(patch);
  return { ...patchStats(patch), parsed: parseDiff(patch), flags, warning: steeringWarning(flags) };
}

/** What the person needs to accept a handoff: all of it, their repos (the likely clone first) and their agents. */
async function handoffDetails(id) {
  const r = team?.request(String(id));
  if (!r || r.kind !== "handoff" || r.direction !== "in") throw new Error("that handoff is gone");
  const repos = settings.get().repos.map((x) => x.path).filter((p) => existsSync(p));
  const choices = await repoChoices({ repo: { name: r.repo, tag: r.repoTag } }, repos, { tagOf: tagNow });
  const handoff = { ...r, repo: r.base ? { name: r.repo, tag: r.repoTag, base: r.base } : null };
  return {
    handoff: { ...requestView(r), summary: r.summary, prompt: r.prompt, diff: handoffDiff(r.patch ?? "") },
    repos: choices,
    // Accepting is the person's own start: every ready agent of theirs is offered, the ones they must drive too.
    agents: catalog().filter((a) => a.available && !a.assistant).map((a) => ({ id: a.id, label: a.label, use: a.use, permissions: a.permissions })),
    defaultAgent: settings.get().defaultAgent ?? null,
    firstPrompt: handoffPrompt(handoff),
  };
}

/**
 * Accept a handoff: a new task in the person's chosen clone, in its own
 * worktree at the sender's base commit, with their diff applied, started
 * by the person with the first prompt they saw. A missing base commit is
 * fetched from origin only when the person asks (`fetch`). One accept at
 * a time per handoff: a second while the first is under way is refused.
 */
const accepting = new Set(); // handoffs being accepted now

function acceptHandoff(id, input = {}) {
  return exclusive(accepting, String(id), () => startHandoff(id, input));
}

async function startHandoff(id, { repo, agent, prompt, permission = null, fetch = false } = {}) {
  const r = team?.request(String(id));
  if (!r || r.kind !== "handoff" || r.direction !== "in" || r.state !== "waiting") throw new Error("that handoff is gone");
  if (!repo || !settings.get().repos.some((x) => x.path === repo)) throw new Error("pick one of your repos");
  const info = catalog().find((a) => a.id === agent && a.available && !a.assistant);
  if (!info) throw new Error("pick one of your agents that is set up");
  const text = String(prompt ?? "").trim();
  if (!text) throw new Error("the first prompt is empty");
  if (permission && !PERMISSIONS.has(permission)) throw new Error(`unknown permission mode: ${permission}`);
  const refusal = fleet.refusal({ agent, by: "person" });
  if (refusal) throw new Error(refusal);
  const short = r.base ? r.base.slice(0, 7) : null;
  let base = null;
  if (r.base) {
    base = await commitIn(repo, r.base);
    if (!base && fetch) {
      await git(repo, ["fetch", "--quiet", "origin"], { timeout: 120_000 }).catch((err) => {
        throw new Error(`git fetch origin failed: ${err.message}`);
      });
      base = await commitIn(repo, r.base);
    }
    if (!base && !fetch) return { needsFetch: true, reason: `Commit ${short}, where ${r.peerName}'s work starts, is not in your copy of ${basename(repo)}.` };
    if (!base) throw new Error(`Commit ${short} is not in your copy of ${basename(repo)}, even after fetching origin. Ask ${r.peerName} to push it, then accept again.`);
  }
  const taskId = randomBytes(6).toString("hex");
  const wt = await createWorktree({ cwd: repo, id: taskId, base });
  let started;
  try {
    if (r.patch) {
      await applyPatch(wt, r.patch).catch((err) => {
        throw new Error(`${r.peerName}'s diff does not apply at ${short ?? "your HEAD"}: ${err.message}`);
      });
    }
    started = fleet.launch({ agent, cwd: wt.path, id: taskId, worktree: wt, name: r.title, prompt: text, permission: permission ?? settings.get().defaultPermission?.[agent] ?? "ask", by: "person" });
  } catch (err) {
    await removeWorktree(wt);
    throw err;
  }
  journal.add({ type: "started", id: started.id, name: started.name, agent: started.agentLabel, project: repo, prompt: text, handoffFrom: r.peerName });
  // The task runs either way; if the answer cannot go out now, this computer has still answered.
  await team.answer(r.id, true).catch((err) => {
    log(`handoff: the answer to ${r.peerName} did not go out (${err.message})`);
    team.settle(r.id, true);
  });
  team.attach(r.id, started.id);
  // The diff is in the new worktree now: the team's vault need not keep a copy.
  r.patch = null;
  team.persist();
  return { taskId: started.id };
}

/** Everything that waits on the person, unbounded: tasks, runs, the store's and teammates' requests. */
function needsNow(sessions, runs) {
  // The catalog as last read (agents:refresh reads it again): reading it looks through PATH.
  const forRequests = requestAgent(agents, settings.get().defaultAgent);
  return [
    ...needsQueue({ sessions, runs, stored: storedNeeds() }),
    ...teamItems((team?.view().requests ?? []).map(requestView), { taskOf: (id) => sessions.find((s) => s.id === id) ?? null, agentLabel: forRequests.agent?.label ?? null, refusal: forRequests.reason }),
    ...inboxNeeds(),
    ...(crew?.pending() ?? []),
    ...(slackMentions?.needs() ?? []),
    ...(testTrust?.pending().map(testCommandItem) ?? []),
    ...(agentBrowser?.pending().map(browserFormItem) ?? []),
    ...(sochenBrowser?.pending() ?? []),
  ].map((item) => (item.source === "task" && inbox?.steered(item.id) ? { ...item, windowOnly: true } : item))
    // A task that holds text from a handed-over tab: its command and edit prompts are what keep it in check, so they are answered in the window, by a click, never from the tray, a notification or a key.
    .map((item) => (item.source === "task" && fleet.get(item.id)?.marked ? { ...item, windowOnly: true, guarded: true } : item)).sort((a, b) => a.tier - b.tier || String(a.since ?? "").localeCompare(String(b.since ?? "")));
}

const workingCount = (sessions) => sessions.filter((s) => ["starting", "working", "checking", "blocked"].includes(s.status) && s.attention.tier > 1).length;

/** What Slack, the tray and the team list need, whether or not a window is open (effects.mjs). */
function effectsView() {
  const sessions = liveSessions();
  const runs = runList();
  const needs = needsNow(sessions, runs);
  return { sessions, runs, needs, counts: { needs: needs.length, working: workingCount(sessions) }, preview: team?.data.team ? sharedNow(sessions) : null };
}

// How many Needs-you items a window is sent; the page asks for the rest (needs:all).
const NEEDS_SENT = 50;

/**
 * The slices `names` (slices.mjs) of the state the windows draw, worked out
 * from the same reads: a slice nobody on screen draws is not built.
 */
function sliceValues(names) {
  const memo = new Map();
  const once = (key, fn) => {
    if (!memo.has(key)) memo.set(key, fn());
    return memo.get(key);
  };
  const sessions = () => once("sessions", liveSessions);
  const runs = () => once("runs", runList);
  const mates = () => once("mates", teammates);
  const conflictMap = () => once("conflicts", () => radar(sessions(), mates()));
  const build = {
    sessions: () => ({ sessions: sessions() }),
    needs: () => {
      const all = needsNow(sessions(), runs());
      return { needs: boundNeeds(all, NEEDS_SENT).items, counts: { needs: all.length, working: workingCount(sessions()) }, digest: gate?.digest ?? [] };
    },
    today: () => {
      const day = journal.today();
      return { today: day.digest, usage: usage(day), away, sinceLeft };
    },
    settings: () => ({
      agents,
      editors,
      // The hook token stays in this process; integrations are asked for on their own.
      // The Sochen profile (with its picture) goes in me.sochen, not twice.
      settings: { ...settings.get(), integrations: undefined, cloud: { ...settings.get().cloud, profile: undefined } },
      hooks: { on: Boolean(settings.get().terminalSessions), error: hookError },
      context: contextHelp?.status() ?? null,
      updates: updates?.view() ?? null,
      loginItem: { supported: Boolean(loginItem.kind), reason: loginItem.reason },
      git: gitInfo,
      me: { name: displayName(), suggested: SUGGESTED_NAME, ...sochenAccount() },
      passkeys: passkeyCount(),
      platform: process.platform,
      appVersion: app.getVersion(),
      build: { builtAt: builtAt(), ageDays: buildAgeDays(), oldAfterDays: OLD_BUILD_DAYS },
    }),
    runs: () => ({ runs: runs(), factories: factoryHost?.view() ?? { factories: [], errors: {} } }),
    history: () => ({ history: history(sessions()), repos: repoList(sessions()) }),
    team: () => ({
      team: teamView(sessions(), mates()),
      conflicts: Object.fromEntries(sessions().filter((s) => conflictMap().has(s.id)).map((s) => [s.id, conflictMap().get(s.id)])),
      teamShare: {
        repos: settings.get().repos.map((r) => ({ ...r, shared: isShared(settings.get().teamSharedRepos ?? [], r.path) })),
        preview: sharedNow(sessions()),
      },
    }),
    inbox: () => ({ inbox: inboxView() }),
    ci: () => ({ ci: { tasks: ci?.summary(sessions().filter((s) => s.worktree && !s.external)) ?? {} } }),
    window: () => ({ window: { maximized: Boolean(full && !full.isDestroyed() && full.isMaximized()) } }),
    limits: () => {
      const now = Date.now();
      const view = limitsView({ catalog: agents ?? [], limits: fleet.limits.view({ now }), events: journal.since(new Date(now - 7 * 86_400_000).toISOString()), caps: settings.get().limitCaps, now });
      return { limits: { ...view, meter: meterOf(view, now) } };
    },
  };
  return Object.fromEntries(names.map((n) => [n, build[n]()]));
}

/** The whole state, as one object (state:get). */
function snapshot() {
  return Object.assign({}, ...Object.values(sliceValues(Object.keys(SLICES))));
}

const slices = new SliceHub();

let effects = null; // Slack, the tray and the team list, on their own signal (effects.mjs)

/** A window that can be seen now: hidden and minimized ones are sent nothing until they show. */
const onScreen = (win) => Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());

/** Send each window on screen what changed of the slices it draws. */
function sendState(targets = [panel, full, pill].filter(onScreen)) {
  const keys = targets.map((win) => win.webContents.id);
  const names = slices.wanted(keys);
  if (!names.length) return;
  slices.update(sliceValues(names));
  for (const win of targets) {
    const changed = slices.take(win.webContents.id);
    if (changed) win.webContents.send("state", changed);
  }
}

/** Bring one window up to date at once, as it shows: its state, and the thread it follows. */
function syncWindow(win) {
  if (!win || win.isDestroyed()) return;
  // CI reads nothing while nobody looks and nothing works; the window showing picks it up again.
  if (win === full) ci?.watcher.wake();
  sendState([win]);
  if (threadWindows.get(win.webContents.id)?.dirty) flushThread(win.webContents.id);
}

// At most ten sends a second while the work streams, the first at once and the last never lost.
const pusher = throttle(sendState, { wait: 100 });

/** Something the windows show changed. Called by each change, never by a read. */
function pushState() {
  effects?.changed();
  pusher.call();
}

function startEffects() {
  effects = createEffects({
    view: effectsView,
    sinks: {
      // Slack, when the person turned it on: what needs them, and runs that ended.
      slack: (v) => integrations?.watch({ needs: v.needs, runs: v.runs }),
      // A task with an attached Slack thread that ended a turn, when the person ticked "post the result back".
      slackThreads: (v) => slackThreads?.watch(v.sessions),
      // The one status message of a task with its switch on, edited in place (throttled).
      slackStatus: (v) => slackStatus?.watch(v.sessions),
      tray: (v) => updateTray(v),
      // Teammates get the same list the preview shows; team.mjs sends it only when it changed.
      team: (v) => v.preview && team.publish(v.preview),
    },
    wait: 250,
    log,
  });
}

// ── Tray ─────────────────────────────────────────────────────────────

function trayState(state) {
  if (!settings.get().notify) return "paused";
  if (state.sessions.some((s) => s.attention.tier === 0 && (s.verified?.verdict === "red" || s.held || s.status === "error"))) return "red";
  if (state.counts.needs > 0) return "needs";
  if (state.counts.working > 0) return "working";
  return "quiet";
}

function trayImage(kind) {
  const buffer = trayPixels(kind, { size: 32, dark: taskbarDark });
  return nativeImage.createFromBitmap(buffer, { width: 32, height: 32, scaleFactor: 2 });
}

let lastTrayKind = null;
function updateTray(state = effectsView()) {
  if (!tray) return;
  const kind = trayState(state);
  if (kind !== lastTrayKind) {
    tray.setImage(trayImage(kind));
    lastTrayKind = kind;
  }
  tray.setToolTip(`Sochen Board · ${state.counts.needs} need you · ${state.counts.working} working`);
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
    { label: "Open Sochen Board", click: () => showFull() },
    { label: "Needs you", click: () => showFull({ route: "needs" }) },
    { label: "Show the popup", accelerator: settings.get().shortcut, click: () => showPanel() },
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
    ...(updates?.view().status === "ready"
      ? [{ label: `Restart to update${updates.view().version ? ` to ${updates.view().version}` : ""}`, click: () => updates.restart() }]
      : []),
    // A copy that cannot update itself still says a new version is out.
    ...(updates?.view().status === "available"
      ? [{ label: `Version ${updates.view().version} is out: open the releases page`, click: () => shell.openExternal(RELEASES_URL) }]
      : []),
    { label: "Quit Sochen Board", click: () => app.quit() },
  ]);
}

function createTray() {
  tray = new Tray(trayImage("quiet"));
  tray.setToolTip("Sochen Board");
  tray.on("click", () => togglePanel());
  tray.on("right-click", () => tray.popUpContextMenu(trayMenu()));
  // Many Linux trays only ever show a menu, so the menu opens the app too.
  if (process.platform === "linux") tray.setContextMenu(trayMenu());
}

// ── Windows ──────────────────────────────────────────────────────────

const pageOrigin = () => (DEV_URL ? new URL(DEV_URL).origin : pages?.origin);

function loadView(win, view) {
  // The popup and the pill are a small page of their own (tray.html), without the app's pages.
  const page = view === "full" ? "" : "tray.html";
  return win.loadURL(`${DEV_URL ?? pages.origin}/${page}?view=${view}`);
}

// Spellcheck is off: on Windows and Linux, Chromium would download its
// dictionaries from the internet, and this app makes no outbound connections.
const WEB_PREFERENCES = { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, webSecurity: true };

const background = () => (nativeTheme.shouldUseDarkColors ? "#14110E" : "#F6F2EA");

/** Pages stay on the app's own origin; links to a task's local server open outside. */
function guard(win) {
  win.webContents.setWindowOpenHandler(windowOpen);
  win.webContents.on("will-navigate", (event, url) => {
    if (!onOrigin(url, pageOrigin())) event.preventDefault();
  });
  // A frame inside the page (a task's preview) may be redirected on its own server; the top frame may not leave.
  win.webContents.on("will-redirect", (event, url) => {
    if (event.isMainFrame !== false && !onOrigin(url, pageOrigin())) event.preventDefault();
  });
}

/** A new window is never opened; a link to a task's local server goes out to the person's browser. */
function windowOpen({ url }) {
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(url) && !onOrigin(url, pageOrigin())) shell.openExternal(url);
  return { action: "deny" };
}

/**
 * The app-wide default for every WebContents, whatever made it (a window,
 * a popup, DevTools): no webview, no new windows, and no navigation off
 * the app's own origin. guard(win) above keeps the stricter top-frame rule
 * on the app's own windows.
 */
function guardAllContents(contents) {
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.setWindowOpenHandler(windowOpen);
  // A WebContents on a browser session that that browser did not make is closed, and a browser tab anywhere else (browser-sessions.mjs).
  browserSessions?.audit(contents, log);
  // Each event carries the target (url) and whether it is the top frame (isMainFrame).
  const check = (event) => {
    // An MCP App view's frame never leaves the views' server (mcp-apps.mjs): not to a task's server, not to the app's pages.
    if (appViews && event.frame && !event.isMainFrame) {
      let from = "";
      try {
        from = event.frame.url;
      } catch {
        // the frame is gone
      }
      if (appViews.owns(from) && !appViews.owns(event.url)) {
        event.preventDefault();
        log("blocked an app view leaving its frame");
        return;
      }
    }
    // The browsers' own tabs are the one exception: main made them, they have their own allow-lists
    // (browser.mjs, agent-browser.mjs), and what marks them is their id in a Set main owns, not anything a page can set.
    if (browser?.owns(contents.id) || agentBrowser?.owns(contents.id)) return;
    if (!navigationAllowed(event.url, { origin: pageOrigin(), isMainFrame: event.isMainFrame ?? true, packaged: app.isPackaged })) {
      event.preventDefault();
      log(`blocked a navigation to ${String(event.url).slice(0, 80)}`);
    }
  };
  contents.on("will-navigate", check);
  contents.on("will-redirect", check);
  contents.on("will-frame-navigate", check);
}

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
    // The popup draws its own rounded body and shadow on a clear window.
    transparent: true,
    hasShadow: false,
    backgroundColor: "#00000000",
    title: "Sochen Board",
    webPreferences: WEB_PREFERENCES,
  });
  guard(panel);
  panel.on("blur", () => {
    if (!panel.webContents.isDevToolsOpened()) panel.hide();
  });
  panel.on("hide", () => {
    markAway();
    // Hidden a while, the popup gives its memory back; the next open makes it again.
    clearTimeout(panelIdle);
    panelIdle = setTimeout(() => {
      if (panel && !panel.isDestroyed() && !panel.isVisible()) panel.destroy();
      panel = null;
    }, PANEL_IDLE_MS);
  });
  panel.on("show", () => {
    clearTimeout(panelIdle);
    // A change made while it was hidden was not sent to it.
    syncWindow(panel);
  });
  loadView(panel, "panel");
}

const PANEL_IDLE_MS = 10 * 60_000;
let panelIdle = null;

function markAway() {
  awayFrom = Date.now();
}

/** Open the popup just above the pill, inside the work area. */
function placeAbovePill() {
  const b = pill.getBounds();
  const area = screen.getDisplayMatching(b).workArea;
  const [w, h] = panel.getSize();
  const gap = 8;
  const x = Math.min(Math.max(b.x + b.width - w, area.x + gap), area.x + area.width - w - gap);
  const y = Math.min(Math.max(b.y + b.height - 56 - h, area.y + gap), area.y + area.height - h - gap);
  panel.setPosition(x, y);
}

/** Anchor the popup to the tray icon, inside the work area, whatever edge the taskbar is on. */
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
  if (!awayFrom) return;
  if (Date.now() - awayFrom >= AWAY_MS) {
    sinceLeft = new Date(awayFrom).toISOString();
    const d = digest(journal.since(sinceLeft));
    const happened = d.green + d.red + d.errors + d.queueSent + d.held + d.merged;
    if (happened) away = { ...d, minutes: Math.round((Date.now() - awayFrom) / 60_000) };
  }
  awayFrom = null;
}

function showPanel({ fromPill = false } = {}) {
  noteReturn();
  const place = () => {
    if (fromPill && pill && !pill.isDestroyed() && pill.isVisible()) placeAbovePill();
    else placePanel();
  };
  // The popup is made the first time it opens (and again after it was put away for a while).
  if (!panel || panel.isDestroyed()) {
    createPanel();
    panel.once("ready-to-show", () => {
      place();
      panel.show();
      panel.focus();
    });
    return;
  }
  place();
  // A hidden popup is sent nothing: bring it up to date before it shows.
  syncWindow(panel);
  panel.show();
  panel.focus();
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
  guard(pill);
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
  pill.on("show", () => syncWindow(pill));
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

/** The window a file dialog belongs to: the main window when it shows, else the popup. */
function dialogParent() {
  const live = (w) => (w && !w.isDestroyed() ? w : null);
  return (live(full)?.isVisible() ? full : null) ?? live(panel) ?? live(full) ?? undefined;
}

function togglePanel() {
  if (panel?.isVisible()) panel.hide();
  else showPanel();
}

/** The desktop window. `go` tells the page where to go: `{ route, taskId, runId }`. */
function showFull(go = null) {
  noteReturn();
  if (!full || full.isDestroyed()) {
    const area = screen.getPrimaryDisplay().workArea;
    full = new BrowserWindow({
      width: Math.min(1440, area.width - 40),
      height: Math.min(900, area.height - 40),
      minWidth: 960,
      minHeight: 600,
      show: false,
      frame: false,
      title: "Sochen Board",
      icon: ICON,
      backgroundColor: background(),
      webPreferences: WEB_PREFERENCES,
    });
    guard(full);
    // The person's own presses, from the OS: an MCP App view acts only on one (mcp-apps.mjs Presses).
    full.webContents.on("before-mouse-event", (_event, mouse) => {
      if (mouse.type === "mouseDown") presses.press();
    });
    const sendWindow = () => {
      if (!full.isDestroyed()) full.webContents.send("window", { maximized: full.isMaximized(), focused: full.isFocused() });
    };
    for (const event of ["maximize", "unmaximize", "focus", "blur"]) full.on(event, sendWindow);
    // Hidden or minimized, it is sent nothing: catch up as it comes back.
    for (const event of ["show", "restore"]) full.on(event, () => syncWindow(full));
    // A window that is hidden or minimized shows no tab: they start to sleep.
    for (const event of ["hide", "minimize"]) full.on(event, () => browser?.setWindowShown(false));
    for (const event of ["show", "restore"]) full.on(event, () => browser?.setWindowShown(true));
    full.on("blur", markAway);
    full.on("focus", () => {
      profile?.onFocus();
      noteReturn();
      pushState();
    });
    // Closing the window returns to the tray; Quit is in the tray menu.
    full.on("close", (event) => {
      if (!quitting) {
        event.preventDefault();
        uiState?.flush();
        full.hide();
      }
    });
    loadView(full, "full");
    full.once("ready-to-show", () => {
      full.show();
      if (go) full.webContents.send("go", go);
      setTimeout(noticeAboutUpdates, 1_500);
    });
  } else {
    if (full.isMinimized()) full.restore();
    full.show();
    full.focus();
    if (go) full.webContents.send("go", go);
  }
  panel?.hide();
  pushState();
}

/**
 * The question before a new passkey is added, asked by the main process
 * so the page cannot skip it. Cancel is the default and closing the box
 * counts as Cancel.
 */
async function askAddPasskey() {
  const parent = full && !full.isDestroyed() ? full : null;
  const options = {
    type: "question",
    title: "Passkeys",
    message: "Add a new passkey to Sochen Board?",
    detail: "You just confirmed with a passkey you already use. If you did not mean to add another one, choose Cancel: a new passkey can approve merges and other risky actions here.",
    buttons: ["Add", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
  return response === 0;
}

/**
 * Tell the person, once, that update checks are on, the first time the
 * window shows, with the switch to turn them off right in the box. While
 * first-run setup is open it says so there instead, as its last step; if
 * setup is skipped, this shows as soon as it closes. Nothing is sent
 * before the notice has been shown.
 */
async function noticeAboutUpdates() {
  if (askedAboutUpdates || !updates?.needsNotice() || settings.get().setupDone === false) return;
  askedAboutUpdates = true;
  const parent = full && !full.isDestroyed() ? full : null;
  const manual = updates.view().manual;
  const options = {
    type: "info",
    title: "Updates",
    message: "Sochen Board checks for new versions",
    detail:
      "Once a day it asks GitHub for this project's list of releases (a plain GET; GitHub sees your IP address, as with any download). The request carries no ID and nothing about you or your work. This is the only connection the app makes unless you connect something yourself.\n\n" +
      (manual
        ? "This copy cannot update itself, so it only tells you when a new version is out, with a link to the releases page.\n\n"
        : "A new version downloads in the background, is checked against its published checksum, and you choose Restart to update when it is ready.\n\n") +
      "Security fixes arrive this way, so leaving it on is recommended. You can turn it off here, or later in Settings.",
    buttons: ["OK", "Turn off update checks"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
  if (response === 1) await updates.choose(false);
  else await updates.acknowledge();
}

function openTarget({ taskId, runId, route } = {}) {
  if (taskId) showFull({ route: "task", taskId });
  else if (runId) showFull({ route: "workflows", runId });
  else if (route === "accounts") showFull({ route: "accounts" });
  else showFull({ route: "needs" });
}

// ── Sessions from the person's own terminal ──────────────────────────

function closeTask(id) {
  if (external.get(id)) external.get(id).close();
  else fleet.close(id);
  ci?.forgetTask(id);
}

/** What Claude Code's hook command runs; an AppImage's copy of the script is refreshed first. */
async function hookLaunchNow() {
  const launch = claudeHooks.hookLaunch();
  await claudeHooks.copyScript(launch);
  return launch;
}

/**
 * Listen for Claude Code's hooks while the person has them switched on:
 * a random port and a fresh token each time, published owner-only in
 * ~/.sochen for the hook command (hook-server.mjs).
 */
async function syncHookServer() {
  const want = settings.get().terminalSessions;
  if (!want && hookServer) {
    hookServer.close();
    hookServer = null;
  }
  if (want && !hookServer) {
    try {
      hookServer = await startHookServer({ token: randomBytes(32).toString("hex"), external, log });
      hookError = null;
    } catch (err) {
      hookError = `could not listen (${err.code ?? err.message})`;
      log(`hook server: ${hookError}`);
    }
  }
  pushState();
}

/** Hooks from older versions (an http address with a token) become commands; a moved app is followed. */
async function migrateHooks() {
  if (!settings.get().terminalSessions) return;
  try {
    if (await claudeHooks.refresh(await hookLaunchNow())) log("Claude Code hooks: updated Sochen Board's own entries");
  } catch (err) {
    log(`Claude Code hooks: not updated (${err.message})`);
  }
}

// ── Actions ──────────────────────────────────────────────────────────

function session(id) {
  const s = fleet.get(id) ?? external.get(id);
  if (!s) throw new Error("that task is gone");
  return s;
}

/** A task Sochen Board started itself: Run, the diff and Merge need its folder. */
function ownTask(id) {
  const s = fleet.get(id);
  if (!s) throw new Error(external.get(id) ? "this works for tasks Sochen Board started" : "that task is gone");
  return s;
}

/**
 * Send a prompt now when the agent is free, or line it up behind what it is
 * doing. `waitForLimit`: a prompt the app wrote for the person (CI's
 * failure) waits for the agent's usage limit or cap to reset, and goes
 * first then, rather than being sent into the limit.
 */
function promptOrQueue(id, text, extra = {}, { waitForLimit = false } = {}) {
  const s = session(id);
  const prompt = String(text ?? "").trim();
  if (!prompt) throw new Error("say what the agent should do");
  if (waitForLimit && typeof s.deferForLimit === "function" && s.deferForLimit(prompt)) {
    journal.add({ type: "prompted", id, prompt, waiting: "limit", ...extra });
    return { queued: true, waiting: "limit" };
  }
  if (s.status === "idle" || s.status === "done") {
    s.prompt(prompt);
    journal.add({ type: "prompted", id, prompt, ...extra });
    return { sent: true };
  }
  s.enqueue(prompt);
  return { queued: true };
}

/**
 * Where "Use this one" puts a helper's work (the helper comparison, Crew.tsx): the worktree of the task that
 * started it. Checked here, from the crew's own record: the page only names the two tasks. `worktree` is null
 * when that task works in the person's checkout, and then this is a merge like any other.
 */
function helperTarget(id, into) {
  const s = ownTask(id);
  if (!crew?.owns(String(into), String(id))) throw new Error("that task is not one of this task's helpers");
  const parent = ownTask(String(into));
  if (!s.worktree) throw new Error("this helper worked in the task's own folder, read-only: there is nothing to merge");
  if (["starting", "working", "blocked", "checking"].includes(parent.status)) throw new Error(`wait for "${parent.name}" to finish its turn first: this changes its files`);
  return { parent, worktree: parent.worktree ?? null };
}

/** What a risky action is, for its confirmation: the purpose and what typing it takes. */
function riskyPurpose({ action, id, step, into = null }) {
  if (action === "merge") {
    const s = ownTask(id);
    // Red or unclear tests do not stop a merge, but the confirmation says so before the key or the typed name.
    const warning = mergeWarning(s.snapshot().verified);
    const target = into ? helperTarget(id, into) : null;
    // Its own purpose: a key given for one place a merge lands never confirms the other.
    if (target?.worktree) return { purpose: `merge:${id}:into:${target.parent.id}`, expected: s.name, warning, describe: `Merge "${s.name}" into "${target.parent.name}", the task it helped, as one commit on that task's branch, as ${displayName() ?? "you"}. Your own branch does not change.` };
    return { purpose: `merge:${id}`, expected: s.name, warning, describe: `Merge "${s.name}" into ${basename(repoOf(s))} as one commit, as ${displayName() ?? "you"}.` };
  }
  if (action === "runApprove") {
    const run = orchestrator?.get(id);
    if (!run) throw new Error("that run is gone");
    return { purpose: `run:${id}:${step}`, expected: run.workflow ?? "approve", describe: `Approve "${step}" for "${run.title ?? run.workflow ?? "the run"}"; it then merges into ${basename(run.repo)}, as ${displayName() ?? "you"}.` };
  }
  throw new Error("that action needs no confirmation");
}

/**
 * The CI gate, when the person turned it on for the task's repo: the merge
 * waits for CI to be green on the task's pushed head. Checked here, before
 * the passkey (which it never replaces), and again in merge().
 */
async function ciGateFor(s) {
  if (!ci || !s.worktree) return;
  // The gate commits the worktree's work to compare it with what was pushed: never mid-turn.
  if (["starting", "working", "blocked", "checking"].includes(s.status)) throw new Error("wait for the agent to finish first");
  const g = await ci.gate({ repo: s.worktree.repo, worktree: s.worktree, taskId: s.id, title: s.name });
  if (g.state === "pass") return;
  throw new Error(g.state === "wait" ? `The CI gate is on for this repo: ${g.reason}. Merge once it is green.` : `The CI gate is on for this repo: ${g.reason}.`);
}

/**
 * The files a merge would bring in that steer agents or run code (hooks,
 * package.json scripts, .sochen.json, Makefiles, CI workflows…), from the
 * whole diff of the worktree, for the confirmation before the passkey.
 * The person's hooks still run on the merge; this shows what they will be.
 */
async function mergeCodeFiles(wt) {
  if (!wt?.path || !existsSync(wt.path)) return [];
  const patch = await worktreePatch(wt).catch(() => "");
  const hooksPath = await git(wt.repo, ["config", "--get", "core.hooksPath"]).catch(() => null);
  return mergeFlags(patch, { hooksPath });
}

/**
 * Merge a task, once the person confirmed it. `into` names the task a helper worked for ("Use this one"):
 * its work then lands on that task's branch, not the person's, behind the same confirmation.
 */
async function merge(id, proof, { into = null } = {}) {
  const s = ownTask(id);
  const target = into ? helperTarget(id, into) : null;
  const { purpose, expected } = riskyPurpose({ action: "merge", id, into });
  // The CI gate guards the person's branch. A helper's work going into its task's worktree is not there yet: that task's own merge is gated.
  if (!target?.worktree) await ciGateFor(s);
  passkeys.confirm(proof, purpose, { expected });
  const changes = s.snapshot().changes;
  // The task the work goes into holds still while it lands, then runs its tests again (fleet.mjs holdForTakeIn, tookIn):
  // no prompt reaches it, it cannot be merged, and no other helper's work comes in meanwhile; its old verdict is dropped.
  if (target?.worktree) target.parent.holdForTakeIn();
  let sha;
  try {
    sha = await s.merge(target?.worktree ? { into: target.worktree, title: s.name } : {});
  } catch (err) {
    if (target?.worktree) target.parent.tookIn({ landed: false });
    throw err;
  }
  // The one record of this merge: the session's own "merged" event is not journaled again.
  journal.add({ type: "merged", id, sha, name: s.name, ...(changes ?? {}), confirmedBy: proof.kind === "typed" ? "typed" : "passkey", ...(target?.worktree ? { into: target.parent.id } : {}) });
  if (target) crew?.taken(id, sha);
  fleet.close(id);
  ci?.forgetTask(id);
  // The task it went into has new files its own turns did not make: counted again, and its tests run again.
  if (target?.worktree) target.parent.tookIn().catch((err) => log(`[${target.parent.name}] after taking in a helper's work: ${err.message}`));
  return { sha, ...(target ? { into: target.parent.id } : {}) };
}

function answerRun(runId, step, approve, text = null, proof = null) {
  if (!orchestrator) throw new Error("workflows need the local store, which could not open");
  const run = orchestrator.get(runId);
  if (!run) throw new Error("that run is gone");
  if (approve !== false && leadsToMerge(run, step)) {
    const { purpose, expected } = riskyPurpose({ action: "runApprove", id: runId, step });
    passkeys.confirm(proof, purpose, { expected });
  }
  orchestrator.answer({ runId, step, approve: approve !== false, text: text ?? null });
}

/** Start a task: the person's New task form, or the start they chose from a Slack mention. */
async function startTask({ agent, cwd, prompt, name = null, queue = [], worktree = true, branch = null, model = null, permission = null, attachments = [], source = null, slackAttach = null }) {
  if (!cwd || !existsSync(cwd)) throw new Error("pick a folder that exists");
  let text = String(prompt ?? "").trim();
  if (!text) throw new Error("say what the agent should do");
  if (permission && !PERMISSIONS.has(permission)) throw new Error(`unknown permission mode: ${permission}`);
  const files = (Array.isArray(attachments) ? attachments : []).filter((f) => typeof f === "string" && existsSync(f));
  // Attachments reach the agent as paths it can read itself.
  if (files.length) text += `\n\nAttached files:\n${files.map((f) => `- ${f}`).join("\n")}`;
  // An attached Slack thread (the person ticked it in the preview): added here, not by the page, and the task asks before it edits.
  const shown = text;
  const thread = slackAttach ? slackThreads.textFor(slackAttach) : null;
  if (slackAttach && !thread) throw new Error("that Slack attach has expired; attach the thread again");
  if (thread) text += `\n\n${thread}`;
  await settings.addRepo(cwd);
  const started = await fleet.launchTask({
    agent,
    cwd,
    // A name the person typed is the one teammates may see. A task from an
    // issue is otherwise named for it here (its prompt opens with the note
    // about the issue's text), but that name stays on this computer.
    name: clipName(name) || (sourceOf(source)?.title ? clipName(sourceOf(source).title) : undefined),
    named: Boolean(clipName(name)),
    prompt: text,
    queue,
    worktree,
    branch: worktree && branch ? branch : null,
    model: model || null,
    permission: thread && (permission ?? settings.get().defaultPermission?.[agent]) === "edits" ? "ask" : (permission ?? settings.get().defaultPermission?.[agent] ?? "ask"),
    // The one launch path that is the person's own: New task, and setup's first task.
    by: "person",
  });
  if (thread) slackThreads.bind(started.id, slackAttach);
  journal.add({ type: "started", id: started.id, name: started.name, agent: started.agentLabel, project: started.worktree?.repo ?? cwd, prompt: shown, ...(sourceOf(source) ? { source: sourceOf(source) } : {}) });
  return { session: started };
}

/** One action on a Needs-you item; the item's own description says which apply. */
async function act(key, actionId, { text = null, proof = null, option = null, values = null, fromWindow = false } = {}) {
  const [source, id, step] = String(key).split(":");
  // A teammate's request and anything in the inbox are answered in the window, never from the tray or the pill.
  if ((source === "team" || source === "inbox" || source === "slack" || source === "crew") && !fromWindow) throw new Error("answer this in Sochen Board's window");
  // An approval raised by a turn that carries a Slack message is answered in the window too.
  if (source === "task" && !fromWindow && ["approve", "deny", "answer"].includes(actionId) && inbox?.steered(id)) throw new Error("this turn carries a Slack message: answer it in Sochen Board's window");
  if (source === "task" && !fromWindow && ["approve", "deny", "answer"].includes(actionId) && fleet.get(id)?.marked) throw new Error("this task holds text from a tab you handed over: answer it in Sochen Board's window");
  if (source === "slack") {
    if (actionId === "slackDismiss") return slackMentions?.dismiss(id);
    throw new Error("start it from its own form");
  }
  if (source === "inbox") {
    if (!inbox) throw new Error("that message is gone");
    if (actionId === "inboxApprove") return void (await inbox.approve(id));
    if (actionId === "inboxDrop") return inbox.drop(id);
    if (actionId === "inboxAnswer") return void (await inbox.answer(id, String(text ?? "")));
    // A filled-in form is an answer like a typed one: a message to the task. Nothing in it reaches any other branch of act().
    if (actionId === "inboxForm") {
      if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("fill in the form, then send it");
      return void (await inbox.answerForm(id, values));
    }
    throw new Error(`unknown action ${actionId}`);
  }
  if (source === "crew") {
    // The person's OK for a helper: only their click in the window starts one. An agent has no way to say it.
    const choice = { crewAllow: "once", crewAllowTask: "task", crewDeny: "deny" }[actionId];
    if (!crew || !choice) throw new Error(`unknown action ${actionId}`);
    return crew.decide(id, choice);
  }
  if (source === "browserform") {
    // A form an agent's page wants to send is answered in the window, never from the tray, the pill or a notification.
    if (!fromWindow) throw new Error("answer this in Sochen Board's window");
    if (actionId !== "formSend" && actionId !== "formDeny") throw new Error(`unknown action ${actionId}`);
    if (!agentBrowser?.decide(id, actionId === "formSend")) throw new Error("that form is gone");
    return;
  }
  if (source === "cloudjob") {
    // The one thing the board does here is open Sochen's own page. There is no approve or deny: that is only in the Sochen app.
    if (actionId !== "cloudOpen") throw new Error(`unknown action ${actionId}`);
    if (!(await sochenBrowser?.openApproval(id))) throw new Error("that job is no longer waiting");
    return;
  }
  if (source === "testcmd") {
    // What runs on the person's machine is answered in the window, never from the tray, the pill or a notification.
    if (!fromWindow) throw new Error("answer this in Sochen Board's window");
    if (actionId !== "testcmdRun" && actionId !== "testcmdSkip") throw new Error(`unknown action ${actionId}`);
    const waiting = await testTrust.decide(id, actionId === "testcmdRun" ? "run" : "skip");
    journal.add({ type: "test-command", repo: waiting.repo, decision: actionId === "testcmdRun" ? "run" : "skip" });
    // Turns that waited for this OK get their verdict now.
    await recheckWaiting(fleet, waiting.key, log);
    return;
  }
  if (source === "task") {
    const s = session(id);
    switch (actionId) {
      case "approve":
      case "deny": {
        const p = s.pendingPermission;
        if (!p) throw new Error("that request was already answered");
        s.answerPermission(option ?? (actionId === "approve" ? "allow_once" : "reject_once"));
        journal.add({ type: "answered", from: "app", id });
        return;
      }
      case "answer":
        s.answerPermission(undefined, String(text ?? ""));
        journal.add({ type: "answered", from: "app", id });
        return;
      case "sendNext":
        s.sendNext();
        return;
      case "dropNext":
        s.dequeue(0);
        return;
      case "reply":
        return promptOrQueue(id, text);
      case "merge":
        return merge(id, proof);
      case "seen":
        seen.add(`${id}:${s.turns}`);
        journal.add({ type: "seen", id });
        gate.forget((d) => d.taskId === id);
        return;
      case "close":
        closeTask(id);
        journal.add({ type: "closed", id });
        return;
      default:
        throw new Error(`unknown action ${actionId}`);
    }
  }
  if (source === "run") {
    if (actionId === "runApprove") return answerRun(id, step, true, null, proof);
    if (actionId === "runAnswer") return answerRun(id, step, true, String(text ?? ""));
    if (actionId === "runReject") return answerRun(id, step, false);
    throw new Error(`unknown action ${actionId}`);
  }
  if (source === "team") {
    if (!team) throw new Error("that item is gone");
    if (actionId === "teamAccept") return acceptRequest(id);
    if (actionId === "handoffAccept") throw new Error("pick your copy of the repo and your agent first, in Needs you");
    if (actionId === "teamDecline") return void (await team.answer(id, false));
    if (actionId === "teamSend") return sendBack(id);
    if (actionId === "teamKeep") return team.keep(id);
    throw new Error(`unknown action ${actionId}`);
  }
  if (source === "stored" && actionId === "dismiss") {
    store.appendEvent({ kind: "attention-cleared", taskId: id, payload: {} });
    return;
  }
  throw new Error("that item is gone");
}

// ── Workspace data ───────────────────────────────────────────────────

function thread(id) {
  const live = threads.read(id)?.thread;
  if (live) return { cells: live.cells, plan: live.plan, model: live.model, total: live.total, ...(live.external ? { external: true } : {}) };
  // Not running: what the store kept (prompts and replies).
  const events = store.events({ taskId: id });
  const cells = [];
  for (const e of events) {
    if (e.payload.prompt && ["started", "prompted"].includes(e.kind)) cells.push({ prompt: e.payload.prompt, promptAt: e.ts, parts: [] });
    if (e.kind === "steer" && e.payload.prompt) {
      if (e.payload.how === "after-stop") cells.push({ prompt: e.payload.prompt, promptAt: e.ts, parts: [], steer: "after-stop" });
      else cells.at(-1)?.parts.push({ kind: "steer", text: e.payload.prompt, at: e.ts });
    }
    if (e.kind === "steer-returned") for (const text of e.payload.prompts ?? []) markUnsent(cells, text);
    if (e.kind === "card" && e.payload.card) placeCard(cells, () => cells.at(-1) ?? cells[cells.push({ prompt: "(session resumed)", promptAt: e.ts, parts: [] }) - 1], e.payload.card, e.ts);
    if (e.kind === "turn" && e.payload.reply && cells.length) cells.at(-1).parts.push({ kind: "text", text: e.payload.reply, at: e.ts });
  }
  return { cells, plan: null, model: null, total: cells.length, stored: true };
}

/** A live task's cells as the thread feed reads them (thread-feed.mjs); null when it is not live. */
function threadSource(id) {
  const s = fleet.get(id);
  if (s) return { cells: s.builder.cells, base: s.earlier?.cells ?? 0, plan: s.builder.plan ?? null, model: s.builder.model ?? null, cwd: s.cwd };
  const ext = external.get(id);
  if (ext) {
    const snap = ext.snapshot();
    return { cells: snap.lastPrompt ? [{ prompt: snap.lastPrompt, parts: snap.lastReply ? [{ kind: "text", text: snap.lastReply }] : [] }] : [], plan: null, model: null, external: true };
  }
  return null;
}

const threads = new ThreadFeed({ source: threadSource, window: 40 });
const threadWindows = new Map(); // webContents id → { contents, timer, dirty }

/**
 * A task's output moved: the window following it is sent what changed, at
 * most every 16 ms while it has the focus and every 80 ms otherwise, and
 * nothing while it is hidden (it catches up as it shows).
 */
function threadChanged(id) {
  for (const [key, w] of threadWindows) {
    if (w.timer || threads.following(key) !== id) continue;
    const win = BrowserWindow.fromWebContents(w.contents);
    w.timer = setTimeout(() => flushThread(key), win?.isFocused() ? 16 : 80);
  }
}

function flushThread(key) {
  const w = threadWindows.get(key);
  if (!w) return;
  w.timer = null;
  if (w.contents.isDestroyed()) return;
  if (!onScreen(BrowserWindow.fromWebContents(w.contents))) {
    w.dirty = true;
    return;
  }
  w.dirty = false;
  const msg = threads.next(key);
  if (msg) w.contents.send("thread", msg);
}

async function diffOf(id) {
  const s = fleet.get(id);
  if (!s) throw new Error(external.get(id) ? "the diff shows for tasks Sochen Board started" : "that task is not running now");
  const diff = await taskDiff({ cwd: s.cwd, worktree: s.worktree });
  if (!diff) throw new Error("this folder is not a git repo");
  return diff;
}

function timelineFor(zoom) {
  const sessions = liveSessions();
  const since = new Date(Date.now() - 36 * 3_600_000).toISOString();
  const events = new Map();
  let done = [];
  try {
    for (const s of sessions) events.set(s.id, store.events({ taskId: s.id, since }));
    done = journal.events
      .filter((e) => e.type === "turn" && e.at >= since && !sessions.some((s) => s.id === e.id))
      .map((e) => ({ taskId: e.id, name: e.name ?? "task", at: e.at, verdict: e.verdict ?? null }));
  } catch {
    // no store: rows still draw their live turn
  }
  const mates = teammates();
  return buildTimeline({ sessions, events, done, zoom, now: Date.now(), sinceLeft, teammates: mates, overlaps: radar(sessions, mates) });
}

/** Ctrl K: your move, where you were just now, the same project, and search. */
function switcher({ text = "", current = null } = {}) {
  const sessions = liveSessions();
  const runs = runList();
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const task = (s) => ({ id: s.id, title: s.name, agent: s.agentLabel, project: repoOf(s), state: s.attention.reason, tier: s.attention.tier, live: true, ...(s.step ? { step: stepLine(s.step) } : {}) });
  const stored = (t) => ({ id: t.id, title: t.title, agent: t.agent, project: t.project, state: t.status, tier: 3, live: false });
  const query = String(text).trim();
  if (query) {
    const runs = runIds();
    const hits = store.search(query, { limit: 20, mark: ["\u0001", "\u0002"] })
      .filter((h) => !runs.has(h.task.id))
      .map((h) => ({ ...(byId.has(h.task.id) ? task(byId.get(h.task.id)) : stored(h.task)), field: h.field, snippet: h.snippet }));
    const mates = teammateSwitchItems(teammates(), query);
    return { groups: [{ id: "search", label: "Matches", items: hits }, { id: "team", label: "Your team", items: mates }].filter((g) => g.items.length || g.id === "search") };
  }
  const yours = [
    ...sessions.filter((s) => s.attention.tier <= 1).map(task),
    ...runs.filter((r) => r.waiting.length).map((r) => ({ id: r.id, run: true, title: r.title ?? r.workflow ?? "workflow", agent: "Workflow", project: r.repo, state: r.waiting[0].ask, step: `${r.waiting[0].step} in ${r.workflow ?? "a workflow"}`, tier: 0, live: true })),
  ];
  const recent = uiState.recent(current, 6).map((r) => byId.get(r.taskId) ? { ...task(byId.get(r.taskId)), visitedAt: r.visitedAt } : null).filter(Boolean);
  const cur = byId.get(current);
  const project = cur ? repoOf(cur) : null;
  let same = [];
  if (project) {
    same = sessions.filter((s) => s.id !== current && repoOf(s) === project).map(task);
    try {
      same.push(...store.listTasks({ project, limit: 8 }).filter((t) => !byId.has(t.id)).map(stored));
    } catch {
      // no store
    }
  }
  const taken = new Set();
  const unique = (items) => items.filter((i) => !taken.has(i.id) && taken.add(i.id));
  return {
    groups: [
      { id: "yours", label: "Your move", items: unique(yours) },
      { id: "recent", label: "You were just in", items: unique(recent) },
      { id: "same", label: project ? `Same project: ${basename(project)}` : "Same project", items: unique(same) },
      { id: "team", label: "Your team", items: teammateSwitchItems(teammates()) },
    ].filter((g) => g.items.length),
  };
}

function leftOffFor(id) {
  const live = liveSessions().find((s) => s.id === id) ?? null;
  let events = [];
  let task = null;
  try {
    events = store.events({ taskId: id });
    task = store.listTasks({ limit: 500 }).find((t) => t.id === id) ?? null;
  } catch {
    // no store
  }
  const ui = uiState.get(id);
  const visit = (() => {
    try {
      return store.taskUi(id)?.visitedAt ?? null;
    } catch {
      return null;
    }
  })();
  return { ...leftOff({ events, visitedAt: visit, live, task }), restore: ui, title: live?.name ?? task?.title ?? "task" };
}

/** What the New task form shows about a folder before it starts. */
async function inspectRepo(path) {
  if (!path || !existsSync(path)) throw new Error("pick a folder that exists");
  const root = await repoRoot(path);
  const branch = root ? await git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => null) : null;
  const test = await testCommandFor(root ?? path);
  let workflows = [];
  let errors = [];
  if (orchestrator) {
    const loaded = await orchestrator.loadRepo(root ?? path).catch(() => ({ workflows: [], errors: [] }));
    workflows = loaded.workflows.map(({ id, name, version, description, inputs }) => ({ id, name, version, description, inputs }));
    errors = loaded.errors.map(formatError);
  }
  return { repo: root, branch, test, workflows, errors };
}

// ── IPC ──────────────────────────────────────────────────────────────

/**
 * A fire-and-forget message from a page (quit, close, resize...). The same
 * rule as handle(): only the app's own pages may send one. A refusal is
 * logged once per channel and dropped.
 */
const refusedChannels = new Set();
function listen(channel, fn) {
  ipcMain.on(channel, (event, ...args) => {
    if (!onOrigin(event.senderFrame?.url, pageOrigin())) {
      if (!refusedChannels.has(channel)) {
        refusedChannels.add(channel);
        log(`refused a "${channel}" message from outside the app's pages`);
      }
      return;
    }
    fn(event, ...args);
  });
}

/**
 * Each handler answers { ok, ...result } or { error } so the page can say why.
 * A read pushes nothing: a page that asks for the timeline on each state it
 * is sent would otherwise keep the app busy forever.
 */
function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    // Only the app's own pages may call in.
    if (!onOrigin(event.senderFrame?.url, pageOrigin())) return { error: "refused" };
    // Sochen Cloud opens a shell on the person's computer and spends their credits. Its channels answer the
    // main window's own top-level page only: not a sub-frame (the terminal screen shares the page's address
    // but is a different frame), and not another app window. The address alone says nothing about which frame asks.
    if ((channel.startsWith("cloud:") || channel.startsWith("handover:") || channel.startsWith("mcpApp:")) && !(event.senderFrame && event.senderFrame === event.sender.mainFrame && full && !full.isDestroyed() && event.sender === full.webContents)) return { error: "refused" };
    try {
      const result = await fn(...args);
      return { ok: true, ...(result ?? {}) };
    } catch (err) {
      return { error: String(err?.message ?? err) };
    }
  });
}

/** A handler that changes what the windows show: they are sent the state after it succeeds. */
function mutation(channel, fn) {
  handle(channel, async (...args) => {
    const result = await fn(...args);
    pushState();
    return result;
  });
}

function applySettings() {
  const s = settings.get();
  fleet.defaults.settingSources = s.useMySettings ? null : "project,local";
  fleet.defaults.codexModel = s.codexModel || null;
  // Started at login, the app waits in the tray instead of opening its window.
  // Linux trays keep the menu they were given: its ticks (pill, notifications) follow Settings only when rebuilt.
  if (tray && process.platform === "linux") tray.setContextMenu(trayMenu());
  if (appliedLogin !== Boolean(s.openAtLogin)) {
    appliedLogin = Boolean(s.openAtLogin);
    // On Windows the registry value is named after the app's id; the uninstaller removes it by that name.
    applyLoginItem(appliedLogin, { support: loginItem, electronLogin: (o) => app.setLoginItemSettings({ ...o, name: APP_ID }), log });
  }
  globalShortcut.unregisterAll();
  if (s.shortcut) {
    try {
      globalShortcut.register(s.shortcut, () => togglePanel());
    } catch (err) {
      log(`shortcut ${s.shortcut} not available: ${err.message}`);
    }
  }
  syncHandoverShortcut();
}

/** While a tab is handed over, one global chord is Stop: it works whichever window has focus, and nothing a page does can swallow it. */
const HANDOVER_STOP_KEY = "CommandOrControl+Alt+Shift+S";
let handoverLive = false;
function syncHandoverShortcut() {
  try {
    globalShortcut.unregister(HANDOVER_STOP_KEY);
  } catch {
    // not registered
  }
  if (!handoverLive) return;
  try {
    if (!globalShortcut.register(HANDOVER_STOP_KEY, () => void agentBrowser?.handover?.stopAll())) log("handover: the Stop shortcut is taken by another program; the Stop button and Esc in the tab still work");
  } catch (err) {
    log(`handover: the Stop shortcut is not available: ${err.message}`);
  }
}

/** Yama's ptrace_scope now, or null when the kernel has none (which counts as 0). */
function ptraceScopeNow() {
  try {
    return parsePtraceScope(readFileSync("/proc/sys/kernel/yama/ptrace_scope", "utf8"));
  } catch {
    return null;
  }
}

/**
 * Whether the person is here: their window shown, and the computer neither locked nor idle for `idleMs`. Electron's
 * `lock-screen` event does not exist on Linux, so the lock and the idle time come from the system's own idle state
 * (powerMonitor.getSystemIdleState and getSystemIdleTime), which a desktop session reports through its screensaver
 * or session service; where the desktop reports nothing ("unknown", as some Wayland sessions do) only the window and the
 * handover's own timers are left. `pause` says the handover should pause, not just wait.
 */
let screenLocked = false;
function presenceNow({ idleMs = 5 * 60_000 } = {}) {
  const windowShown = Boolean(full && !full.isDestroyed() && full.isVisible() && !full.isMinimized());
  let idleState = "unknown";
  let idleSeconds = null;
  try {
    idleState = powerMonitor.getSystemIdleState(Math.max(1, Math.round(idleMs / 1000)));
    idleSeconds = powerMonitor.getSystemIdleTime();
  } catch {
    // no idle state on this desktop: the window and the handover's own timers are what is left
  }
  return presenceVerdict({ windowShown, locked: screenLocked, idleState, idleSeconds, idleMs });
}

const PERMISSIONS = new Set(["read-only", "ask", "edits"]);

/** A task's name from a longer line: one line, at most 120 characters. */
const clipName = (text) => {
  const line = String(text ?? "").split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
};

/** Where a task or run came from, as the page sends it: plain short text only. */
function sourceOf(source) {
  if (!source || typeof source !== "object") return null;
  const text = (v, max) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
  const out = { service: text(source.service, 40), ref: text(source.ref, 200), url: text(source.url, 2_000), title: text(source.title, 300) };
  return out.service && out.ref ? out : null;
}

function registerIpc() {
  ipcMain.handle("state:get", (event) => (onOrigin(event.senderFrame?.url, pageOrigin()) ? snapshot() : null));
  // A window says what it draws (slices.mjs) and gets all of it; from then on, only what changed.
  ipcMain.handle("state:subscribe", (event, view) => {
    if (!onOrigin(event.senderFrame?.url, pageOrigin())) return null;
    const contents = event.sender;
    const names = viewSlices(view);
    if (!slices.subscribed(contents.id)) contents.once("destroyed", () => slices.forget(contents.id));
    slices.subscribe(contents.id, names);
    slices.update(sliceValues(names));
    return slices.take(contents.id);
  });
  // A task's thread: all of it once, then only what changed ("thread" messages, thread-feed.mjs).
  ipcMain.handle("thread:open", (event, id) => {
    if (!onOrigin(event.senderFrame?.url, pageOrigin())) return { error: "refused" };
    try {
      const contents = event.sender;
      const key = contents.id;
      const live = threads.open(key, String(id));
      if (live) {
        if (!threadWindows.has(key)) {
          threadWindows.set(key, { contents, timer: null, dirty: false });
          contents.once("destroyed", () => {
            clearTimeout(threadWindows.get(key)?.timer);
            threadWindows.delete(key);
            threads.close(key);
          });
        }
        return { ok: true, thread: live };
      }
      // Not running: what the store kept, once.
      const kept = thread(String(id));
      return { ok: true, thread: { id: String(id), seq: 0, offset: 0, cells: kept.cells, total: kept.total, plan: null, model: null, stored: true } };
    } catch (err) {
      return { error: String(err?.message ?? err) };
    }
  });
  ipcMain.handle("thread:close", (event, id) => {
    const key = event.sender.id;
    if (threads.following(key) === id) threads.close(key);
    return { ok: true };
  });
  // Needs you past the top the windows are sent.
  handle("needs:all", () => ({ needs: needsNow(liveSessions(), runList()) }));
  mutation("task:start", (spec) => startTask(spec));
  mutation("task:answer", (id, optionId, text) => {
    session(id).answerPermission(optionId, text);
    journal.add({ type: "answered", from: "app", id });
  });
  mutation("digest:dismiss", () => {
    away = null;
  });
  mutation("digest:clear", () => gate.clear());
  // The person typing in a task is them stepping in: its inbox auto budgets start again.
  const stepIn = (id) => inbox?.personActed(String(id));
  mutation("task:prompt", async (id, text, { slackAttach = null } = {}) => {
    stepIn(id);
    if (!slackAttach) return promptOrQueue(id, text);
    // An attached Slack thread goes only to an agent that is free, held to asking for this one turn.
    const thread = slackThreads.textFor(slackAttach);
    if (!thread) throw new Error("that Slack attach has expired; attach the thread again");
    if (!String(text ?? "").trim()) throw new Error("say what the agent should do");
    await ownTask(id).holdAsk();
    const typed = String(text).trim();
    const sent = promptOrQueue(id, `${typed}\n\n${thread}`, { prompt: typed });
    slackThreads.bind(id, slackAttach);
    return sent;
  });
  mutation("task:comment", (id, { path, line, text, code = "" } = {}) => {
    const words = String(text ?? "").trim();
    if (!words) throw new Error("write the comment first");
    const where = `${path}${line ? `:${line}` : ""}`;
    const quoted = code ? `\n\n\`\`\`\n${String(code).slice(0, 2000)}\n\`\`\`` : "";
    return promptOrQueue(id, `A comment on ${where}:${quoted}\n\n${words}`, { comment: { path, line, text: words } });
  });
  mutation("task:enqueue", (id, text) => (stepIn(id), session(id).enqueue(text)));
  // Into the running turn, or stop it and send next; the fleet's "steer" event journals it.
  mutation("task:steer", (id, text, how) => (stepIn(id), ownTask(id).steer(text, { how: how === "stop" ? "stop" : "now", by: "person" })));
  mutation("task:dequeue", (id, index) => session(id).dequeue(index));
  mutation("task:editQueued", (id, index, text) => ownTask(id).editQueued(index, text));
  mutation("task:moveQueued", (id, from, to) => ownTask(id).moveQueued(from, to));
  mutation("task:sendNext", (id) => (stepIn(id), session(id).sendNext()));
  mutation("task:cancel", async (id) => {
    session(id).cancel();
    await crew?.parentEnded(String(id), "cancel");
  });
  mutation("task:close", (id) => {
    closeTask(id);
    journal.add({ type: "closed", id });
  });
  mutation("task:seen", (id, turns) => {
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
  mutation("task:run", (id) => ownTask(id).startRun());
  mutation("task:stopRun", (id) => ownTask(id).stopRun());
  // Only the task's own local server opens, and only over http to this machine.
  handle("task:openPreview", (id) => {
    const url = ownTask(id).devRun?.url;
    if (!url || !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(url)) throw new Error("this task's server is not running");
    return shell.openExternal(url);
  });
  mutation("task:merge", (id, proof, options) => merge(id, proof, { into: options?.into ? String(options.into) : null }));
  mutation("task:discard", async (id) => {
    const s = ownTask(id);
    // Its helpers go first, worktrees and all, as discarding a task does.
    await crew?.parentEnded(String(id), "discard");
    await s.discard();
    fleet.close(id);
    journal.add({ type: "discarded", id });
  });
  // ── CI of pushed work (ci.mjs) ──
  const needCi = () => {
    if (!ci) throw new Error("CI needs the local store, which could not open");
    return ci;
  };
  const pushable = (id) => {
    const s = ownTask(String(id));
    return { id: s.id, name: s.name, status: s.status, worktree: s.worktree, repo: s.snapshot().repo };
  };
  // The first push to a repo answers { confirm }: the page asks the person, then calls again with true.
  mutation("task:push", (id, confirmed) => needCi().push(pushable(id), { confirmed: confirmed === true }));
  mutation("task:openPr", (id) => needCi().openPullRequest(pushable(id)));
  handle("ci:task", async (id) => ({ ci: await needCi().taskView(pushable(id)) }));
  handle("ci:repo", async (repo) => {
    const known = settings.get().repos.find((r) => r.path === String(repo));
    if (!known) throw new Error("that is not one of your repos");
    return { ci: await needCi().latestRuns(known.path) };
  });
  mutation("ci:refresh", (id, sha) => needCi().watcher.refresh(`${String(id)}@${String(sha)}`).then(() => ({})));
  // The person's click: the failing step's log goes to the agent as its next prompt, the person driving it.
  mutation("ci:sendFailure", (id, sha, jobId) => (stepIn(String(id)), needCi().sendFailure(pushable(id), { sha: String(sha), jobId: Number(jobId) })));
  mutation("ci:gate", (repo, on) => {
    const known = settings.get().repos.find((r) => r.path === String(repo));
    if (!known) throw new Error("that is not one of your repos");
    return needCi().setGate(known.path, on === true);
  });
  // A CI page in the browser: only the provider's own run, job, commit and pull request pages.
  handle("ci:openLink", (url) => {
    if (!needCi().linkOk(url)) throw new Error("that is not a CI page Sochen Board opens");
    return shell.openExternal(String(url));
  });
  // Switch agent: the preview reads and writes nothing; only the confirmed switch (and the one-line fix) change anything.
  handle("task:switchPreview", async (id, spec) => ({ preview: await agentSwitch.preview(String(id), spec ?? {}) }));
  mutation("task:switch", (id, spec) => (stepIn(id), agentSwitch.switchTo(String(id), spec ?? {})));
  mutation("task:switchDismiss", (id, agent) => agentSwitch.dismiss(String(id), String(agent)));
  mutation("task:steeringApply", (id) => agentSwitch.applySteering(String(id)));
  handle("task:thread", (id) => thread(id));
  handle("task:diff", (id) => diffOf(id));
  // One file's diff to the clipboard, worked out here: the diff on screen is only the rows in view.
  handle("task:copyFileDiff", async (id, path) => {
    const file = (await diffOf(id)).files.find((f) => f.path === String(path));
    if (!file) throw new Error("that file is no longer in the diff");
    clipboard.writeText(fileDiffText(file));
  });
  handle("confirm:begin", async (request) => {
    // Handing a tab over, and arming it: what the sheet says is worked out here, from the tab as it is now, and the key is bound to it.
    if (request?.action === "handoverStart" || request?.action === "handoverArm") {
      if (!agentBrowser?.handover) throw new Error("tab handover is not available");
      const d = request.action === "handoverStart" ? agentBrowser.handover.startDescribe(String(request.id ?? ""), String(request.url ?? "")) : await agentBrowser.handover.armDescribe(String(request.id ?? ""));
      return { ...passkeys.begin(d.purpose), expected: d.expected, describe: d.describe, warning: null, files: [], filesWarning: null };
    }
    // A merge the CI gate holds is refused before any passkey is asked for (a helper's work going into its task's worktree is not gated: merge()).
    if (request?.action === "merge" && !(request.into && helperTarget(request.id, request.into).worktree)) await ciGateFor(ownTask(request.id));
    const { purpose, expected, describe, warning = null } = riskyPurpose(request ?? {});
    // What in the change runs code or steers agents, said before the key or the typed name.
    const wt = request?.action === "merge" ? ownTask(request.id).worktree : request?.action === "runApprove" ? orchestrator?.run(request.id)?.worktree : null;
    const files = (await mergeCodeFiles(wt)).slice(0, 50);
    return { ...passkeys.begin(purpose), expected, describe, warning, files, filesWarning: mergeCodeWarning(files) };
  });
  // Adding another passkey (Settings): an assertion from a registered key first.
  handle("passkey:addBegin", () => ({ ...passkeys.beginAdd(), expected: "", describe: "Add a passkey or security key on this computer." }));
  mutation("passkey:add", async (proof) => {
    const result = await passkeys.add(proof);
    if (result.next) return { next: { ...result.next, expected: "", describe: "Now use the new passkey or security key to add it." } };
    return result;
  });
  // Which window asks is known here, not told by the page: only the main window may answer teammates and the inbox.
  ipcMain.handle("needs:act", async (event, key, actionId, payload) => {
    if (!onOrigin(event.senderFrame?.url, pageOrigin())) return { error: "refused" };
    try {
      const fromWindow = Boolean(full && !full.isDestroyed() && event.sender === full.webContents);
      // A question about a handed-over tab is answered from the main window's own top-level page, as the handover channels are.
      if (String(key).startsWith("crew:") && event.senderFrame !== event.sender.mainFrame) return { error: "refused" };
      if (String(key).startsWith("browserform:") && event.senderFrame !== event.sender.mainFrame) return { error: "refused" };
      const result = await act(key, actionId, { ...(payload ?? {}), fromWindow });
      pushState();
      return { ok: true, ...(result ?? {}) };
    } catch (err) {
      return { error: String(err?.message ?? err) };
    }
  });
  handle("timeline", (zoom) => ({ timeline: timelineFor(["1h", "today", "since"].includes(zoom) ? zoom : "today") }));
  handle("switcher", (request) => switcher(request ?? {}));
  handle("switcher:leftOff", (id) => ({ card: leftOffFor(id) }));
  handle("ui:enter", (id) => ({ state: uiState.enter(id) }));
  handle("ui:set", (id, patch) => ({ state: uiState.set(id, patch) }));
  handle("ui:last", (current) => {
    const live = new Set([...fleet.list(), ...external.list()].map((s) => s.id));
    return { taskId: uiState.lastTask(current, (id) => live.has(id)) };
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
  // A first workflow for a repo with none: shown first, written only into a repo the person added.
  handle("workflows:example", () => exampleWorkflow());
  mutation("workflows:addExample", async (repo) => {
    if (!settings.get().repos.some((r) => r.path === repo)) throw new Error("add the repo first");
    const { file } = await writeExampleWorkflow(String(repo), orchestrator ? { agents: orchestrator.agents } : {});
    factoryHost?.reload();
    return { file };
  });
  mutation("run:start", ({ repo, workflow, inputs = {}, source = null } = {}) => {
    if (!orchestrator) throw new Error("workflows need the local store, which could not open");
    return { runId: orchestrator.startRun({ repo, workflow, inputs, source: sourceOf(source) }) };
  });
  // Integrations: tokens come in once, on connect, and never go back out.
  const needIntegrations = () => {
    if (!integrations) throw new Error("integrations are not available");
    return integrations;
  };
  handle("integrations:list", () => ({ integrations: needIntegrations().list(), keyring: needIntegrations().keyring(), fields: needIntegrations().fields }));
  mutation("integrations:connect", async (id, { token, values } = {}) => ({ integration: await needIntegrations().connect(String(id), { token, values }) }));
  mutation("integrations:test", async (id) => ({ integration: await needIntegrations().test(String(id)) }));
  mutation("integrations:disconnect", async (id) => ({ integration: await needIntegrations().disconnect(String(id)) }));
  mutation("integrations:configure", async (id, patch) => ({ integration: await needIntegrations().configure(String(id), patch ?? {}) }));
  handle("integrations:sendTest", (id) => needIntegrations().sendTest(String(id)));
  handle("integrations:browse", async (id, source, params) => ({ items: await needIntegrations().browse(String(id), String(source), params ?? {}) }));
  handle("integrations:item", (id, source, ref) => needIntegrations().item(String(id), String(source), String(ref)));
  // Slack threads: a preview of a pasted link, the person's ticks, and the result posted back. Each from a click.
  handle("slack:preview", async (link) => ({ preview: await slackThreads.preview(link) }));
  handle("slack:confirm", (previewId, ticked) => slackThreads.confirm(previewId, ticked));
  handle("slack:task", (id) => ({ slack: slackThreads.taskView(String(id), fleet.get(String(id))?.snapshot() ?? null) }));
  mutation("slack:postResult", async (id) => slackThreads.postResult(String(id), ownTask(String(id)).snapshot()));
  mutation("slack:postSummary", (id, text) => slackThreads.postSummary(String(id), text));
  mutation("slack:auto", (id, on) => slackThreads.setAuto(String(id), Boolean(on)));
  // Slack mentions: the listener, its app-level token, the offers to start a task, the owner's own Slack id and a task's status message.
  const mentionSettings = () => settings.get().slackMentions ?? { listen: false, link: null };
  const slackAppView = () => {
    const bot = integrations.list().find((i) => i.id === "slack");
    return {
      keyring: integrations.keyring(),
      hasToken: integrations.slackApp.has(),
      listen: mentionSettings().listen === true,
      bot: Boolean(bot?.connected && bot.values?.mode === "bot"),
      socket: slackSocket.state(),
      link: slackMentions.link(),
    };
  };
  handle("slack:app", () => ({ app: slackAppView() }));
  mutation("slack:app:token", async (token) => {
    await integrations.slackApp.connect(token);
    // A replaced token is a new socket (the old one is closed with the old token's rotation in Slack).
    if (mentionSettings().listen === true) {
      slackSocket.stop();
      slackSocket.start();
    }
    return { app: slackAppView() };
  });
  mutation("slack:app:listen", async (on) => {
    if (on === true && !integrations.slackApp.has()) throw new Error("add the app-level token first");
    await settings.set({ slackMentions: { ...mentionSettings(), listen: on === true } });
    if (on === true) slackSocket.start();
    else slackSocket.stop();
    return { app: slackAppView() };
  });
  mutation("slack:app:remove", async () => {
    slackSocket.stop();
    await integrations.slackApp.disconnect();
    await settings.set({ slackMentions: { ...mentionSettings(), listen: false } });
    return { app: slackAppView() };
  });
  // Sochen Cloud: connect (the person's click opens their browser), credits, the computer, and the terminal pane.
  // The pane's bytes come back as "cloud-terminal" events, after the filter; tokens and the install key never leave cloud.mjs.
  const inCloud = () => {
    if (!cloud?.enabled()) throw new Error("Sochen Cloud isn't part of this build");
    return cloud;
  };
  handle("cloud:view", () => ({ cloud: cloud?.view() ?? { enabled: false, connected: false, keyring: { ok: true, reason: null }, terminal: { open: false } } }));
  mutation("cloud:connect", async () => {
    await inCloud().connect();
    return { cloud: cloud.view() };
  });
  mutation("cloud:profile:sync", async () => {
    inCloud();
    const result = await profile.sync();
    return { result, cloud: cloud.view() };
  });
  mutation("cloud:disconnect", async () => {
    await inCloud().disconnect();
    return { cloud: cloud.view() };
  });
  handle("cloud:credits", async () => ({ credits: await inCloud().credits() }));
  handle("cloud:computer", async () => ({ computer: await inCloud().computer() }));
  mutation("cloud:start", async () => ({ computer: await inCloud().startComputer() }));
  mutation("cloud:stop", async () => ({ computer: await inCloud().stopComputer() }));
  handle("cloud:terminal:open", async (mode, cols, rows) => ({ terminal: await inCloud().openTerminal({ mode: mode === "control" ? "control" : "view", cols, rows }) }));
  handle("cloud:terminal:input", (data) => ({ sent: inCloud().terminalInput(data) }));
  handle("cloud:terminal:resize", (cols, rows) => ({ sent: inCloud().terminalResize(cols, rows) }));
  handle("cloud:terminal:close", () => {
    inCloud().closeTerminal("closed");
    return {};
  });
  // A link in a card an agent showed (Cards.tsx): https only, its full address shown and the person's yes first, then their own browser.
  // The address is checked again here, whatever the page sends.
  handle("card:openLink", (url) => openAgentLink(url, "A link in a card an agent showed"));
  // An MCP App view's ui/open-link, after the person clicked in the view (McpApp.tsx): the same confirmation.
  handle("mcpApp:openLink", (url, focusedAt) => {
    if (!presses.take(focusedAt)) throw new Error("a link opens only from the person's click in the view");
    return openAgentLink(url, "A link in an app view in a task's thread");
  });
  // A tool call's MCP App view (mcp-apps.mjs): what the frame loads, and the call's input and result as the builder holds them.
  handle("mcpApp:open", async (taskId, toolId) => {
    if (!mcpApps) throw new Error("app views are not available");
    const s = ownTask(String(taskId));
    let call = null;
    for (let i = s.builder.cells.length - 1; i >= 0 && !call; i--) call = s.builder.cells[i].parts.find((p) => p.kind === "tool" && p.tool?.id === String(toolId))?.tool ?? null;
    if (!call) throw new Error("that tool call is not in this task's thread");
    return mcpApps.open(s.id, call);
  });
  handle("mcpApp:call", async (view, name, args, focusedAt) => {
    if (!mcpApps) throw new Error("app views are not available");
    if (!presses.take(focusedAt)) throw new Error("a tool is called only from the person's click in the view");
    return { result: await mcpApps.call(String(view), String(name ?? ""), args) };
  });
  handle("mcpApp:close", (view) => void mcpApps?.close(String(view)));
  async function openAgentLink(url, message) {
    const href = safeLink(url);
    if (!href) throw new Error("only https addresses open");
    const target = new URL(href);
    const answer = await dialog.showMessageBox(full && !full.isDestroyed() ? full : undefined, {
      type: "question",
      buttons: ["Open in my browser", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      title: "Open this link?",
      message,
      detail: `The site is:\n\n${target.host}\n\nThe full address is:\n\n${target.href}\n\nAn agent wrote it, so only open it if you expect it.`,
    });
    if (answer.response === 0) await shell.openExternal(target.href);
    return { opened: answer.response === 0 };
  }
  // A link in the terminal: its full address is shown and the person says yes, then it opens in their own browser (never in the app).
  handle("cloud:openLink", async (url) => {
    let target;
    try {
      target = new URL(String(url));
    } catch {
      throw new Error("not an address");
    }
    if ((target.protocol !== "https:" && target.protocol !== "http:") || target.href.length > 2000) throw new Error("only web addresses open");
    // https://github.com@evil.example/ shows "github.com" and goes to evil.example: an address with a user part never opens.
    if (target.username || target.password) throw new Error("addresses with a user name or password don't open");
    const answer = await dialog.showMessageBox(full && !full.isDestroyed() ? full : undefined, {
      type: "question",
      buttons: ["Open in my browser", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      title: "Open this link?",
      message: "A link in your cloud terminal",
      detail: `The site is:\n\n${target.host}\n\nThe full address is:\n\n${target.href}\n\nIt came from a program on your Sochen computer, so only open it if you expect it.`,
    });
    if (answer.response === 0) await shell.openExternal(target.href);
    return { opened: answer.response === 0 };
  });
  // An offer to start a task, as the form shows it: the thread, the repos, and the agents that may be started from Slack.
  handle("slack:offer", (id) => ({
    offer: slackMentions.offer(String(id)),
    repos: settings.get().repos.filter((r) => existsSync(r.path)).map((r) => ({ path: r.path, name: basename(r.path) })),
    agents: catalog().filter((a) => a.available && !a.assistant).map((a) => ({ id: a.id, label: a.label, use: a.use, permissions: startPermissions(a.id, (a.permissions ?? []).map((p) => p.id ?? p)) })).filter((a) => a.permissions.length),
    defaultAgent: settings.get().defaultAgent ?? null,
  }));
  // Only the main window's click starts a task from Slack, as with a handoff.
  ipcMain.handle("slack:offer:start", async (event, input = {}) => {
    if (!onOrigin(event.senderFrame?.url, pageOrigin()) || !full || full.isDestroyed() || event.sender !== full.webContents) return { error: "start it in Sochen Board's window" };
    try {
      const { id, repo, agent, prompt, permission = null, ticked = [] } = input ?? {};
      if (!repo || !settings.get().repos.some((x) => x.path === repo)) throw new Error("pick one of your repos");
      const info = catalog().find((a) => a.id === agent && a.available && !a.assistant);
      if (!info) throw new Error("pick one of your agents that is set up");
      const held = startRules(agent, permission);
      if (!startPermissions(agent, (info.permissions ?? []).map((p) => p.id ?? p)).includes(held)) throw new Error(`${info.label} cannot run in ${held} mode`);
      const attach = slackMentions.claim(String(id), ticked);
      const { session } = await startTask({ agent, cwd: repo, prompt, permission: held, slackAttach: attach.attachId });
      slackMentions.dismiss(String(id));
      pushState();
      return { ok: true, taskId: session.id };
    } catch (err) {
      return { error: String(err?.message ?? err) };
    }
  });
  mutation("slack:check", (id) => slackMentions.check(String(id)));
  mutation("slack:link:begin", (userId) => slackMentions.beginLink(userId));
  mutation("slack:link:confirm", (code) => slackMentions.confirmLink(code));
  mutation("slack:link:clear", () => slackMentions.clearLink());
  handle("slack:status", (id) => ({ status: slackStatus.view(String(id)) }));
  mutation("slack:status:set", (id, on) => slackStatus.setOn(String(id), on === true));
  mutation("run:answer", (runId, step, approve, text, proof) => answerRun(runId, step, approve, text, proof));
  mutation("run:cancel", (runId) => orchestrator?.cancel(runId));
  mutation("run:retry", (runId) => orchestrator?.retry(runId));
  handle("run:checkpoints", (runId) => ({ checkpoints: orchestrator?.checkpoints(runId) ?? [] }));
  mutation("run:rollback", async (runId, step, seq) => {
    if (!orchestrator) throw new Error("workflows need the local store, which could not open");
    const { restored } = await orchestrator.rollback(runId, step, { seq: Number.isInteger(seq) ? seq : null });
    return { restored };
  });
  mutation("repo:pick", async () => {
    const pick = await dialog.showOpenDialog(dialogParent(), { title: "Add a repo", properties: ["openDirectory"] });
    if (pick.canceled || !pick.filePaths[0]) return { picked: null };
    // Tasks get their own git worktrees, so only a git repo is added; a folder inside one adds the repo.
    gitInfo = await gitVersion();
    if (!gitInfo.installed) throw new Error(GIT_MISSING);
    const root = await repoRoot(pick.filePaths[0]).catch((err) => {
      if (err.code === "GIT_MISSING") throw err;
      return null;
    });
    if (!root) throw new Error(`${basename(pick.filePaths[0])} is not a git repository. Pick a folder with a .git in it, or run git init there and make a first commit.`);
    if (!(await hasCommits(root))) throw new Error(`${basename(root)} has no commits yet. Make a first commit there (tasks branch from it), then add it.`);
    await settings.addRepo(root);
    factoryHost?.reload();
    return { picked: root };
  });
  // Factories: pausing, resuming and taking work in and out of the queue change only the
  // factory's own records; a factory's merges still wait for a person in Needs you.
  const needFactories = () => {
    if (!factoryHost) throw new Error("factories need the local store, which could not open");
    return factoryHost;
  };
  mutation("factory:pause", (id) => needFactories().factories.pause(Number(id)));
  mutation("factory:resume", (id) => needFactories().factories.resume(Number(id)));
  mutation("factory:add", (id, work = {}) => needFactories().factories.add(Number(id), { title: String(work.title ?? ""), task: String(work.task ?? "") }));
  mutation("factory:dismiss", (itemId) => needFactories().factories.dismiss(Number(itemId)));
  mutation("factory:requeue", (itemId) => needFactories().factories.requeue(Number(itemId)));
  mutation("factory:check", () => needFactories().check());
  mutation("factory:reload", () => needFactories().reload());
  mutation("factory:create", (repo, spec) => needFactories().create(String(repo ?? ""), spec ?? {}));
  handle("repo:inspect", (path) => inspectRepo(path));
  handle("files:pick", async () => {
    const pick = await dialog.showOpenDialog(dialogParent(), { properties: ["openFile", "multiSelections"] });
    return { files: pick.canceled ? [] : pick.filePaths };
  });
  mutation("settings:set", async (input = {}) => {
    // Hooks are switched only through hooks:enable / hooks:disable, after the person has seen the plan.
    // Integrations change only through their own calls, which guard their tokens.
    // Updates change only through updates:choose.
    // The CI gate and the yes to pushing change only through ci:gate and a push's own confirmation.
    // The approved test commands change only through the Needs-you answer (test-trust.mjs).
    // The browser's settings change only through browser:settings, which checks each value.
    // Slack mentions change only through the slack:* calls, which check the token and the person's code.
    const { hookToken, hookPort, terminalSessions, integrations: _ignored, slackMentions: _mentions, checkForUpdates, updateNoticeSeen: _noticed, lastUpdateCheck, ciGate: _gate, pushRepos: _pushes, cloud: _cloud, browser: _browser, agentBrowser: _agentBrowser, testApprovals: _approvals, ...patch } = input;
    if ("displayName" in patch) patch.displayName = String(patch.displayName ?? "").trim().slice(0, 60) || null;
    if ("setupDone" in patch) patch.setupDone = patch.setupDone === true;
    if ("useSochenName" in patch) patch.useSochenName = patch.useSochenName !== false;
    if ("contextServerPath" in patch) patch.contextServerPath = String(patch.contextServerPath ?? "").trim() || null;
    if ("contextHelp" in patch) patch.contextHelp = patch.contextHelp === true;
    if ("apiKeyAgents" in patch) patch.apiKeyAgents = cleanApiKeyAgents(patch.apiKeyAgents);
    if ("limitCaps" in patch) patch.limitCaps = cleanCaps(patch.limitCaps);
    const { contextServerPath: contextPath, contextHelp: contextOn } = settings.get();
    await settings.set(patch);
    const contextChanged =
      ("contextServerPath" in patch && patch.contextServerPath !== contextPath) || ("contextHelp" in patch && patch.contextHelp !== contextOn);
    if (contextChanged) await contextHelp?.reset();
    if ("apiKeyAgents" in patch) agents = catalog();
    applySettings();
    if ("pill" in patch) syncPill();
    if (patch.setupDone === true) setTimeout(noticeAboutUpdates, 500);
  });
  // ── Plans and limits ──
  // Resume now: the person says this agent may go again after a limit it reported.
  mutation("limits:resume", async (agent) => {
    if (typeof agent !== "string" || !agent) throw new Error("which agent?");
    const sent = fleet.resumeAgent(agent);
    orchestrator?.limitsChanged();
    factoryHost?.nudge();
    return { sent };
  });
  // A soft cap: automation on `agent` waits at `pct`% of a window the agent reports; null clears it.
  mutation("limits:cap", async ({ agent, window, pct = null } = {}) => {
    if (typeof agent !== "string" || !agent || typeof window !== "string" || !/^[a-z_]{1,40}$/.test(window)) throw new Error("which agent and window?");
    if (pct !== null && !(Number.isInteger(pct) && pct >= 1 && pct <= 100)) throw new Error("a cap is a whole percent from 1 to 100");
    await settings.set({ limitCaps: withCap(settings.get().limitCaps, agent, window, pct) });
    fleet.limits.check();
    orchestrator?.limitsChanged();
    factoryHost?.nudge();
  });
  // ── Team ──
  const inTeam = () => {
    if (!team?.data.team) throw new Error("you are not in a team");
    return team;
  };
  mutation("team:create", async ({ server, teamName, name } = {}) => {
    await team.create({ server, teamName, name });
  });
  mutation("team:join", async ({ code, name } = {}) => {
    await team.join({ code, name });
  });
  mutation("team:name", (name) => team.setName(name));
  // ── Updates ──
  mutation("updates:choose", (on) => updates.choose(on === true).then(() => ({})));
  mutation("updates:check", () => updates.checkNow());
  mutation("updates:restart", () => updates.restart());
  // Linux without a keyring: the person may choose a fixed key, after being told what that means,
  // on the Team or the Integrations page. One choice for both: team keys and integration tokens.
  mutation("team:usePlainVault", async () => {
    if (process.platform !== "linux") throw new Error("only Linux needs this");
    await settings.set({ teamPlainVault: true });
    safeStorage.setUsePlainTextEncryption?.(true);
  });
  mutation("team:invite", () => inTeam().invite());
  mutation("team:revokeInvite", (id) => inTeam().revokeInvite(String(id)));
  mutation("team:leave", () => inTeam().leave());
  mutation("team:remove", (key) => inTeam().remove(String(key)));
  mutation("team:dismiss", (id) => inTeam().dismiss(String(id)));
  mutation("team:clearNotice", () => {
    team.data.notice = null;
    team.persist();
  });
  // Sharing is per repo; a repo is shared only after the person turns it on here.
  mutation("team:share", async (repo, on) => {
    const list = (settings.get().teamSharedRepos ?? []).filter((p) => p.toLowerCase() !== String(repo).toLowerCase());
    if (on) {
      if (!settings.get().repos.some((r) => r.path === repo)) throw new Error("add the repo first");
      list.push(repo);
    }
    await settings.set({ teamSharedRepos: list });
  });
  // A review by a teammate: the task's diff is the one item sent, and only to them.
  mutation("team:requestReview", async (taskId, { to, note = "" } = {}) => {
    const s = ownTask(taskId);
    if (!s.worktree) throw new Error("a review needs a task with its own worktree");
    const patch = await worktreePatch(s.worktree);
    if (!patch) throw new Error("this task has changed nothing yet");
    const tag = tagFor(s.worktree.repo);
    const task = shareTask(s.snapshot(), { owner: team.data.name ?? displayName() ?? "a teammate", tag });
    await inTeam().requestReview({ to: String(to), task, patch, note });
  });
  // Borrow an agent: a prompt the person writes for one teammate, who decides whether to run it.
  mutation("team:requestRun", async ({ to, repo, prompt, title = "", note = "" } = {}) => {
    if (!repo || !settings.get().repos.some((r) => r.path === repo)) throw new Error("pick one of your repos");
    let tag = tagFor(repo);
    if (!tag) {
      const identity = await git(repo, ["remote", "get-url", "origin"]).then((url) => normalizeRemote(url) || `path:${repo}`, () => `path:${repo}`);
      tag = repoTag(team.data.team?.id ?? "", identity);
    }
    await inTeam().requestRun({ to: String(to), title, prompt, repo: basename(repo), repoTag: tag, note });
  });
  // Hand a task off: a draft to look at first, then only the ticked parts, sealed to one teammate.
  handle("handoff:draft", async (taskId) => ({ draft: await handoffDraft(String(taskId)) }));
  mutation("handoff:send", (taskId, input) => handoffSend(String(taskId), input ?? {}));
  handle("handoff:get", (id) => handoffDetails(String(id)));
  // Accepting a teammate's handoff starts an agent: from the main window only, never the tray or a notification.
  ipcMain.handle("handoff:accept", async (event, id, input) => {
    if (!onOrigin(event.senderFrame?.url, pageOrigin()) || !full || full.isDestroyed() || event.sender !== full.webContents) return { error: "accept it in Sochen Board's window" };
    try {
      const result = await acceptHandoff(String(id), input ?? {});
      pushState();
      return { ok: true, ...(result ?? {}) };
    } catch (err) {
      return { error: String(err?.message ?? err) };
    }
  });
  // The inbox: the person writes as themselves; agents write through the MCP server, as their task.
  const needInbox = () => {
    if (!inbox) throw new Error("the inbox needs the local store, which could not open");
    return inbox;
  };
  mutation("inbox:send", async ({ to, text } = {}) => ({ message: await needInbox().send({ from: { kind: "person" }, to: String(to ?? ""), text: String(text ?? "") }) }));
  mutation("inbox:read", (thread) => needInbox().markRead(String(thread)));
  mutation("inbox:auto", (taskId, on) => needInbox().setAuto(String(taskId), on === true));
  // A patch a teammate sent back is saved only where the person chooses.
  handle("team:savePatch", async (id) => {
    const r = inTeam().request(String(id));
    if (!r?.result?.patch) throw new Error("there is no patch on that request");
    const pick = await dialog.showSaveDialog(dialogParent(), { defaultPath: `${(r.result.branch ?? r.title).replace(/[^\w.-]+/g, "-").slice(0, 60)}.patch` });
    if (pick.canceled || !pick.filePath) return { saved: null };
    await writeFile(pick.filePath, r.result.patch);
    return { saved: pick.filePath };
  });
  handle("team:copyResult", (id) => {
    const r = inTeam().request(String(id));
    if (!r?.result) throw new Error("nothing came back yet");
    clipboard.writeText(r.result.patch || r.result.text || "");
  });
  // A second agent on this computer reviews a finished task, read-only, in the task's own worktree.
  mutation("task:review", async (taskId, agent) => {
    const s = ownTask(taskId);
    if (!s.worktree) throw new Error("a review needs a task with its own worktree");
    const refusal = reviewRefusal(catalog(), agent, s.agent);
    if (refusal) throw new Error(refusal);
    const info = catalog().find((a) => a.id === agent);
    const modes = info.permissions.map((m) => m.id);
    const prompt = localReviewPrompt({ name: s.name, base: s.worktree.base });
    const started = await fleet.launch({ agent, cwd: s.cwd, name: `Review: ${s.name}`, prompt, permission: modes.includes("read-only") ? "read-only" : "ask", by: "review" });
    journal.add({ type: "started", id: started.id, name: started.name, agent: started.agentLabel, project: s.worktree.repo, prompt });
    return { taskId: started.id };
  });
  mutation("agents:refresh", () => {
    agents = catalog();
    editors = installedEditors();
  });
  handle("agents:describe", async () => ({ agents: await describeAgents(fleetAgentCatalog(process.env, agentPolicy), { policy: agentPolicy }) }));
  // An agent's install or sign-in docs, in the browser: only the registry's own pages, by agent id.
  handle("agents:openDocs", (id, which) => {
    const entry = agentEntry(String(id));
    const url = which === "signIn" ? entry?.signIn.docs : entry?.install.docs;
    if (!url || !url.startsWith("https://")) throw new Error("no docs for that agent");
    return shell.openExternal(url);
  });
  // The project's releases page, in the browser: one fixed address.
  handle("app:openReleases", () => shell.openExternal(RELEASES_URL));
  // The in-app browser. The page draws its tab strip, address bar and prompts; main owns the tabs.
  handle("browser:state", () => ({ view: browserView() }));
  handle("browser:open", () => ({ view: { ...browser.ensureTab(), agent: agentBrowser.view() } }));
  handle("browser:do", (spec) => browser.act(spec));
  handle("browser:bounds", (rect) => browser.setBounds(rect));
  handle("browser:answer", (spec) => browser.answer(spec?.id, spec?.choice));
  handle("browser:settings", (patch) => browser.saveSettings(patch));
  // The tabs agents drive: the person stops or resumes a task's browsing, closes a tab, says where the watched tab goes, and sets the switches and the list of sites that are off.
  handle("agentbrowser:do", (spec) => agentBrowser.act(spec));
  handle("agentbrowser:bounds", (rect) => agentBrowser.setBounds(rect));
  // What the browser handed one task's agent (sizes and places, never page words): shown on the task.
  // Handed-over tabs: each of these answers the main window's own top-level page only (see handle()).
  mutation("handover:start", ({ taskId, url, proof } = {}) => agentBrowser.handover.start({ taskId: String(taskId ?? ""), url: String(url ?? "") }, proof));
  mutation("handover:arm", ({ id, proof } = {}) => agentBrowser.handover.arm(String(id ?? ""), proof));
  mutation("handover:do", (spec) => agentBrowser.handover.act(spec));
  handle("handover:record", (taskId) => ({ record: agentBrowser.handover.record(String(taskId ?? "")) }));
  handle("agentbrowser:record", (taskId) => ({ record: agentBrowser.record(String(taskId ?? "")) }));
  handle("agentbrowser:settings", (patch) => agentBrowser.saveSettings(patch));
  handle("browser:history", () => ({ history: browser.history() }));
  // Where to get Git, in the browser: one fixed page.
  handle("git:openInstall", () => shell.openExternal(GIT_INSTALL_URL));
  handle("copy", (text) => clipboard.writeText(String(text ?? "").slice(0, 10_000)));
  // The third-party notices the build wrote (scripts/notices.mjs), in the system's text viewer.
  handle("app:openLicences", async () => {
    // Packaged, next to the program (extraFiles); from source, where the renderer build wrote it.
    const file = app.isPackaged ? join(dirname(process.execPath), "THIRD-PARTY-NOTICES.txt") : join(ROOT, "dist", "renderer", "THIRD-PARTY-NOTICES.txt");
    if (!existsSync(file)) throw new Error(app.isPackaged ? "The licence notices are missing from this copy." : "No notices yet: build the renderer first.");
    const failed = await shell.openPath(file);
    if (failed) throw new Error(failed);
    return {};
  });
  handle("hooks:plan", () => ({ plan: claudeHooks.plan(claudeHooks.hookLaunch()) }));
  mutation("hooks:enable", async () => {
    await claudeHooks.install(await hookLaunchNow());
    await settings.set({ terminalSessions: true });
    await syncHookServer();
  });
  mutation("hooks:disable", async () => {
    await claudeHooks.uninstall();
    await settings.set({ terminalSessions: false });
    await syncHookServer();
  });
  listen("panel:height", (_event, height) => {
    if (!panel || panel.isDestroyed()) return;
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const h = Math.max(200, Math.min(Math.round(height), area.height - 16));
    const [, current] = panel.getContentSize();
    if (Math.abs(current - h) < 2) return;
    panel.setContentSize(PANEL_WIDTH, h);
    if (panel.isVisible()) placePanel();
  });
  listen("view:full", (_event, go) => showFull(go && typeof go === "object" ? go : null));
  listen("view:panel", () => showPanel({ fromPill: true }));
  // The pointer is on the pill: take clicks; off it: let them through again.
  listen("pill:expand", (_event, open) => {
    if (pill && !pill.isDestroyed()) pill.setIgnoreMouseEvents(!open, { forward: true });
  });
  listen("view:hidePanel", () => panel?.hide());
  listen("window:minimize", () => full?.minimize());
  listen("window:maximize", () => {
    if (!full) return;
    if (full.isMaximized()) full.unmaximize();
    else full.maximize();
  });
  listen("window:close", () => full?.close());
  listen("app:quit", () => app.quit());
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
    const none = () => [];
    return {
      appendEvent() {
        throw new Error("the store is not open");
      },
      events: none,
      listTasks: none,
      needsYou: none,
      search: none,
      recentTaskUi: none,
      passkeys: none,
      taskUi: () => null,
      wasNotified: () => false,
      sql: () => ({ all: none, get: () => undefined }),
      close() {},
    };
  }
}

/** What the journal keeps of agents' plan limits, read back at start. */
const LIMIT_ENTRIES = new Set(["plan-usage", "limit-hit", "limit-cleared"]);

/**
 * Plans and limits (plan-limits.mjs in the engine): the person's caps, what
 * the agents reported before this start (from the journal, which keeps
 * what they report from now on), notices when a limit is hit or resets,
 * and steps and stations looking again when the limits change.
 */
function watchPlanLimits() {
  const limits = fleet.limits;
  limits.caps = () => cleanCaps(settings.get().limitCaps);
  const since = new Date(Date.now() - 8 * 86_400_000).toISOString();
  limits.restore(journal.since(since).filter((e) => LIMIT_ENTRIES.has(e.type)));
  limits.on("record", (entry) => journal.add(entry));
  limits.on("hit", (agent, hit) => {
    notifier?.limit(limitItemOf({ type: "hit", agent, label: limits.label(agent), resetsAt: hit.resetsAt, at: hit.at, when: (t) => whenText(t) }));
  });
  limits.on("reset", (agent, was) => {
    if (was?.kind === "limit") notifier?.limit(limitItemOf({ type: "reset", agent, label: limits.label(agent), resetsAt: was.until ?? null, at: new Date().toISOString() }));
    orchestrator?.limitsChanged();
    factoryHost?.nudge();
  });
  limits.on("change", () => pushState());
}

/**
 * Workflow runs: their agent steps are sessions in the fleet, so they
 * show on the board and ask for permissions like any task. They start and
 * resume only on mains power when the setting says so, and the computer
 * stays awake only while one is working.
 */
/** Where Electron reports it (not on Linux), a locked screen or a suspend pauses a handover's reads; presenceNow's idle state covers the rest. */
function watchScreenLock() {
  for (const name of ["lock-screen", "suspend"]) powerMonitor.on(name, () => {
    screenLocked = true;
    for (const h of agentBrowser?.handover?.handovers() ?? []) if (h.state === "armed") agentBrowser.handover.pause(h, "the screen was locked or the computer slept");
  });
  for (const name of ["unlock-screen", "resume"]) powerMonitor.on(name, () => {
    screenLocked = false;
  });
}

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
    testTrust,
    // A workflow's `notify` posts, through the services the person connected.
    notifier: integrations?.notifier() ?? null,
    // The CI gate before a merge step, when the person turned it on for the repo (ci.mjs).
    ciGate: (o) => (ci ? ci.forWorkflow(o) : Promise.resolve({ state: "pass" })),
    canStart: () => !(onBattery && settings.get().pauseRunsOnBattery),
    policyOf: agentPolicy,
    // A step whose agent reported a usage limit (or is over the person's cap) waits for the reset.
    planLimits: fleet.limits,
    log,
  });
  orchestrator.on("change", () => {
    factoryHost?.nudge();
    keepAwake.sync(orchestrator.busyRuns() > 0);
    for (const run of runList()) {
      for (const w of run.waiting) {
        const attempt = run.steps.find((s) => s.name === w.step)?.attempt?.id ?? 0;
        notifier?.run(run, { ...w, attempt }, { risky: leadsToMerge(run, w.step) });
      }
    }
    pushState();
  });
  try {
    orchestrator.start();
  } catch (err) {
    log(`workflows: ${err.message}`);
    orchestrator = null;
    return;
  }
  // Factories: each repo's .sochen/factory.yaml, fed by the services connected in Integrations.
  factoryHost = createFactoryHost({
    orchestrator,
    integrations,
    repos: () => settings.get().repos.map((r) => r.path),
    liveTaskIds: () => fleet.list().filter((s) => !workflowRunner.owns(s.id)).map((s) => s.id),
    onChange: () => pushState(),
    log,
  });
  factoryHost.start().catch((err) => log(`factories: ${err.message}`));
}

/** Every request the windows make goes to the app's own pages, a task's local server, or nowhere. */
/** The updater's own network session, locked to GitHub's release hosts the first time it is used. */
let guardedUpdaterSession = null;
function updaterSession() {
  if (!guardedUpdaterSession) {
    guardedUpdaterSession = electronSession.fromPartition(UPDATER_PARTITION, { cache: false });
    guardUpdaterSession(guardedUpdaterSession, { log });
  }
  return guardedUpdaterSession;
}

/**
 * For copies that cannot update themselves: one GET of the releases page's
 * "latest" address, which GitHub answers with a redirect to the newest
 * release's tag. Not followed: the tag in the address is the answer.
 */
function latestReleaseVersion() {
  return new Promise((resolve, reject) => {
    const request = net.request({ method: "GET", url: `${RELEASES_URL}/latest`, session: updaterSession(), redirect: "manual", useSessionCookies: false });
    const timer = setTimeout(() => request.abort(), 20_000);
    const finish = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    request.on("redirect", (_status, _method, url) => {
      request.abort();
      finish(versionFromReleaseUrl(url));
    });
    request.on("response", (res) => {
      res.on("data", () => {});
      res.on("end", () => finish(null));
    });
    request.on("abort", () => finish(null));
    request.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    request.end();
  });
}

function lockNetwork(ses) {
  const own = () => pageOrigin();
  const allowed = (url) =>
    onOrigin(url, own()) ||
    /^(data|blob|devtools):/.test(url) ||
    // A task's dev server, for the Preview tab: loopback only.
    /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(url) ||
    /^wss?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(url);
  ses.webRequest.onBeforeRequest((details, callback) => {
    // An MCP App view's frame loads its own document and nothing else (its CSP says so too: mcp-apps.mjs).
    if (appViews) {
      let from = "";
      try {
        from = details.frame?.url ?? "";
      } catch {
        // the frame is gone
      }
      if (appViews.owns(from) && !(details.resourceType === "subFrame" && appViews.owns(details.url))) {
        log(`blocked a request from an app view to ${details.url.slice(0, 80)}`);
        return callback({ cancel: true });
      }
    }
    const ok = allowed(details.url);
    if (!ok) log(`blocked a request to ${details.url.slice(0, 80)}`);
    callback({ cancel: !ok });
  });
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = { ...details.requestHeaders };
    if (pages && details.url.startsWith(`${pages.origin}/`)) headers[TOKEN_HEADER] = PAGE_TOKEN;
    callback({ requestHeaders: headers });
  });
}

/** What the browser's page draws: the person's tabs, and beside them the tabs agents are driving. */
function browserView() {
  return { ...browser.view(), agent: agentBrowser.view() };
}

/** Ports the board itself listens on: the browser refuses every one of them (browser-session.mjs). */
function boardPorts() {
  const ports = [pages?.port, relayPort, contextHelp?.port(), hookServer?.address?.()?.port, appViews?.port];
  for (const url of [inboxMcp?.url, DEV_URL]) {
    try {
      if (url) ports.push(Number(new URL(url).port));
    } catch {
      // no address yet
    }
  }
  return ports.filter((p) => Number.isInteger(p) && p > 0);
}

// A packaged copy never starts with a debugging port or inspector open.
const refusedSwitch = app.isPackaged ? debugSwitchIn((name) => app.commandLine.hasSwitch(name)) : null;

if (refusedSwitch) {
  console.error(`[sochen] refusing to start: --${refusedSwitch} is a debugging switch, and a packaged copy does not run with one.`);
  app.exit(1);
} else if (process.argv.includes("--remove-claude-hooks")) {
  // Run by the Windows uninstaller before the files go (and by hand on
  // Linux, see docs/guide/install.md): take Sochen Board's hooks out of
  // Claude Code's settings, if it added them, and exit. No window, no lock.
  claudeHooks.removeInstalled().then(
    (removed) => log(removed ? "Claude Code hooks: removed Sochen Board's entries" : "Claude Code hooks: none of Sochen Board's to remove"),
    (err) => log(`Claude Code hooks: ${err.message}`),
  ).finally(() => app.exit(0));
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId(APP_ID);
  // A graphics driver that crashes or flickers: the person can turn drawing with it off (Settings).
  if (!hardwareAccelerationOn(join(app.getPath("userData"), "settings.json"))) app.disableHardwareAcceleration();
  // No spellchecker. On Windows and Linux, Chromium downloads its
  // dictionaries from Google as soon as a session starts, and this app
  // makes no outbound connections; the download address points at this
  // machine as well, in case anything asks for one anyway.
  app.on("session-created", (created) => {
    created.setSpellCheckerEnabled(false);
    created.setSpellCheckerDictionaryDownloadURL("http://127.0.0.1:9/");
    created.setSpellCheckerLanguages([]);
  });
  // Chromium's own errands, off, so the browser's session makes only the requests a page or the
  // person causes (docs/guide/browser.md has the list this was checked against): no background
  // updates or lists, no reports of failed loads, no <a ping> beacons, no clock queries.
  for (const name of ["disable-background-networking", "disable-domain-reliability", "no-pings"]) app.commandLine.appendSwitch(name);
  app.commandLine.appendSwitch("disable-features", "NetworkTimeServiceQuerying,Reporting,NetworkErrorLogging");
  app.on("second-instance", () => showFull());
  // Every WebContents, whatever opened it, starts under the same deny-by-default rules.
  app.on("web-contents-created", (_event, contents) => guardAllContents(contents));

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    // Names are looked up by the computer's own resolver only; Chromium would otherwise try a
    // DNS-over-HTTPS service of its choice when the computer's resolver is a known provider.
    app.configureHostResolver({ secureDnsMode: "off" });
    // Behind a company proxy (HTTPS_PROXY), integrations and the team relay
    // go through it from the start; requests to this computer never do.
    useEnvProxy({ env: process.env, log });
    // Started from the desktop menu, the app lacks the PATH the person's
    // shell sets up (nvm, volta, ~/.local/bin...): read it once, in the
    // background, before agents are looked for. Never on Windows.
    const loginPath = adoptLoginPath({ env: process.env, platform: process.platform }).then(
      ({ added }) => added.length && log(`PATH: ${added.length} folder(s) from the login shell`),
      () => {},
    );
    const ses = electronSession.defaultSession;
    // The pages need no camera, microphone, location or anything else.
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    if (!DEV_URL) pages = await servePages({ root: join(ROOT, "dist", "renderer"), token: PAGE_TOKEN });
    lockNetwork(ses);

    await mkdir(app.getPath("userData"), { recursive: true });
    gitInfo = await gitVersion();
    if (!gitInfo.installed) log("git: not found on PATH; tasks need it");
    settings = new Settings(join(app.getPath("userData"), "settings.json"));
    await settings.load();
    testTrust = new TestTrust({
      read: () => settings.get().testApprovals,
      write: (testApprovals) => settings.set({ testApprovals }),
      onChange: () => pushState(),
    });
    store = openLocalStore(join(app.getPath("userData"), "board.db"));
    journal = await new Journal(store, { log }).load();
    // A journal kept as JSON lines comes in once, then is set aside.
    await journal.importJsonl(join(app.getPath("userData"), "journal.jsonl")).catch((err) => log(`journal import: ${err.message}`));
    uiState = new TaskUiState({ store });
    passkeys = new Passkeys({ store, rpId: "localhost", originOk: (origin) => origin === pageOrigin(), user: USER, askAdd: askAddPasskey });
    gate = new NotificationGate({
      wasNotified: (key) => store.wasNotified(key),
      record: (key) => store.appendEvent({ kind: "notified", payload: { key } }),
      getSettings: () => settings.get(),
    });

    // Connected services. Their tokens are encrypted with the system's keyring.
    // Linux without a keyring: the fixed key, only once the person chose it (Team or Integrations page).
    if (process.platform === "linux" && settings.get().teamPlainVault) safeStorage.setUsePlainTextEncryption?.(true);
    const secrets = await new SecretBox({ file: join(app.getPath("userData"), "integrations.secrets.json"), safeStorage, plainChosen: () => settings.get().teamPlainVault === true }).load();
    integrations = createIntegrations({
      secrets,
      getConfig: () => settings.get().integrations ?? {},
      setConfig: (next) => settings.set({ integrations: next }),
      store: typeof store.transaction === "function" ? store : null,
      // From source only: fake services on this machine, for UI checks (never in a packaged app).
      bases: app.isPackaged ? {} : localBases(process.env.SOCHEN_SERVICE_BASES),
      log,
    });
    slackThreads = createSlackThreads({ integrations: () => integrations.slackThreads(), journal, store, log });
    // @mentions of the Slack app over Socket Mode. Off until the person adds the app-level token and turns it on;
    // nothing runs from a mention without their click, and nothing is kept for when the board is closed.
    slackMentions = createSlackMentions({
      threads: slackThreads,
      api: () => integrations.slackThreads(),
      inbox: () => inbox,
      liveIds: () => [...fleet.sessions.keys()],
      settings,
      notify: (offer) => notifier?.team({ key: `slack:${offer.id}`, kind: "team", yourMove: true, taskId: null, project: null, title: "A Slack mention wants to start a task", body: "Open Needs you to look at the thread." }),
      log,
    });
    slackStatus = createSlackStatus({ threads: slackThreads, api: () => integrations.slackThreads(), journal, store, link: () => settings.get().slackMentions?.link ?? null, log });
    slackSocket = createSlackSocket({
      open: () => integrations.slackApp.socketUrl(),
      onMention: (m) => slackMentions.onMention(m).finally(pushState),
      onEdit: (edit) => slackMentions.onEdit(edit),
      onChange: () => pushState(),
      log,
    });
    if (settings.get().slackMentions?.listen === true && integrations.slackApp.has()) slackSocket.start();
    // Sochen Cloud (cloud.mjs): hidden unless this build carries a client id, and silent until the person clicks Connect.
    cloud = createCloud({
      secrets,
      config: cloudConfig({ pkg: JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")), env: process.env, packaged: app.isPackaged }),
      onConnection: (on) => profile?.connection(on),
      getState: () => settings.get().cloud ?? {},
      setState: (next) => settings.set({ cloud: { ...(settings.get().cloud ?? {}), ...next } }),
      openExternal: (url) => shell.openExternal(url),
      onTerminal: (event) => {
        if (full && !full.isDestroyed()) full.webContents.send("cloud-terminal", event);
      },
      log,
    });
    profile = createProfile({
      fetchMe: () => cloud.profile(),
      connected: signedInToSochen,
      read: () => settings.get().cloud?.profile ?? null,
      write: (next) => settings.set({ cloud: { ...(settings.get().cloud ?? {}), profile: next } }),
      onChange: () => pushState(),
      log,
    });
    profile.start();
    // CI of pushed task branches: read with the GitHub connection's token, pushed with the person's own git.
    ci = createCi({
      settings,
      client: () => integrations?.ciClient("github") ?? null,
      commitWork: commitTaskWork,
      unpushedCount,
      pushBranch,
      remoteUrl,
      record: (event) => journal.add(event),
      pushesOf: (id) => store.events({ taskId: id }).filter((e) => e.kind === "pushed" || e.kind === "pushed-pr").map((e) => ({ ...e.payload, at: e.ts })),
      notify: (item) => notifier?.ci(item),
      // While the agent waits for a usage limit, a failure sent to it waits too, and goes first after the reset.
      prompt: (id, text) => promptOrQueue(id, text, { from: "ci" }, { waitForLimit: true }),
      // Nothing is read while the window is away and no agent is working.
      idle: () => !onScreen(full) && !fleet.list().some((s) => ["starting", "working", "checking", "blocked"].includes(s.status)),
      changed: () => pushState(),
      log,
    });
    // Teams: secrets in a safeStorage-encrypted file; nothing connects until the person creates or joins one.
    // Updates: on by default, but nothing loads or connects until the first-run notice has been shown, and never once the person said no.
    const install = updateSupport({ packaged: app.isPackaged, platform: process.platform, env: process.env, execPath: process.execPath, productName: app.getName() });
    loginItem = loginItemSupport({ packaged: app.isPackaged, platform: process.platform, support: install });
    updates = createUpdates({
      settings,
      support: install,
      load: async () => {
        updaterSession();
        const { default: updater } = await import("electron-updater");
        return updater.autoUpdater;
      },
      latest: latestReleaseVersion,
      currentVersion: app.getVersion(),
      onChange: (view) => {
        // Linux trays keep the menu they were given; give them one with (or without) Restart to update.
        const hasItem = view.status === "ready" || view.status === "available";
        if (tray && process.platform === "linux" && hasItem !== trayHasRestart) {
          trayHasRestart = hasItem;
          tray.setContextMenu(trayMenu());
        }
        pushState();
      },
      log,
    });
    team = new Team({ vault: createVault({ file: join(app.getPath("userData"), "team.bin"), safe: safeStorage }), log });
    await team.load();
    team.on("change", () => pushState());

    fleet = new Fleet({ log, defaults: { verify: true, testTrust }, policy: agentPolicy });
    // The tabs agents drive on their own: one in-memory session per task, tools served by the inbox's MCP server.
    browserSessions = createBrowserSessions({ defaultSession: electronSession.defaultSession });
    agentBrowser = createAgentBrowser({
      electron: { WebContentsView, session: electronSession, webContents: webContentsApi },
      sessions: browserSessions,
      getWindow: () => (full && !full.isDestroyed() ? full : null),
      getSettings: () => settings.get().agentBrowser,
      saveSettings: (next) => settings.set({ agentBrowser: next }),
      getBrowserSettings: () => settings.get().browser,
      boardPorts,
      // Who a task is, and where its own dev server is: the one address on this computer an agent's page may reach.
      taskInfo: (id) => {
        const s = fleet.get(id);
        return s ? { name: s.name, agent: s.agentLabel ?? null, run: { url: s.devRun?.url ?? null, port: s.devRun?.port ?? s.ports?.base ?? null } } : null;
      },
      // A task that read a tab the person handed over is marked (the engine's session says so): its own tabs ask for every navigation and typed text.
      isMarked: (id) => Boolean(fleet.get(id)?.marked),
      // A tab the person hands to one task: the rules live in handover.mjs; what is the computer's (keys, kernel, window, who started the task) is read here, in main.
      handover: {
        platform: process.platform,
        taskFacts: (id) => {
          const s = fleet.get(id);
          const facts = inboxMcp?.facts(id);
          return s ? { agent: s.agent, permission: s.permission, by: facts?.by ?? "other", cwd: s.cwd, repo: s.worktree?.repo ?? null, settingSources: s.launchWith?.settingSources ?? null } : null;
        },
        confirm: (proof, purpose, opts) => passkeys.confirm(proof, purpose, opts),
        keyCount: () => passkeys.registered().length,
        // The task is marked from the first arming until it ends (the engine keeps it; it cannot be unset).
        mark: (id, why) => fleet.get(id)?.mark(why),
        liveSessions: (id) => inboxMcp?.liveSessions(id) ?? [],
        settingsCheck: createSettingsCheck(),
        sessionsOf: (id) => inboxMcp?.sessionsOf(id) ?? { live: [], issued: 0, peer: null },
        presence: presenceNow,
        ptraceScope: ptraceScopeNow,
        offers: () => fleet.list().filter((s) => s.agent === "claude" && !["done", "error"].includes(s.status) && inboxMcp?.facts(s.id)?.by === "person").map((s) => ({ taskId: s.id, name: s.name })),
        onLive: (on) => {
          handoverLive = on;
          syncHandoverShortcut();
        },
      },
      dataDir: app.getPath("userData"),
      packaged: app.isPackaged,
      // What an agent read or did, in the task's journal: where, and how much; never the page's words or what was typed.
      onRecord: (r) => journal?.add(r.handover ? { type: "handover", id: r.taskId, op: r.op, target: r.target ?? null, url: r.url ?? null, ok: r.ok, approvedBy: r.approvedBy, ...(r.chars !== undefined ? { chars: r.chars } : {}), ...(r.typed !== undefined ? { typed: r.typed } : {}), ...(r.why ? { why: r.why } : {}) } : { type: "agent-browser", id: r.taskId, op: r.op, tabId: r.tabId, url: r.url, size: r.size, ok: r.ok }),
      onNeeds: () => pushState(),
      onChange: (info) => {
        if (full && !full.isDestroyed() && browser) full.webContents.send("browser", { view: browserView(), ...(info?.watch ? { watch: info.watch } : {}) });
      },
      log,
    });
    watchPlanLimits();
    watchScreenLock();
    agentSwitch = createSwitcher({
      fleet,
      journal,
      store,
      catalog,
      needsFor: (taskId) => needsQueue({ sessions: liveSessions() }).filter((n) => n.source === "task" && n.id === taskId && n.kind !== "switch").map((n) => ({ title: n.title, detail: n.detail })),
      log,
    });
    const relay = await startRelay(fleet, TOKEN);
    fleet.defaults.relay = { url: relay.url, token: TOKEN };
    relayPort = Number(new URL(relay.url).port);
    // The inbox, and its tools for the agents this app launches: 127.0.0.1, a fresh token per task.
    if (typeof store.transaction === "function") {
      inbox = new Inbox({ store, tasks: inboxTasks(), team: inboxTeam(), person: displayName, log });
      // Messages reach a task between turns only: as its next prompt once a turn ends.
      inbox.follow(fleet);
      crew = new Crew({
        fleet,
        agents: catalog,
        refusal: (agent) => fleet.refusal({ agent, by: "helper" }),
        launch: launchHelper,
        journal,
        notify: (ask) => notifier?.team(crewNote(ask)),
        log,
      }).follow();
      crew.on("change", () => pushState());
      cards = new Cards({
        // A live task's thread takes it as a frame (and the journal hears it from the session); a task that is not running keeps it in the journal alone.
        put: (taskId, card) => {
          const s = fleet.get(taskId);
          if (s) s.addCard(card);
          else if (card.kind === "answer") journal.add({ type: "card", id: taskId, card });
          return Boolean(s);
        },
        turn: (taskId) => fleet.get(taskId)?.turns ?? 0,
        sees: (taskId, other) => crew.owns(taskId, other),
      });
      inbox.on("settled", (m, how) => cards.settled(m, how));
      inbox.on("change", (m) => {
        if (m && (m.state === "held" || m.state === "asked")) notifier?.team(inboxNote(m));
        pushState();
      });
      try {
        sochenBrowser = createSochenBrowser({
          cloud,
          taskInfo: (id) => {
            const s = fleet.get(id);
            return s ? { name: s.name, repo: s.worktree?.repo ?? s.cwd } : null;
          },
          openExternal: (url) => shell.openExternal(url),
          onChange: () => pushState(),
        });
        inboxMcp = await startInboxMcp({ inbox, crew, cards, browser: agentBrowser, sochen: cloud?.enabled() ? sochenBrowser : null, isMarked: (id) => Boolean(fleet.get(id)?.marked), peer: process.platform === "linux" ? createPeerCheck({ agentPid: (id) => fleet.get(id)?.agentPid ?? null }) : null, log });
        // A task's tokens, and everything its agent holds in the browser, end together.
        fleet.defaults.mcp = { open: (id, opts) => inboxMcp.open(id, opts), reset: (id) => inboxMcp.reset(id), close: (id) => { inboxMcp.close(id); agentBrowser?.endTask(id); cards.forget(id); mcpApps?.forget(id); } };
        // The board's own server is the one whose views it can read: through the same host any server would go through.
        appViews = await startAppServer({ ancestors: () => pageOrigin(), log });
        mcpApps = new McpAppHost({
          servers: new Map([["sochen-inbox", { tools: () => withViews(INBOX_TOOLS), read: (uri) => readResource(uri), call: (taskId, name, args) => callTool(inbox, taskId, name, args, { crew, cards }) }]]),
          serve: (html) => appViews.serve(html),
          revoke: (token) => appViews.revoke(token),
        });
      } catch (err) {
        log(`inbox tools: not started (${err.code ?? err.message})`);
      }
    }
    // Context help, once turned on, starts with the first task that asks for it, and fails open.
    contextHelp = createContextHelp({
      dataDir: app.getPath("userData"),
      binaryPath: () => settings.get().contextServerPath,
      enabled: () => settings.get().contextHelp === true,
      log,
      onChange: () => pushState(),
    });
    fleet.defaults.context = contextHelp.client;
    external = new ExternalSessions({ log, testTrust });
    notifier = createNotifier({
      gate,
      find: (id) => fleet.get(id) ?? external.get(id),
      record: (event) => journal.add(event),
      onOpen: openTarget,
      answerRun: (runId, step, approve) => {
        try {
          answerRun(runId, step, approve);
        } catch (err) {
          log(`answer from the notification failed: ${err.message}`);
          openTarget({ runId });
        }
      },
      windowOnly: (id) => Boolean(inbox?.steered(id) || fleet.get(id)?.marked),
      icon: existsSync(ICON) ? ICON : null,
      log,
    });
    for (const kind of ["request", "answer", "result"]) {
      team.on(kind, (r) => notifier.team(teamNote(kind, { ...r, peerName: team.nameOf(r.peer) ?? r.peerName })));
    }
    // Teammates' messages go to the inbox, which holds any that would make an agent act.
    team.on("message", ({ from, body, at }) => inbox?.receive(from, body, at));
    team.on("message-state", ({ from, body }) => inbox?.receiveState(from, body));
    // Resumed runs launch agents: the login shell's PATH first.
    await loginPath;
    startOrchestrator();
    agents = catalog();
    editors = installedEditors();
    // Folders an editor held open past Merge or Discard, last time.
    sweepWorktrees().then((gone) => gone.length && log(`swept ${gone.length} empty worktree folder(s)`), () => {});

    // A finished turn carries the agent's reply and Sochen Board's counts into the store.
    fleet.on("event", (event) => {
      // A workflow step's session (a workflow's or a factory's run): its run records the turn
      // itself; the journal keeps only its time, for today's totals, under no task id.
      if (workflowRunner?.owns(event.id)) {
        if (event.type === "turn") journal.add({ type: "step-turn", session: event.id, verdict: event.verdict ?? null, stopReason: event.stopReason ?? null, ms: event.ms ?? 0, agentId: event.agentId ?? null, ...(event.tokens ? { tokens: event.tokens } : {}) });
        return;
      }
      if (event.type === "turn") {
        const s = fleet.get(event.id)?.snapshot();
        journal.add({ ...event, reply: s?.lastReply ?? undefined, counts: s?.verified?.counts ?? undefined });
      } else if (event.type !== "merged") journal.add(event);
      // A merge is journaled once, by merge(), with how it was confirmed.
    });
    for (const source of [fleet, external]) {
      source.on("change", (s) => {
        if (s) {
          const snap = s.snapshot();
          if (snap.status === "working") ci?.watcher.wake();
          // A new permission ask goes into the store, so needs_you and the timeline see it.
          const request = snap.status === "blocked" ? snap.pendingPermission?.requestId : null;
          if (request && asked.get(snap.id) !== request && !workflowRunner?.owns(snap.id)) {
            asked.set(snap.id, request);
            journal.add({ type: "permission", id: snap.id, title: snap.pendingPermission.toolCall?.title ?? null });
          }
          // A workflow's sessions come and go with its steps; only their
          // permission asks are worth interrupting the person for.
          if (!(workflowRunner?.owns(snap.id) && snap.status !== "blocked")) notifier.session(snap);
          threadChanged(snap.id);
        }
        pushState();
      });
    }
    await migrateHooks();
    await syncHookServer();

    ensureDevShortcut();
    await readTaskbarTheme();
    nativeTheme.on("updated", () => readTaskbarTheme().then(() => {
      lastTrayKind = null;
      updateTray();
    }));

    browser = createBrowser({
      sessions: browserSessions,
      electron: { WebContentsView, session: electronSession, shell, app, Menu, desktopCapturer, webContents: webContentsApi, clipboard },
      getWindow: () => (full && !full.isDestroyed() ? full : null),
      getSettings: () => settings.get().browser,
      saveSettings: (next) => settings.set({ browser: next }),
      boardPorts,
      repos: () => settings.get().repos.map((r) => r.path),
      dataDir: app.getPath("userData"),
      sochenDir: join(homedir(), ".sochen"),
      packaged: app.isPackaged,
      ageDays: () => buildAgeDays(),
      ownWindows: () => [full, panel, pill],
      onChange: (view) => {
        if (full && !full.isDestroyed()) full.webContents.send("browser", { view: { ...view, agent: agentBrowser.view() } });
      },
      openReleases: () => shell.openExternal(RELEASES_URL),
      log,
    });
    registerIpc();
    applySettings();
    startEffects();
    createTray();
    syncPill();
    updateTray();
    updates.start();
    if (!process.argv.includes("--hidden")) showFull();
    log(`ready · relay ${relay.url} · pages ${pageOrigin()}`);
  });

  // A tray app keeps running with no windows open.
  app.on("window-all-closed", () => {});
  app.on("before-quit", () => {
    quitting = true;
    globalShortcut.unregisterAll();
    uiState?.flush();
    updates?.stop();
    effects?.stop();
    notifier?.close();
    ci?.stop();
    // Runs stop listening before their agents are closed: quitting is not
    // a failure, and the next start finds what was running and resumes it.
    factoryHost?.stop();
    orchestrator?.stop({ quitting: true });
    team?.stop();
    team?.flush();
    keepAwake?.release();
    // Sessions end (so the context server learns from them) for at most a
    // second; the server is stopped either way, and its watchdog stops it
    // if the app goes down first.
    contextHelp?.close({ waitFor: fleet?.closeAll(), graceMs: 1_000 });
    browser?.close();
    agentBrowser?.close();
    pages?.close();
    // Takes the hook endpoint file away, so Claude Code's hooks go quiet.
    hookServer?.close();
    slackSocket?.stop();
    profile?.stop();
    cloud?.closeTerminal("closed");
    inboxMcp?.stop();
  });
  app.on("will-quit", () => store?.close());
}

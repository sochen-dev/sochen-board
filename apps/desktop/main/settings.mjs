/**
 * The person's settings, one JSON file in the app's data folder.
 *
 * Writes go through a temp file and a rename so a crash mid-write never
 * leaves half a file, and are queued so two saves never interleave. A
 * file that will not parse is set aside rather than overwritten, so a
 * hand edit gone wrong is never silently lost.
 */
import { readFileSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { AGENT_BROWSER_DEFAULTS } from "./agent-browser-policy.mjs";
import { BROWSER_DEFAULTS } from "./browser-policy.mjs";

export const DEFAULTS = {
  repos: [], // [{ path, name }]
  defaultAgent: "claude",
  // Start Claude Code with the person's own settings and CLAUDE.md. Off
  // runs it with --setting-sources project,local and claudeMdExcludes for
  // ~/.claude/CLAUDE.md and rules (see userMemoryExcludes).
  useMySettings: true,
  codexModel: null, // null: whatever ~/.codex/config.toml says
  // Off until the person turns it on in Settings (autostart.mjs applies it).
  openAtLogin: false,
  notify: true,
  theme: "system", // system | dark | light
  shortcut: "CommandOrControl+Shift+Space",
  // Claude Code sessions started in a terminal show up too (hooks).
  terminalSessions: false,
  // The pill: a small live capsule above the taskbar, and where it was dragged to.
  pill: true,
  pillPosition: null,
  // Workflow runs neither start nor resume while the computer is on battery.
  pauseRunsOnBattery: true,
  // Only "your move" interrupts; in these hours it waits in the panel's digest too.
  quietHours: { on: false, from: "22:00", to: "08:00" },
  // Projects (folders) whose items never interrupt; they wait in the digest.
  mutedProjects: [],
  // What a new task may do, per agent, unless the New task form says otherwise.
  defaultPermission: { claude: "ask", codex: "edits" },
  // Agents the person signs in to with an API key (pay per use), which may then
  // run on their own. Only agents whose plan terms are unclear offer this.
  apiKeyAgents: [],
  // Soft caps on agents' plan windows, as the agents report them: agent → window → percent.
  // At the cap, that agent's Then… steps, workflow steps and factory stations wait for the reset.
  limitCaps: {},
  // The timeline's zoom and the agent groups folded away.
  zoom: "today", // 1h | today | since
  collapsedAgents: [],
  // Context help: the local context server for long sessions. Off until the person turns it on.
  contextHelp: false,
  // Another pagefault-server to run instead of the one the app ships; null uses the app's own,
  // then PATH. Never downloaded.
  contextServerPath: null,
  // Connected services: settings, account names and ticked fields, per service.
  // Never a token: those are in integrations.secrets.json, encrypted (secrets.mjs).
  integrations: {},
  // Slack @mentions over Socket Mode (slack-mentions.mjs): whether the board listens, and the owner's own Slack user id
  // ({ userId, teamId, at }), confirmed with a one-time code. Never a token: the app-level token is in the keyring.
  // Changed only through the slack:* calls.
  slackMentions: { listen: false, link: null },
  // Sochen Cloud (cloud.mjs): whether the board is connected, and when. Never a token or the install key: those are in the keyring.
  // Changed only through the cloud:* calls.
  cloud: { connected: false, connectedAt: null, keyRegistered: false },
  // Repos whose tasks teammates see (title, status, files touched...). Off for every repo until chosen.
  teamSharedRepos: [],
  // Linux without a keyring: keep team secrets with a fixed key, only once the person chose that.
  teamPlainVault: false,
  // The name the person chose: the title bar, the tray, what teammates see. Null until they choose.
  displayName: null,
  // Show the name from the person's Sochen account instead, while they are signed in (profile.mjs). On unless false.
  useSochenName: true,
  // The first-run setup is done or skipped. A settings file from before the setup counts as done.
  setupDone: true,
  // Draw with the graphics card. Off: Chromium draws in software, for a graphics
  // driver that crashes or flickers; read at start, so it applies from the next one.
  hardwareAcceleration: true,
  // Repos whose merges wait for CI to be green on the task's pushed head (ci.mjs). Off for every repo until chosen.
  ciGate: [],
  // Repos the person said yes to pushing task branches to, at their first push there.
  pushRepos: [],
  // The test command the person approved to run after a turn, per repo path (test-trust.mjs):
  // { id, decision: "run" | "skip", line, script, dir, repo, at }. Changed only through the Needs-you answer.
  testApprovals: {},
  // Check GitHub Releases for a new version, at most once a day. On unless false; null: never answered (on).
  // updateNoticeSeen: the first-run notice that says so was shown; no check goes out before it.
  checkForUpdates: null,
  updateNoticeSeen: false,
  lastUpdateCheck: null,
  // The in-app browser: search engine, how long a hidden tab keeps its page, the live-tab cap, the pinned
  // addresses and the split's width (browser-policy.mjs checks them). Never a cookie or a login: its session
  // is in memory, so those are gone when the app quits. Changed only through browser:settings.
  browser: BROWSER_DEFAULTS,
  // Agents browsing on their own (agent-browser.mjs): the task's dev server, public https sites, and the person's
  // own list of sites that are off, on top of the built-in one. Changed only through agentbrowser:settings, which
  // checks each value. The file can only make it stricter in effect: a bad value reads as the default for that key.
  agentBrowser: AGENT_BROWSER_DEFAULTS,
};

/**
 * Whether to draw with the graphics card, read before the app is ready
 * (Electron must be told before then): on unless the file says false.
 */
export function hardwareAccelerationOn(file, read = (f) => readFileSync(f, "utf8")) {
  try {
    return JSON.parse(read(file))?.hardwareAcceleration !== false;
  } catch {
    return true;
  }
}

/** Settings older versions kept that are no longer used; dropped on load (the hook token among them). */
const RETIRED = ["hookPort", "hookToken"];

export class Settings {
  constructor(file) {
    this.file = file;
    this.value = { ...DEFAULTS };
    this.writing = Promise.resolve();
  }

  async load() {
    let text;
    try {
      text = await readFile(this.file, "utf8");
    } catch {
      // First run: the setup shows until it is finished or skipped.
      this.value.setupDone = false;
      return this.value;
    }
    try {
      const saved = JSON.parse(text);
      this.value = { ...DEFAULTS, ...saved };
      for (const key of RETIRED) delete this.value[key];
      // Before the switch, naming a server in settings was how context help got turned on.
      if (!("contextHelp" in saved) && saved.contextServerPath) this.value.contextHelp = true;
    } catch {
      await rename(this.file, `${this.file}.broken-${Date.now()}`).catch(() => {});
    }
    return this.value;
  }

  get() {
    return this.value;
  }

  /** Merge a patch and save. Unknown keys are ignored. */
  set(patch = {}) {
    for (const [key, value] of Object.entries(patch)) {
      if (key in DEFAULTS) this.value[key] = value;
    }
    return this.save();
  }

  /** Remember a repo folder, most recent first, without duplicates. */
  addRepo(path) {
    const repos = this.value.repos.filter((r) => r.path.toLowerCase() !== path.toLowerCase());
    this.value.repos = [{ path, name: basename(path) || path }, ...repos].slice(0, 30);
    return this.save();
  }

  save() {
    const text = JSON.stringify(this.value, null, 2);
    const temp = `${this.file}.tmp`;
    this.writing = this.writing
      .then(() => writeFile(temp, text))
      .then(() => rename(temp, this.file))
      .catch(() => {});
    return this.writing.then(() => this.value);
  }
}

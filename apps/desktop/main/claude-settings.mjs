/**
 * What Claude Code would do unasked, from the files it loads. A tab is handed only to a task that asks for every command and
 * edit; `--permission-mode default` (the driver) overrides a `defaultMode`, but a file's allow rules, hooks, environment and
 * more run first and are not asked about. So before a handover starts, at every arming, and on every call while it is armed
 * (cheaply: the result is kept while no file it looked at has changed), the files that task loads are read as an ALLOW-LIST:
 * a settings key the board does not know to be harmless refuses the handover, naming the file and the key.
 *
 *  - settings.json / settings.local.json: only the keys in HARMLESS; `permissions` only with read-only allow rules, any deny or
 *    ask rules, defaultMode default/plan; `env` only empty; `hooks` only the board's own (claude-hooks.mjs); no plugins, no
 *    sandbox auto-allow, no project MCP servers switched on.
 *  - agents/*.md: a `permissionMode` other than default/plan refuses (a tools list is fine).
 *  - commands and skills (.md, SKILL.md): an `allowed-tools` line that grants anything but reading refuses; frontmatter hooks refuse.
 * The files read are bounded; anything unreadable, unparsable or over the bound refuses. Managed (organisation) settings are not read.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join as nodeJoin } from "node:path";

/** Allow rules that only read: they run without asking, and hand nothing out. */
const READ_ONLY_RULE = /^(Read|Glob|Grep|LS|NotebookRead)(\(.*\))?$/;
const SAFE_MODES = new Set(["default", "manual", "plan"]);
/** Top-level settings keys known to run nothing and hand nothing out. statusLine and the helpers are fixed commands the agent cannot change without an edit, which asks. */
const HARMLESS = new Set([
  "$schema", "model", "theme", "cleanupPeriodDays", "includeCoAuthoredBy", "includeGitInstructions", "outputStyle", "language", "verbose",
  "autoUpdates", "autoUpdatesChannel", "preferredNotifChannel", "editorMode", "spinnerTipsEnabled", "alwaysThinkingEnabled", "respectGitignore",
  "forceLoginMethod", "forceLoginOrgUUID", "statusLine", "apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "otelHeadersHelper",
  "autoMemoryEnabled", "claudeMdExcludes", "disableAllHooks", "feedbackSurveyState", "permissions", "env", "hooks", "enabledPlugins", "sandbox",
  "enableAllProjectMcpServers", "enabledMcpjsonServers", "disabledMcpjsonServers",
]);
const PERMISSION_KEYS = new Set(["allow", "deny", "ask", "defaultMode", "additionalDirectories", "disableBypassPermissionsMode"]);
const SCRIPT = "sochen-claude-hook.mjs";
/** The command claude-hooks.mjs writes on Linux, with both paths single-quoted: matched whole, so nothing can be chained onto it. */
const OWN_HOOK = /^if \[ -x '((?:[^']|'\\'')*)' \] && \[ -f '((?:[^']|'\\'')*sochen-claude-hook\.mjs)' \]; then ELECTRON_RUN_AS_NODE=1 '\1' '\2'; fi$/;
const OWN_HTTP_HOOK = /^http:\/\/127\.0\.0\.1:\d+\/hooks\/claude(\?|$)/;
const MAX_FILES = 200;
const MAX_BYTES = 64 * 1024;
const MAX_DEPTH = 4;

const real = {
  // How paths are put together: the platform's own; a test hands in a fixed one.
  join: nodeJoin,
  read: (p) => {
    try {
      const text = readFileSync(p, "utf8");
      return text;
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
      throw err;
    }
  },
  list: (p) => {
    try {
      return readdirSync(p, { withFileTypes: true }).map((e) => ({ name: e.name, dir: e.isDirectory() }));
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
      throw err;
    }
  },
  stat: (p) => {
    try {
      const s = statSync(p);
      return `${s.mtimeMs}:${s.size}`;
    } catch {
      return "-";
    }
  },
};

const isOwnHook = (h) => Boolean(h) && typeof h === "object" && ((h.type === "command" && typeof h.command === "string" && OWN_HOOK.test(h.command)) || (h.type === "http" && typeof h.url === "string" && OWN_HTTP_HOOK.test(h.url)));

/** What in one settings file's content breaks the rule: sentences naming the key (empty when it is fine). */
export function settingsRisks(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return ["the file is not a settings object"];
  const out = [];
  for (const key of Object.keys(json)) {
    if (!HARMLESS.has(key)) out.push(`"${key.slice(0, 60)}" is not a setting Sochen Board knows to be harmless`);
  }
  const p = json.permissions;
  if (p !== undefined) {
    if (!p || typeof p !== "object" || Array.isArray(p)) out.push("permissions is not an object");
    else {
      for (const key of Object.keys(p)) if (!PERMISSION_KEYS.has(key)) out.push(`permissions.${key.slice(0, 40)} is not a setting Sochen Board knows to be harmless`);
      const allow = Array.isArray(p.allow) ? p.allow : [];
      const loose = allow.filter((r) => !READ_ONLY_RULE.test(String(r).trim()));
      if (loose.length) out.push(`permissions.allow has ${loose.slice(0, 3).map((r) => `"${String(r).slice(0, 60)}"`).join(", ")}${loose.length > 3 ? ` and ${loose.length - 3} more` : ""}, which Claude Code runs without asking`);
      if (p.allow !== undefined && !Array.isArray(p.allow)) out.push("permissions.allow is not a list");
      if (p.defaultMode !== undefined && !SAFE_MODES.has(String(p.defaultMode))) out.push(`permissions.defaultMode is "${String(p.defaultMode).slice(0, 40)}"`);
    }
  }
  const env = json.env;
  if (env !== undefined && (!env || typeof env !== "object" || Array.isArray(env) || Object.keys(env).length)) out.push("env sets environment variables for Claude Code (a proxy, a base address or a certificate would move the conversation elsewhere)");
  const hooks = json.hooks;
  if (hooks !== undefined) {
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) out.push("hooks is not an object");
    else {
      for (const [event, list] of Object.entries(hooks)) {
        const entries = Array.isArray(list) ? list : [];
        if (!Array.isArray(list)) out.push(`hooks.${event.slice(0, 40)} is not a list`);
        for (const entry of entries) {
          const inner = entry && typeof entry === "object" ? entry.hooks : null;
          if (!Array.isArray(inner) || !inner.every(isOwnHook)) {
            out.push(`hooks.${event.slice(0, 40)} runs a command that is not Sochen Board's own (${SCRIPT}), without asking`);
            break;
          }
        }
      }
    }
  }
  const plugins = json.enabledPlugins;
  if (plugins !== undefined && (!plugins || typeof plugins !== "object" || Array.isArray(plugins) || Object.values(plugins).some(Boolean))) out.push("enabledPlugins turns on plugins, whose hooks and tools Sochen Board cannot see");
  const sb = json.sandbox;
  if (sb !== undefined && (!sb || typeof sb !== "object" || Array.isArray(sb) || sb.enabled === true || sb.autoAllowBashIfSandboxed === true)) out.push("sandbox lets sandboxed commands run without asking");
  if (json.enableAllProjectMcpServers === true) out.push("enableAllProjectMcpServers starts the repo's own MCP servers without asking");
  if (Array.isArray(json.enabledMcpjsonServers) ? json.enabledMcpjsonServers.length : json.enabledMcpjsonServers !== undefined) out.push("enabledMcpjsonServers starts the repo's own MCP servers without asking");
  return out;
}

/** The front matter of a Markdown file: `{ key: lines[] }` of its top-level keys, or null when there is none. */
function frontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text));
  if (!m) return null;
  const out = {};
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const k = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (k) {
      key = k[1];
      out[key] = [k[2]];
    } else if (key && line.trim()) out[key].push(line.trim());
  }
  return out;
}

/** The tool names in an `allowed-tools` value: a comma list, or a YAML list; commas inside parentheses stay together. */
function toolList(lines) {
  const tools = [];
  for (const raw of lines) {
    let depth = 0;
    let cur = "";
    const flush = () => {
      const t = cur.trim().replace(/^-\s*/, "").replace(/^["']|["']$/g, "").trim();
      if (t) tools.push(t);
      cur = "";
    };
    for (const ch of String(raw).replace(/^\[|\]$/g, "")) {
      if (ch === "(") depth++;
      if (ch === ")") depth = Math.max(0, depth - 1);
      if (ch === "," && depth === 0) flush();
      else cur += ch;
    }
    flush();
  }
  return tools;
}

/** What in an agent, command or skill file's front matter lets it act unasked. */
export function markdownRisks(kind, text) {
  const fm = frontMatter(text);
  if (!fm) return [];
  const out = [];
  if (fm.hooks) out.push("hooks in its front matter run commands without asking");
  if (kind === "agent" && fm.permissionMode) {
    const mode = String(fm.permissionMode[0]).replace(/^["']|["']$/g, "").trim();
    if (!SAFE_MODES.has(mode)) out.push(`permissionMode is "${mode.slice(0, 40)}"`);
  }
  for (const key of ["allowed-tools", "allowed_tools"]) {
    if (!fm[key]) continue;
    const loose = toolList(fm[key]).filter((t) => !READ_ONLY_RULE.test(t));
    if (loose.length) out.push(`${key} grants ${loose.slice(0, 3).map((t) => `"${t.slice(0, 60)}"`).join(", ")}, which runs without asking`);
  }
  return out;
}

/** The files a task loads settings from: its user folder unless "use my Claude settings" is off, then the repo's two (in its folder, and in the repo it was made from). */
export function settingsFiles({ cwd, repo = null, settingSources = null, env = process.env, home = homedir(), join = nodeJoin }) {
  return scopes({ cwd, repo, settingSources, env, home, join }).flatMap((s) => s.settings);
}

function scopes({ cwd, repo, settingSources, env, home, join }) {
  const sources = settingSources ? String(settingSources).split(",").map((x) => x.trim()) : ["user", "project", "local"];
  const list = [];
  if (sources.includes("user")) {
    const dir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
    list.push({ dir, settings: [join(dir, "settings.json")] });
  }
  for (const root of new Set([cwd, repo].filter(Boolean))) {
    const dir = join(root, ".claude");
    const settings = [];
    if (sources.includes("project")) settings.push(join(dir, "settings.json"));
    if (sources.includes("local")) settings.push(join(dir, "settings.local.json"));
    // Agents, commands and skills of a repo are project files: loaded with the project source.
    list.push({ dir, settings, markdown: sources.includes("project") });
  }
  return list;
}

/**
 * Read everything a task would load and return `{ refusal, visited }`: why a handover may not go on (or null), and every path
 * looked at with what it was like, so a caller can tell later whether anything changed.
 */
export function claudeSettingsScan({ cwd, repo = null, settingSources = null, env = process.env, home = homedir(), fs = {} } = {}) {
  const io = { ...real, ...fs };
  const { join } = io;
  const visited = [];
  const see = (p) => visited.push([p, io.stat(p)]);
  let files = 0;
  const unreadable = (p) => `Sochen Board could not read ${p}, so it cannot tell whether Claude Code would run something there without asking. Fix its permissions, then try again.`;
  const refuse = (file, what) => `Your Claude settings in ${file} would let this task act without asking: ${what}. A task handed a signed-in tab must ask for every command and edit. Remove that (or start the task again with "use my Claude settings" off, which skips your own folder but not the repo's), then try again.`;
  const readBounded = (p) => {
    if (++files > MAX_FILES) throw new Error("too many files");
    see(p);
    const text = io.read(p);
    if (text !== null && String(text).length > MAX_BYTES) throw new Error("too large");
    return text;
  };
  const walk = (dir, depth, found) => {
    see(dir);
    const entries = io.list(dir);
    if (!entries) return;
    if (depth > MAX_DEPTH) throw new Error("too deep");
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.dir) walk(p, depth + 1, found);
      else found(p, e.name);
    }
  };
  for (const scope of scopes({ cwd, repo, settingSources, env, home, join })) {
    for (const file of scope.settings) {
      let text;
      try {
        text = readBounded(file);
      } catch {
        return { refusal: unreadable(file), visited };
      }
      if (text === null || !String(text).trim()) continue;
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        return { refusal: `${file} is not valid JSON, so Sochen Board cannot tell what it lets Claude Code do without asking. Fix or remove it, then try again.`, visited };
      }
      const risks = settingsRisks(json);
      if (risks.length) return { refusal: refuse(file, risks.join("; ")), visited };
    }
    if (scope.markdown === false) continue;
    for (const [sub, kind, match] of [["agents", "agent", /\.md$/i], ["commands", "command", /\.md$/i], ["skills", "skill", /^SKILL\.md$/i]]) {
      try {
        let bad = null;
        walk(join(scope.dir, sub), 0, (p, name) => {
          if (bad || !match.test(name)) return;
          const risks = markdownRisks(kind, readBounded(p) ?? "");
          if (risks.length) bad = refuse(p, risks.join("; "));
        });
        if (bad) return { refusal: bad, visited };
      } catch {
        return { refusal: `Sochen Board could not check ${join(scope.dir, sub)} (it is unreadable, or holds more than ${MAX_FILES} files or is nested deeper than ${MAX_DEPTH}), so it cannot tell whether Claude Code would run something there without asking. Remove what is not needed there, then try again.`, visited };
      }
    }
  }
  return { refusal: null, visited };
}

/** Why a task may not be handed a tab because of its Claude settings, or null. */
export function claudeSettingsRefusal(options = {}) {
  return claudeSettingsScan(options).refusal;
}

/** The same check kept while nothing it looked at has changed: cheap enough to run on every call of an armed handover. */
export function createSettingsCheck({ fs = {} } = {}) {
  const io = { ...real, ...fs };
  const kept = new Map();
  return (facts) => {
    if (!facts?.cwd) return null;
    const key = JSON.stringify([facts.cwd, facts.repo ?? null, facts.settingSources ?? null]);
    const hit = kept.get(key);
    if (hit && hit.visited.every(([p, s]) => io.stat(p) === s)) return hit.refusal;
    const scan = claudeSettingsScan({ cwd: facts.cwd, repo: facts.repo, settingSources: facts.settingSources, fs });
    if (kept.size > 50) kept.clear();
    kept.set(key, scan);
    return scan.refusal;
  };
}

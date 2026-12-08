/**
 * What Claude Code's settings files would let a task do without asking. A tab is handed only to a task that asks for every
 * command and edit; `--permission-mode default` (the driver) overrides a `defaultMode`, but a file's allow rules and hooks
 * still run first and are not asked about. So before a handover starts, and at every arming, the files that task loads are
 * read, and a handover is refused while one holds:
 *   - a permission allow rule for anything but reading (Bash(git push:*), WebFetch, Edit, ...);
 *   - a defaultMode other than "default" or "plan";
 *   - hooks (a command that runs on Claude Code's events, with no question).
 * The message names the file and the setting. Managed (organisation) settings are not read here: they cannot be undone from
 * this side, and a person who has them knows who sets them.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Allow rules that only read: they run without asking, and hand nothing out. */
const READ_ONLY_RULE = /^(Read|Glob|Grep|LS|NotebookRead)(\(.*\))?$/;
const SAFE_MODES = new Set(["default", "manual", "plan"]);

/** What in one settings file's content breaks the rule: sentences naming the setting (empty when it is fine). */
export function settingsRisks(json) {
  const out = [];
  const permissions = json && typeof json === "object" ? json.permissions : null;
  const allow = Array.isArray(permissions?.allow) ? permissions.allow : [];
  const loose = allow.filter((r) => !READ_ONLY_RULE.test(String(r).trim()));
  if (loose.length) out.push(`permissions.allow has ${loose.slice(0, 3).map((r) => `"${String(r).slice(0, 60)}"`).join(", ")}${loose.length > 3 ? ` and ${loose.length - 3} more` : ""}, which Claude Code runs without asking`);
  const mode = permissions?.defaultMode;
  if (mode !== undefined && !SAFE_MODES.has(String(mode))) out.push(`permissions.defaultMode is "${String(mode).slice(0, 40)}"`);
  const hooks = json && typeof json === "object" ? json.hooks : null;
  if (hooks && typeof hooks === "object" && Object.values(hooks).some((v) => (Array.isArray(v) ? v.length > 0 : Boolean(v)))) out.push("hooks runs commands without asking");
  return out;
}

/** The files a task loads: its user file unless "use my Claude settings" is off, then the repo's two (in its folder, and in the repo it was made from). */
export function settingsFiles({ cwd, repo = null, settingSources = null, env = process.env, home = homedir() }) {
  const sources = settingSources ? String(settingSources).split(",").map((x) => x.trim()) : ["user", "project", "local"];
  const files = [];
  if (sources.includes("user")) files.push(join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json"));
  for (const dir of new Set([cwd, repo].filter(Boolean))) {
    if (sources.includes("project")) files.push(join(dir, ".claude", "settings.json"));
    if (sources.includes("local")) files.push(join(dir, ".claude", "settings.local.json"));
  }
  return files;
}

/** Why a task may not be handed a tab because of its Claude settings, or null. `read(path)` returns the text, or null when there is no such file. */
export function claudeSettingsRefusal({ cwd, repo = null, settingSources = null, env = process.env, home = homedir(), read = (p) => { try { return readFileSync(p, "utf8"); } catch (err) { if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null; throw err; } } } = {}) {
  for (const file of settingsFiles({ cwd, repo, settingSources, env, home })) {
    let text;
    try {
      text = read(file);
    } catch {
      return `Sochen Board could not read ${file}, so it cannot tell whether Claude Code would run something there without asking. Fix its permissions, then try again.`;
    }
    if (text === null || !String(text).trim()) continue;
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return `${file} is not valid JSON, so Sochen Board cannot tell what it lets Claude Code do without asking. Fix or remove it, then try again.`;
    }
    const risks = settingsRisks(json);
    if (risks.length) return `Your Claude settings in ${file} would let this task act without asking: ${risks.join("; ")}. A task handed a signed-in tab must ask for every command and edit. Remove that setting (or start the task again with "use my Claude settings" off, which skips your own file but not the repo's), then try again.`;
  }
  return null;
}

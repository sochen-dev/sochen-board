/**
 * Adding Sochen Board's hooks to the person's Claude Code settings, and
 * taking them out again.
 *
 * Nothing is written until the person has seen exactly what will be
 * added (plan()) and said yes. Their settings file is backed up first,
 * every other setting and hook is kept as it was, the file keeps its
 * mode (a new one is owner-only), and it is replaced atomically. Sochen
 * Board's entries are recognised by the helper script's name (and, from
 * older versions, by the http address they posted to), so removing them
 * never touches anything else.
 *
 * Each hook is a command (sochen-claude-hook.mjs) run with the app's own
 * runtime. The command finds the app through an owner-only file the app
 * writes when it listens, so nothing in these settings names a port or
 * holds a secret, and with the app closed the hooks do nothing at all.
 * With the app uninstalled (or the AppImage deleted) they do nothing
 * either: each command first checks that the program and script are
 * still there. The Windows uninstaller takes them out
 * (`--remove-claude-hooks`, removeInstalled()); on Linux a package's
 * removal script runs as root and cannot know whose settings to edit, so
 * the guard is what keeps a leftover entry harmless there.
 */
import { ownAppImage } from "./appimage.mjs";
import { randomBytes } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const SCRIPT_NAME = "sochen-claude-hook.mjs";

// Run by path as its own process: in a packaged app, the unpacked copy.
export const HOOK_SCRIPT = fileURLToPath(new URL("./sochen-claude-hook.mjs", import.meta.url))
  .replace(/app\.asar([\\/])/, "app.asar.unpacked$1");

/** Older versions posted to http://127.0.0.1:<port>/hooks/claude?t=<token>. */
const OLD_MARK = "/hooks/claude";

/** The events Sochen Board listens to, and how long Claude Code waits for an answer (seconds). */
const EVENTS = {
  SessionStart: { timeout: 5 },
  UserPromptSubmit: { timeout: 5 },
  // A permission is held while the person decides; Sochen Board answers within 45 s.
  PermissionRequest: { timeout: 60, matcher: "*" },
  // Stop may run the repo's tests before sending a queued prompt.
  Stop: { timeout: 600 },
  SessionEnd: { timeout: 5 },
};

/** Claude Code's user settings file (honours CLAUDE_CONFIG_DIR). */
export function claudeSettingsFile(env = process.env) {
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");
}

const shQuote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;
// PowerShell also ends a single-quoted string at the typographic quotes
// U+2018, U+2019, U+201A and U+201B (a profile such as O’Brien); doubling
// any of them keeps it literal, as with '.
const psQuote = (text) => `'${String(text).replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;

/**
 * The hook handler: the app's runtime (Electron, which runs a script as
 * Node only when ELECTRON_RUN_AS_NODE is set) on the helper script.
 * Claude Code runs a command through sh on Linux and macOS; on Windows
 * PowerShell is asked for by name, since Git Bash may not be installed.
 * When the program or the script is gone (uninstalled, a deleted
 * AppImage), the command does nothing and succeeds, instead of failing on
 * every prompt.
 */
export function hookHandler({ runner, script, platform = process.platform, timeout }) {
  if (platform === "win32") {
    const r = psQuote(runner);
    const s = psQuote(script);
    return { type: "command", shell: "powershell", command: `if ((Test-Path -LiteralPath ${r}) -and (Test-Path -LiteralPath ${s})) { $env:ELECTRON_RUN_AS_NODE='1'; & ${r} ${s} }`, timeout };
  }
  const r = shQuote(runner);
  const s = shQuote(script);
  return { type: "command", command: `if [ -x ${r} ] && [ -f ${s} ]; then ELECTRON_RUN_AS_NODE=1 ${r} ${s}; fi`, timeout };
}

/**
 * What runs the hook. An AppImage is mounted at a new path each start, so
 * there the AppImage file itself is the runner and the script is copied
 * to ~/.sochen (copyScript does that); elsewhere, the installed app's own
 * files, which stay put across updates.
 */
export function hookLaunch({ execPath = process.execPath, appImage = ownAppImage({ execPath }), script = HOOK_SCRIPT, home = homedir() } = {}) {
  if (appImage) return { runner: appImage, script: join(home, ".sochen", SCRIPT_NAME), copyFrom: script };
  return { runner: execPath, script };
}

/** Put the script where hookLaunch said, when it is a copy (owner-only, atomically). */
export async function copyScript(launch) {
  if (!launch.copyFrom) return;
  await mkdir(dirname(launch.script), { recursive: true, mode: 0o700 });
  const temp = `${launch.script}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temp, await readFile(launch.copyFrom), { mode: 0o600, flag: "wx" });
  await rename(temp, launch.script);
}

const ours = (hook) =>
  (hook?.type === "command" && typeof hook.command === "string" && hook.command.includes(SCRIPT_NAME)) ||
  (typeof hook?.url === "string" && hook.url.includes(OLD_MARK) && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(hook.url));

/** The hooks block Sochen Board adds, as Claude Code expects it. */
export function sochenHooks(launch, platform = process.platform) {
  return Object.fromEntries(
    Object.entries(EVENTS).map(([event, { timeout, matcher }]) => [
      event,
      [{ ...(matcher ? { matcher } : {}), hooks: [hookHandler({ ...launch, platform, timeout })] }],
    ]),
  );
}

/** Settings with Sochen Board's hooks taken out (and empty leftovers tidied). */
export function withoutOurs(settings) {
  const next = structuredClone(settings ?? {});
  for (const [event, groups] of Object.entries(next.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    const kept = groups
      .map((group) => ({ ...group, hooks: (group.hooks ?? []).filter((h) => !ours(h)) }))
      .filter((group) => group.hooks.length);
    if (kept.length) next.hooks[event] = kept;
    else delete next.hooks[event];
  }
  if (next.hooks && !Object.keys(next.hooks).length) delete next.hooks;
  return next;
}

/** Settings with Sochen Board's hooks added (replacing any older Sochen Board entries). */
export function withOurs(settings, launch, platform = process.platform) {
  const next = withoutOurs(settings);
  next.hooks ??= {};
  for (const [event, groups] of Object.entries(sochenHooks(launch, platform))) {
    next.hooks[event] = [...(next.hooks[event] ?? []), ...groups];
  }
  return next;
}

async function readSettings(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw new Error(`${file} is not valid JSON, so Sochen Board will not touch it`);
  }
}

const ourHandlers = (settings) =>
  Object.values(settings.hooks ?? {}).flatMap((groups) => (Array.isArray(groups) ? groups.flatMap((g) => (g.hooks ?? []).filter(ours)) : []));

/** Are Sochen Board's hooks in the settings file now? */
export async function installed(file = claudeSettingsFile()) {
  const settings = await readSettings(file).catch(() => ({}));
  return ourHandlers(settings).length > 0;
}

/** What would be added, for the person to read before saying yes. */
export function plan(launch, file = claudeSettingsFile(), platform = process.platform) {
  return { file, adds: { hooks: sochenHooks(launch, platform) } };
}

/**
 * Replace the file atomically, keeping its mode. A new file is owner-only.
 * The backup gets the same mode as the file it copies.
 */
async function save(file, settings) {
  await mkdir(dirname(file), { recursive: true });
  let mode = 0o600;
  try {
    mode = (await stat(file)).mode & 0o777;
    await copyFile(file, `${file}.sochen-backup`);
    await chmod(`${file}.sochen-backup`, mode);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    // no file yet: nothing to back up
  }
  const temp = `${file}.${randomBytes(6).toString("hex")}.sochen-tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(settings, null, 2)}\n`, { mode, flag: "wx" });
    // The umask may have taken bits away; set exactly the original mode.
    await chmod(temp, mode);
    await rename(temp, file);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}

export async function install(launch, file = claudeSettingsFile(), platform = process.platform) {
  await save(file, withOurs(await readSettings(file), launch, platform));
}

export async function uninstall(file = claudeSettingsFile()) {
  await save(file, withoutOurs(await readSettings(file)));
}

/**
 * For the uninstaller: take Sochen Board's hooks out if they are there,
 * and leave the file alone (no backup, no rewrite, no new file) if not.
 * Resolves to whether the file changed.
 */
export async function removeInstalled(file = claudeSettingsFile()) {
  const settings = await readSettings(file);
  if (!ourHandlers(settings).length) return false;
  await save(file, withoutOurs(settings));
  return true;
}

/**
 * On start, with terminal sessions on: bring Sochen Board's own entries up
 * to date (the old http ones become commands; a moved app is followed).
 * Hooks the person took out are not put back, and nothing else changes.
 * Resolves to whether the file was rewritten.
 */
export async function refresh(launch, file = claudeSettingsFile(), platform = process.platform) {
  const settings = await readSettings(file);
  const now = ourHandlers(settings);
  if (!now.length) return false;
  const want = withOurs(settings, launch, platform);
  if (JSON.stringify(ourHandlers(want)) === JSON.stringify(now)) return false;
  await save(file, want);
  return true;
}

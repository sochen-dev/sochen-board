/**
 * Start at login.
 *
 * Electron registers a login item on Windows (and macOS) only. On Linux
 * the desktop's own convention is an XDG autostart entry: a .desktop file
 * in `$XDG_CONFIG_HOME/autostart` (`~/.config/autostart` by default),
 * written when the person turns it on and removed when they turn it off.
 * It points at the AppImage when the app runs from one (the path the
 * AppImage runtime puts in `APPIMAGE`; the mounted copy is gone after
 * exit), else at the installed program.
 *
 * Never for the portable zip on Windows: a copy unpacked anywhere would
 * register a path that may move. Never when running from source.
 */
import { ownAppImage } from "./appimage.mjs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const AUTOSTART_FILE = "sochen-board.desktop";
const ARGS = ["--hidden"];

/**
 * How this copy starts at login: `{ kind: "xdg" | "electron" | null, reason }`.
 * `support` is updateSupport()'s answer, which already tells the NSIS
 * install from the portable zip.
 */
export function loginItemSupport({ packaged, platform, support = { kind: null } }) {
  if (!packaged) return { kind: null, reason: "Start at login is set only in an installed copy, not when running from source." };
  if (platform === "linux") return { kind: "xdg", reason: null };
  if (platform === "win32") {
    if (support.kind === "nsis") return { kind: "electron", reason: null };
    return { kind: null, reason: "This is the portable copy, which can be moved, so it does not start at login. Use the installer for that." };
  }
  if (platform === "darwin") return { kind: "electron", reason: null };
  return { kind: null, reason: "Start at login is not offered on this system." };
}

/** The autostart folder: `$XDG_CONFIG_HOME/autostart`, or `~/.config/autostart` when unset or relative (the spec says ignore it then). */
export function autostartDir({ env = process.env, home = homedir() } = {}) {
  const config = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, ".config");
  return join(config, "autostart");
}

/** The program the entry starts: the AppImage file itself when there is one, else this executable. */
export function autostartExec({ env = process.env, execPath = process.execPath } = {}) {
  return ownAppImage({ env, execPath }) || execPath;
}

/**
 * One argument of an Exec line, per the Desktop Entry spec: quoted when it
 * holds a space or a reserved character, with `"`, `` ` ``, `$` and `\`
 * escaped inside the quotes; `%` doubled (a field code otherwise). The
 * line is then a string value, whose own escape for `\` is `\\`.
 */
export function execArg(arg) {
  const text = String(arg).replace(/%/g, "%%");
  if (text && !/[\s"'\\><~|&;$*?#()`]/.test(text)) return text;
  return `"${text.replace(/["`$\\]/g, (c) => `\\${c}`)}"`;
}

const stringValue = (text) => text.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\t/g, "\\t").replace(/\r/g, "\\r");

/** The autostart entry's text. */
export function desktopEntry({ exec, args = ARGS, name = "Sochen Board" }) {
  const line = [exec, ...args].map(execArg).join(" ");
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Version=1.0",
    `Name=${name}`,
    "Comment=Start Sochen Board in the tray at login",
    `Exec=${stringValue(line)}`,
    "Icon=sochen-board",
    "Terminal=false",
    "StartupWMClass=sochen-board",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
}

/** Write (on) or remove (off) the XDG autostart entry. Resolves to the file's path. */
export async function setXdgAutostart(on, { env = process.env, home = homedir(), execPath = process.execPath, fs = { mkdir, rename, rm, writeFile } } = {}) {
  const dir = autostartDir({ env, home });
  const file = join(dir, AUTOSTART_FILE);
  if (!on) {
    await fs.rm(file, { force: true });
    return file;
  }
  await fs.mkdir(dir, { recursive: true });
  const temp = `${file}.tmp`;
  await fs.writeFile(temp, desktopEntry({ exec: autostartExec({ env, execPath }) }), { mode: 0o644 });
  await fs.rename(temp, file);
  return file;
}

/**
 * Apply the setting the way this copy supports it. `electronLogin` is
 * `app.setLoginItemSettings`. Never throws; a failure is logged.
 */
export async function applyLoginItem(on, { support, electronLogin, log = () => {}, ...xdg }) {
  try {
    if (support.kind === "xdg") await setXdgAutostart(Boolean(on), xdg);
    else if (support.kind === "electron") electronLogin({ openAtLogin: Boolean(on), args: ARGS });
  } catch (err) {
    log(`start at login: ${err.message}`);
  }
}

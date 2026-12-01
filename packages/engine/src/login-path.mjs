/**
 * The PATH of the person's login shell, for an app started from the
 * desktop menu.
 *
 * On Linux a launcher hands the app the session's PATH, which never ran
 * the shell's startup files, so agents installed through nvm, fnm, volta,
 * asdf, npm's global prefix or ~/.local/bin are "not installed", and a
 * `#!/usr/bin/env node` agent cannot find node. So once at start the app
 * asks the login shell for its PATH (`$SHELL -ilc`, no stdin, a few
 * seconds at most) and puts those folders in front of its own, which is
 * the PATH agents are found and launched with. Any failure leaves the
 * PATH as it was. Windows reads PATH from the registry for every program,
 * so it is left alone.
 */
import { execFile } from "node:child_process";
import { basename, isAbsolute, delimiter as pathDelimiter } from "node:path";

const MARK = "__SOCHEN_LOGIN_PATH__";

/** The command that prints PATH between two markers, in this shell's language. */
export function printPathCommand(shell) {
  // fish keeps PATH as a list; "$PATH" would join it with spaces.
  if (basename(shell) === "fish") return `printf '%s' '${MARK}' (string join : $PATH) '${MARK}'`;
  return `printf '%s%s%s' '${MARK}' "$PATH" '${MARK}'`;
}

/** The PATH between the markers, ignoring whatever the startup files printed around it. */
export function pathFromOutput(output) {
  const text = String(output ?? "");
  const start = text.indexOf(MARK);
  const end = text.indexOf(MARK, start + MARK.length);
  if (start < 0 || end < 0) return null;
  const path = text.slice(start + MARK.length, end).trim();
  return path || null;
}

/**
 * Ask the login shell for its PATH. Resolves to the PATH or null: no
 * shell, a shell that failed, printed nothing usable or took too long.
 */
export function loginShellPath({ env = process.env, platform = process.platform, timeoutMs = 3_000, run = execFile } = {}) {
  const shell = env.SHELL;
  if (platform === "win32" || !shell || !shell.startsWith("/")) return Promise.resolve(null);
  return new Promise((resolve) => {
    // A child of the shell can hold its output open after the shell is killed; stop waiting anyway.
    const late = setTimeout(() => resolve(null), timeoutMs + 500);
    late.unref?.();
    let child;
    try {
      child = run(
        shell,
        ["-ilc", printPathCommand(shell)],
        { env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, windowsHide: true },
        // A startup file that ends in an error still printed the PATH; the markers decide.
        (_err, stdout) => resolve(pathFromOutput(stdout)),
      );
    } catch {
      return resolve(null);
    }
    // No terminal to read from: an interactive shell must not wait for input.
    child?.stdin?.end?.();
    child?.on?.("error", () => resolve(null));
  });
}

/** `first`'s absolute folders (a shell's `.` or `node_modules/.bin` would change with the folder), then those of `rest` not already in it; empty entries dropped. */
export function mergePath(first, rest, delimiter = pathDelimiter) {
  const seen = new Set();
  const out = [];
  const shell = String(first ?? "").split(delimiter).filter((dir) => isAbsolute(dir));
  for (const dir of [...shell, ...String(rest ?? "").split(delimiter)]) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    out.push(dir);
  }
  return out.join(delimiter);
}

/**
 * Once at start: merge the login shell's PATH into `env.PATH` (the login
 * shell's folders first, as in the person's terminal). Resolves to
 * `{ added }`, the folders that were not there before.
 */
export async function adoptLoginPath({ env = process.env, platform = process.platform, ...options } = {}) {
  if (platform === "win32") return { added: [] };
  const login = await loginShellPath({ env, platform, ...options }).catch(() => null);
  if (!login) return { added: [] };
  const before = new Set(String(env.PATH ?? "").split(":").filter(Boolean));
  env.PATH = mergePath(login, env.PATH, ":");
  return { added: env.PATH.split(":").filter((dir) => !before.has(dir)) };
}

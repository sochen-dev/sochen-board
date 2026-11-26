/**
 * Finding the context server's executable. It is never downloaded here:
 * the user installs it, and either names it in settings or puts it on PATH.
 */
import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";

/** Names looked for on PATH, in order. */
export const BINARY_NAMES = ["pagefault-server", "pagefault"];

/** Windows env names are case-insensitive; a copied env object is not. */
function lookup(env, key) {
  const hit = Object.keys(env).find((k) => k.toUpperCase() === key);
  return hit === undefined ? undefined : env[hit];
}

/**
 * Resolve the executable to `{ command, via }`, or `{ command: null, reason }`.
 * A path from settings wins and is never second-guessed: when it is set but
 * missing, the answer is "not found", not some other binary from PATH.
 */
export function findBinary(
  { path = null, env = process.env, platform = process.platform, exists = existsSync } = {},
) {
  if (path) {
    return exists(path) ? { command: path, via: "settings" } : { command: null, reason: `no context server at ${path}` };
  }
  const { join, delimiter } = platform === "win32" ? win32 : posix;
  const dirs = (lookup(env, "PATH") ?? "").split(delimiter).filter(Boolean);
  const ext = platform === "win32" ? ".exe" : "";
  for (const name of BINARY_NAMES) {
    for (const dir of dirs) {
      const candidate = join(dir, name + ext);
      if (exists(candidate)) return { command: candidate, via: "path" };
    }
  }
  return { command: null, reason: `no context server on PATH (looked for ${BINARY_NAMES.map((n) => n + ext).join(", ")})` };
}

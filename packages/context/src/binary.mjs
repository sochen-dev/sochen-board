/**
 * Finding the context server's executable, pagefault-server. It is never
 * downloaded: the app ships its own copy, built from `crates/pagefault` in
 * this repo. Someone may still name another build in settings, or put one
 * on PATH.
 */
import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

/** Names looked for on PATH, in order. */
export const BINARY_NAMES = ["pagefault-server", "pagefault"];

/** The name of the copy the app ships (`.exe` on Windows). */
export const BUNDLED_NAME = "pagefault-server";

/** This checkout's root, for a cargo build next to the sources (only meaningful when run from source). */
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** Windows env names are case-insensitive; a copied env object is not. */
function lookup(env, key) {
  const hit = Object.keys(env).find((k) => k.toUpperCase() === key);
  return hit === undefined ? undefined : env[hit];
}

/**
 * Where the app's own copy may be, in order: inside the packaged app
 * (`<resources>/pagefault/pagefault-server[.exe]`), then, when run from
 * source, cargo's release and debug builds in this checkout.
 */
export function bundledCandidates({ platform = process.platform, resourcesPath = process.resourcesPath, repoRoot = REPO_ROOT } = {}) {
  const { join } = platform === "win32" ? win32 : posix;
  const file = BUNDLED_NAME + (platform === "win32" ? ".exe" : "");
  const out = [];
  if (resourcesPath) out.push({ path: join(resourcesPath, "pagefault", file), via: "bundled" });
  if (repoRoot) {
    for (const profile of ["release", "debug"]) out.push({ path: join(repoRoot, "target", profile, file), via: "build" });
  }
  return out;
}

/**
 * Resolve the executable to `{ command, via }`, or `{ command: null, reason }`.
 *
 * A path from settings wins and is never second-guessed: when it is set but
 * missing, the answer is "not found", not some other binary. Without one,
 * the app's own copy (`bundled`, or `build` from source) comes first, then
 * PATH.
 */
export function findBinary({
  path = null,
  env = process.env,
  platform = process.platform,
  exists = existsSync,
  bundled = bundledCandidates({ platform }),
} = {}) {
  if (path) {
    return exists(path) ? { command: path, via: "settings" } : { command: null, reason: `no context server at ${path}` };
  }
  for (const candidate of bundled) {
    if (exists(candidate.path)) return { command: candidate.path, via: candidate.via };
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
  const names = BINARY_NAMES.map((n) => n + ext).join(", ");
  return {
    command: null,
    reason: bundled.length
      ? `no context server in this app or on PATH (looked for ${names})`
      : `no context server on PATH (looked for ${names})`,
  };
}

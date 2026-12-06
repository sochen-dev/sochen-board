/**
 * How old this build is, read from the date stamped into the app when it
 * was packaged (scripts/before-pack.mjs). No network: a copy that cannot
 * update itself, or whose person turned update checks off, still knows.
 * A run from source has no stamp, and no age.
 */
import { readFileSync } from "node:fs";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Past this many days the app says plainly that the build is old. */
export const OLD_BUILD_DAYS = 60;

const FILE = new URL("./build-info.json", import.meta.url);

let cached;

/** The ISO date this build was made, or null when it was not stamped. Read once; a `read` argument skips the cache. */
export function builtAt(read) {
  if (!read && cached !== undefined) return cached;
  const value = parse(read ?? (() => readFileSync(FILE, "utf8")));
  if (!read) cached = value;
  return value;
}

function parse(read) {
  try {
    const at = JSON.parse(read())?.builtAt;
    return Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : null;
  } catch {
    return null;
  }
}

/** Whole days since the build, or null when unknown. Never negative (a clock set back reads as 0). */
export function buildAgeDays({ now = Date.now(), read } = {}) {
  const at = builtAt(read);
  if (!at) return null;
  return Math.max(0, Math.floor((now - Date.parse(at)) / DAY_MS));
}

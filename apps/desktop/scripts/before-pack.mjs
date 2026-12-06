/**
 * electron-builder's beforePack hook: stamp the build date into the app
 * (main/build-info.json, packed with the rest of main/). The app reads it
 * to tell how old this copy is without any network call. A rebuild of the
 * same commit can set SOURCE_DATE_EPOCH to get the same stamp.
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const BUILD_INFO = join(dirname(fileURLToPath(import.meta.url)), "..", "main", "build-info.json");

export function stamp(env = process.env, now = Date.now()) {
  const epoch = Number(env.SOURCE_DATE_EPOCH);
  const ms = Number.isFinite(epoch) && epoch > 0 ? epoch * 1000 : now;
  return { builtAt: new Date(ms).toISOString() };
}

export default async function beforePack() {
  writeFileSync(BUILD_INFO, `${JSON.stringify(stamp())}\n`);
}

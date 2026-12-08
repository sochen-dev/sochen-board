/**
 * Whether this build offers Sochen Cloud, and where it lives. Both come from the build, not from
 * settings: `sochenCloud.clientId` in package.json is filled in by the release build with the Sochen
 * Board app's registered client id (docs/release.md). Left empty, the feature is hidden and the app
 * never contacts Sochen. A packaged app only ever talks to https://sochen.dev; a run from source
 * may point at a local Sochen with SOCHEN_CLOUD_ORIGIN and SOCHEN_CLOUD_CLIENT_ID.
 */

export const SOCHEN_ORIGIN = "https://sochen.dev";

/** @returns {{ clientId: string | null, origin: string }} */
export function cloudConfig({ pkg = {}, env = {}, packaged = true } = {}) {
  const built = typeof pkg?.sochenCloud?.clientId === "string" ? pkg.sochenCloud.clientId.trim() : "";
  const fromEnv = !packaged && typeof env.SOCHEN_CLOUD_CLIENT_ID === "string" ? env.SOCHEN_CLOUD_CLIENT_ID.trim() : "";
  const clientId = (fromEnv || built).slice(0, 200) || null;
  let origin = SOCHEN_ORIGIN;
  if (!packaged && env.SOCHEN_CLOUD_ORIGIN) {
    try {
      const url = new URL(env.SOCHEN_CLOUD_ORIGIN);
      const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
      if (url.protocol === "https:" || (url.protocol === "http:" && local)) origin = url.origin;
    } catch {
      // not an address: the default stays
    }
  }
  return { clientId: clientId && /^[\w.:-]+$/.test(clientId) ? clientId : null, origin };
}

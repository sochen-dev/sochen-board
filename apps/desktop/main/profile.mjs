/**
 * The person's Sochen profile (name, email, picture, plan), kept in the main process and shown in the title bar and
 * Settings. It is read from Sochen's /me, and only while Sochen Cloud is connected: nothing here runs, and nothing
 * contacts anyone, for a person who never signed in.
 *
 * The profile is kept in settings (settings.cloud.profile, not secret) and goes with the sign-in: signing out
 * clears it (cloud.mjs). The picture is fetched here, never by a window, because the window's content policy
 * does not allow remote images; it is stored as a small data: URL.
 *
 * A failed read (offline, a server error) keeps the last profile. A 403 means this sign-in was made before the
 * board asked for the profile, so it is not asked again until the person signs in again or clicks Sync now.
 */

export const IMAGE_MAX_BYTES = 256 * 1024;
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
const IMAGE_REDIRECTS = 3;
const IMAGE_TIMEOUT_MS = 10_000;
export const FOCUS_EVERY_MS = 5 * 60_000;
export const EVERY_MS = 30 * 60_000;

const text = (value, max) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);

/** An https address, or null. */
function httpsUrl(value, base) {
  try {
    const url = new URL(String(value), base);
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

/**
 * The picture at `address` as a data: URL, or null for any failure: not https (also after a redirect), more than
 * three redirects, over 256 KB, a type other than png, jpeg or webp, or no answer in 10 seconds.
 */
export async function fetchImage(address, { fetch = globalThis.fetch, timeoutMs = IMAGE_TIMEOUT_MS } = {}) {
  let url = httpsUrl(address);
  if (!url) return null;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    for (let hops = 0; ; hops++) {
      const response = await fetch(url.href, { redirect: "manual", signal: abort.signal, headers: { accept: IMAGE_TYPES.join(", ") } });
      if (response.status >= 300 && response.status < 400) {
        const next = hops < IMAGE_REDIRECTS ? httpsUrl(response.headers.get("location"), url) : null;
        if (!next) return null;
        url = next;
        continue;
      }
      if (!response.ok) return null;
      const type = String(response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      if (!IMAGE_TYPES.includes(type)) return null;
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > IMAGE_MAX_BYTES) return null;
      // Read at most the limit: a server that lies about its length is cut off, not buffered.
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > IMAGE_MAX_BYTES) {
          abort.abort();
          return null;
        }
        chunks.push(chunk);
      }
      return size ? `data:${type};base64,${Buffer.concat(chunks).toString("base64")}` : null;
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** What /me said, cleaned: strings of a sane length, an https picture address or none. */
export function cleanProfile(data) {
  const image = httpsUrl(data?.image);
  return { name: text(data?.name, 120), email: text(data?.email, 254), plan: text(data?.plan, 40), imageUrl: image ? image.href.slice(0, 2000) : null };
}

/**
 * @param {object} o
 * @param {() => Promise<object>} o.fetchMe  cloud.profile: GET /me with the access token (refreshed on a 401)
 * @param {() => boolean} o.connected  whether Sochen Cloud is connected
 * @param {() => object | null} o.read  the stored profile (settings.cloud.profile)
 * @param {(profile: object) => Promise<unknown>} o.write
 * @param {() => void} [o.onChange]  the profile, or whether it is shared, changed
 * @param {typeof fetch} [o.fetch]  for the picture
 * @param {() => number} [o.now]
 * @param {(line: string) => void} [o.log]
 */
export function createProfile({ fetchMe, connected, read, write, onChange = () => {}, fetch = globalThis.fetch, now = Date.now, log = () => {} }) {
  let denied = false; // Sochen refused the profile for this sign-in (403)
  let lastTry = 0;
  let running = null;
  let timer = null;

  const stored = () => {
    const p = read();
    return p && typeof p === "object" ? p : null;
  };

  /** Reads /me and stores the result. Returns "ok", "not-shared", "offline" or "signed-out". */
  function sync() {
    running ??= (async () => {
      if (!connected()) return "signed-out";
      lastTry = now();
      let data;
      try {
        data = await fetchMe();
      } catch (error) {
        if (error?.status === 403) {
          if (!denied) {
            denied = true;
            onChange();
          }
          return "not-shared";
        }
        log(`profile: ${error?.message ?? error}`);
        return "offline";
      }
      // Signed out while Sochen was answering: nothing is kept.
      if (!connected()) return "signed-out";
      const next = cleanProfile(data);
      const before = stored();
      let image = before?.image ?? null;
      // The picture is fetched again only when its address changed or there is none yet.
      if (!next.imageUrl) image = null;
      else if (before?.imageUrl !== next.imageUrl || !image) image = await fetchImage(next.imageUrl, { fetch });
      if (!connected()) return "signed-out";
      denied = false;
      await write({ name: next.name, email: next.email, image, imageUrl: image ? next.imageUrl : null, plan: next.plan, syncedAt: new Date(now()).toISOString() });
      onChange();
      return "ok";
    })().finally(() => {
      running = null;
    });
    return running;
  }

  /** A window got the focus: read again if the last try was over five minutes ago. A refused profile waits for a new sign-in. */
  function onFocus() {
    if (!connected() || denied || now() - lastTry < FOCUS_EVERY_MS) return;
    void sync();
  }

  /** The sign-in began (a fresh one may carry the profile scope) or ended. */
  function connection(on) {
    denied = false;
    if (on) void sync();
    else onChange();
  }

  /** At startup, and then every 30 minutes while connected. */
  function start() {
    if (connected()) void sync();
    timer ??= setInterval(() => {
      if (connected() && !denied) void sync();
    }, EVERY_MS);
    timer.unref?.();
  }
  function stop() {
    clearInterval(timer);
    timer = null;
  }

  /** What a window is sent: the profile with the picture as a data URL, or null; never the picture's address. */
  function view() {
    const p = connected() ? stored() : null;
    return { profile: p ? { name: p.name ?? null, email: p.email ?? null, image: p.image ?? null, plan: p.plan ?? null, syncedAt: p.syncedAt ?? null } : null, notShared: connected() && denied };
  }

  return { sync, onFocus, connection, start, stop, view };
}

/**
 * The browser's network session: every handler it needs, set before the
 * first tab loads. A new session starts with none, and in Electron an
 * unset handler means "allow" for most permissions, so each one is set
 * here, denying by default, and a test fails if one goes missing.
 *
 * The session is in memory (no "persist:" prefix): sign-ins, cookies,
 * local storage and the cache are gone when the app quits.
 *
 * What the session decides:
 *  - permissions: only what the person was asked about, per site, this run;
 *  - devices (Bluetooth, USB, HID, serial) and MIDI: refused;
 *  - screen share: a picker the app draws, never the page's own;
 *  - requests: cancelled when they go to the board's own ports, or from a
 *    page on the internet to the person's own network (policy.mjs);
 *  - certificates: Chromium's verdict stands, no way around a bad one.
 *
 * `host` is browser.mjs (or a fake in tests). Nothing here opens a window.
 */
import { addressClass, networkBlock, permissionDecision, permissionHeld, shownOrigin, tabNavigation } from "./browser-policy.mjs";

/** The session methods that must be called, by name. A test checks the list against what happened. */
export const REQUIRED_SETUP = [
  "setPermissionRequestHandler",
  "setPermissionCheckHandler",
  "setDevicePermissionHandler",
  "setDisplayMediaRequestHandler",
  "setBluetoothPairingHandler",
  "setUSBProtectedClassesHandler",
  "setCertificateVerifyProc",
  "webRequest.onBeforeRequest",
];
/** Events a device chooser raises on the session; each is cancelled. */
export const REFUSED_EVENTS = ["select-hid-device", "select-serial-port", "select-usb-device"];

function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/** How long a name's address is remembered, so a page with many requests asks the resolver once. */
const RESOLVE_TTL_MS = 30_000;

/**
 * Set the session up. `host` supplies:
 *   tabOf(contents)        the tab for a WebContents, or null if it is not one of ours
 *   tabOfFrame(frame)      the same for a frame (screen share)
 *   topUrl(contents)       the address of the page a contents shows
 *   memory                 Map: permission key → "allow" | "deny" (this run only)
 *   ask(prompt)            show a prompt in the app's own page; resolves to its answer
 *   pickScreen(request)    the board-drawn screen picker; resolves to { kind: "tab" | "source", ... } or null
 *   boardPorts()           ports the board listens on
 *   allowedSites           Set of origins allowed to reach the person's network this run
 *   httpAllowed            Set of origins allowed over http this run
 *   topFor(details)        the page a request belongs to (browser.mjs)
 *   gate()                 the build-age gate: { state: "ok" | "warn" | "block" }
 *   blocked(info)          told when a request was cancelled for a reason the person may want to know
 *   resolve(host)          addresses a name points at (ses.resolveHost), or null
 *   trace(details, verdict) optional: every request, for the recorded-requests check
 */
export function configureBrowserSession(ses, host, { log = () => {}, now = Date.now } = {}) {
  ses.setPermissionRequestHandler((contents, permission, callback, details = {}) => {
    const tab = contents ? host.tabOf(contents) : null;
    if (!tab) return callback(false);
    // Screen share: the picker the app draws is the consent, asked for every request.
    if (permission === "display-capture") return callback(Boolean(details.isMainFrame ?? true));
    const topUrl = host.topUrl(contents);
    const requestingUrl = details.requestingUrl || details.securityOrigin || topUrl;
    const decision = permissionDecision({ permission, mediaTypes: details.mediaTypes, requestingUrl, topUrl, memory: host.memory });
    if (decision.action !== "ask") return callback(decision.action === "allow");
    host
      .ask({ kind: "permission", tabId: tab.id, kinds: decision.kinds, origin: shownOrigin(requestingUrl), top: shownOrigin(topUrl), embedded: details.isMainFrame === false })
      .then((answer) => {
        const allow = answer === "allow";
        for (const kind of decision.kinds) host.remember(kind, requestingUrl, topUrl, allow ? "allow" : "deny");
        callback(allow);
      })
      .catch(() => callback(false));
  });

  ses.setPermissionCheckHandler((contents, permission, requestingOrigin, details = {}) => {
    const tab = contents ? host.tabOf(contents) : null;
    if (!tab) return false;
    const topUrl = host.topUrl(contents);
    return permissionHeld({ permission, mediaType: details.mediaType, requestingUrl: details.requestingUrl || requestingOrigin, topUrl, memory: host.memory });
  });

  // Devices: no chooser, no grant.
  ses.setDevicePermissionHandler(() => false);
  ses.setUSBProtectedClassesHandler(() => []);
  ses.setBluetoothPairingHandler((_details, callback) => callback({ confirmed: false }));
  for (const name of REFUSED_EVENTS) {
    ses.on(name, (event, _details, callback) => {
      event.preventDefault();
      callback?.("");
    });
  }

  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    const tab = request.frame ? host.tabOfFrame(request.frame) : null;
    // Only a click may start a screen share, and only in one of the browser's tabs.
    if (!tab || !request.userGesture) return callback(null);
    let pick = null;
    try {
      pick = await host.pickScreen({ tabId: tab.id, origin: shownOrigin(request.securityOrigin), audio: request.audioRequested, frame: request.frame });
    } catch (err) {
      log(`screen share picker: ${err.message}`);
    }
    if (!pick) return callback(null);
    if (pick.kind === "tab") return callback({ video: request.frame, ...(request.audioRequested ? { audio: request.frame } : {}) });
    return callback(pick.source ? { video: pick.source } : null);
  });

  // A certificate Chromium does not trust stays untrusted: -3 is "use the built-in verdict". There is no way past it.
  ses.setCertificateVerifyProc((_request, callback) => callback(-3));

  const resolved = new Map();
  /** What kind of address a name is, asking the resolver for names (a page's own DNS trick, a name that points at 127.0.0.1). */
  async function classOf(hostname) {
    const literal = addressClass(hostname);
    if (literal !== "public" || /^[\d.]+$|^\[|:/.test(hostname)) return literal;
    const hit = resolved.get(hostname);
    if (hit && now() - hit.at < RESOLVE_TTL_MS) return hit.klass;
    let klass = "public";
    try {
      const found = await host.resolve?.(hostname);
      for (const a of found ?? []) {
        const k = addressClass(a);
        if (k === "loopback") klass = "loopback";
        else if (k === "private" && klass !== "loopback") klass = "private";
      }
    } catch {
      // the request itself will fail if the name does not resolve
    }
    if (resolved.size > 500) resolved.clear();
    resolved.set(hostname, { klass, at: now() });
    return klass;
  }

  ses.webRequest.onBeforeRequest(async (details, callback) => {
    let cancel = false;
    let reason = null;
    try {
      ({ cancel, reason } = await judge(details));
    } catch (err) {
      // When the check itself fails the request does not go out.
      cancel = true;
      reason = `check failed: ${err.message}`;
    }
    host.trace?.(details, cancel ? `cancelled: ${reason}` : "allowed");
    callback({ cancel });
  });

  async function judge(details) {
    const url = String(details.url);
    // An out-of-date build opens no site (until the person says so for this run).
    if (host.gate().state === "block") {
      host.blocked({ kind: "age", tabId: details.webContentsId });
      return { cancel: true, reason: "build too old" };
    }
    if (/^(data|blob|about):/i.test(url)) return { cancel: false };
    if (!/^(https?|wss?):/i.test(url)) return { cancel: true, reason: "scheme" };
    // A top-level http page needs the person's yes for that site (a redirect or a script cannot skip will-navigate).
    if (details.resourceType === "mainFrame" && /^http:/i.test(url)) {
      const ok = tabNavigation(url, { httpAllowed: host.httpAllowed }).ok;
      if (!ok) {
        host.blocked({ kind: "http", tabId: details.webContentsId, url });
        return { cancel: true, reason: "http not allowed" };
      }
    }
    let u;
    try {
      u = new URL(url);
    } catch {
      return { cancel: true, reason: "bad address" };
    }
    const top = host.topFor(details);
    const topPublic = !top || addressClass(hostnameOf(top)) === "public";
    // Names are looked up only when the answer could matter: a page on the internet, or one of the board's ports.
    const ports = host.boardPorts();
    const needsLookup = (topPublic || ports.length > 0) && addressClass(u.hostname) === "public";
    const targetClass = needsLookup ? await classOf(u.hostname) : null;
    const block = networkBlock({ url, top, boardPorts: ports, allowedSites: host.allowedSites, targetClass });
    if (block) {
      host.blocked({ kind: block.why, tabId: details.webContentsId, site: block.site, host: u.host, reason: block.reason });
      return { cancel: true, reason: block.reason };
    }
    return { cancel: false };
  }

  return ses;
}

/**
 * Whether a WebContents is where it belongs: a tab on the browser's own
 * session, anything else (an app window, the tray, a popup the app did not
 * make) not on it. Returns a sentence about what is wrong, or null.
 */
export function sessionViolation({ isTab, onBrowserSession, onDefaultSession }) {
  if (isTab && !onBrowserSession) return "a browser tab is not on the browser's session";
  if (isTab && onDefaultSession) return "a browser tab is on the app's own session";
  if (!isTab && onBrowserSession) return "a window outside the browser is on the browser's session";
  return null;
}

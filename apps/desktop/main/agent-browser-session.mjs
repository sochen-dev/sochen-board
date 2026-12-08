/**
 * The network session of one task's agent tabs: every handler set before the
 * first tab loads, denying by default, as the person's browser's session does
 * (browser-session.mjs) but stricter, because no person sits behind these
 * tabs and nothing in them is ever "allowed for this run".
 *
 * The session is in memory (a name with no "persist:"), one per task, and
 * its data is cleared when the task ends.
 *
 * What it decides, at the network layer, so a redirect or a script is judged
 * like a page's first request:
 *  - permissions, devices, MIDI, screen share: all refused, nothing asked;
 *  - requests: cancelled when they go to the board's own ports, to this
 *    computer or the person's network (except the task's own dev server), to
 *    a site that is off, or over plain http; a form sent to a public site is
 *    held until the person says yes;
 *  - certificates: Chromium's verdict stands, no way around a bad one;
 *  - downloads: refused (the host is told, to tell the agent).
 *
 * `host` is agent-browser.mjs (or a fake in a test). Nothing here opens a window.
 */
import { addressClass } from "./browser-policy.mjs";
import { agentRequest } from "./agent-browser-policy.mjs";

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

/** How long a name's address is remembered, so a page with many requests asks the resolver once. */
const RESOLVE_TTL_MS = 30_000;

/**
 * Set the session up. `host` supplies:
 *   tabOf(contents)        the agent tab for a WebContents, or null
 *   tabOfId(id)            the same by WebContents id (a request's webContentsId)
 *   devOrigins()           Set of the task's own dev server origins, now
 *   boardPorts()           ports the board listens on
 *   settings()             the agent browser's settings now
 *   resolve(host)          addresses a name points at, or null
 *   allowedOrigins()      Set of public origins the person allowed for this task (a page of another origin waits for them)
 *   askForm(details, tab, kind)  holds a form submission ("form") or a first visit to a new site ("navigate") for the person; resolves true to go on
 *   blocked(tab, info)     told when a request was cancelled, for the agent's next answer
 *   refused(tab, what)     told when a permission or download was refused
 *   live()                 whether this task may browse now (false once the person stopped it)
 *   refine(verdict, { details, url, tab })  optional: a handed-over tab's own say on a verdict that was not a block
 *   marked()               whether the task holds page text from a handed-over tab (agentRequest's `marked`)
 *   trace(details, verdict) optional: every request, for the recorded-requests check
 */
export function configureAgentSession(ses, host, { log = () => {}, now = Date.now } = {}) {
  // Nothing is asked and nothing is granted: a page that wants the camera, the location, notifications or a device is told no.
  ses.setPermissionRequestHandler((contents, permission, callback) => {
    const tab = contents ? host.tabOf(contents) : null;
    if (tab) host.refused?.(tab, `a page asked for "${permission}", which agents are never given`);
    callback(false);
  });
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.setUSBProtectedClassesHandler(() => []);
  ses.setBluetoothPairingHandler((_details, callback) => callback({ confirmed: false }));
  for (const name of REFUSED_EVENTS) {
    ses.on(name, (event, _details, callback) => {
      event.preventDefault();
      callback?.("");
    });
  }
  ses.setDisplayMediaRequestHandler((_request, callback) => callback(null));
  // A certificate Chromium does not trust stays untrusted: -3 is "use the built-in verdict". There is no way past it.
  ses.setCertificateVerifyProc((_request, callback) => callback(-3));

  const resolved = new Map();
  /** What kind of address a name is, asking the resolver for names (a name that points at 127.0.0.1, or at the person's router). */
  async function classOf(hostname) {
    const literal = addressClass(hostname);
    if (literal !== "public" || /^[\d.]+$|^\[|:/.test(hostname)) return literal;
    const hit = resolved.get(hostname);
    if (hit && now() - hit.at < RESOLVE_TTL_MS) return hit.klass;
    let klass = "public";
    try {
      for (const a of (await host.resolve?.(hostname)) ?? []) {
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
    const tab = host.tabOfId(details.webContentsId);
    // A request from anything that is not one of this task's tabs does not go out, and none goes out once the person stopped the task.
    if (!tab || !host.live()) return { cancel: true, reason: "not an agent tab" };
    const url = String(details.url);
    let hostname = "";
    try {
      hostname = new URL(url).hostname;
    } catch {
      // judged below as a bad address
    }
    const ports = host.boardPorts();
    const devOrigins = host.devOrigins();
    // Names are looked up only when the answer could matter: not for the dev server's own origin, which is matched by name.
    const needsLookup = addressClass(hostname) === "public" && /^https?:|^wss?:/i.test(url);
    const targetClass = needsLookup ? await classOf(hostname) : null;
    const top = details.resourceType === "mainFrame" ? url : tab.url;
    let verdict = agentRequest({ url, method: details.method, resourceType: details.resourceType, top, devOrigins, allowedOrigins: host.allowedOrigins?.() ?? null, boardPorts: ports, targetClass, settings: host.settings(), marked: host.marked?.() === true });
    // A handed-over tab's session refines the verdict with where its handover is (signing in, armed, paused); a block stands.
    if (verdict.action !== "block" && host.refine) verdict = host.refine(verdict, { details, url, tab });
    if (verdict.action === "block") {
      host.blocked?.(tab, { ...verdict, url, resourceType: details.resourceType });
      return { cancel: true, reason: verdict.reason };
    }
    if (verdict.action === "ask") {
      const send = await host.askForm(details, tab, verdict.kind);
      if (!send) {
        host.blocked?.(tab, { why: verdict.kind, reason: verdict.kind === "navigate" ? "the person did not allow this address to be opened" : "the person did not allow this form to be sent", url, resourceType: details.resourceType });
        return { cancel: true, reason: `${verdict.kind} not allowed` };
      }
    }
    return { cancel: false };
  }

  return ses;
}

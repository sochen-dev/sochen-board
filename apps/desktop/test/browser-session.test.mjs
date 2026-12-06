import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { BROWSER_PARTITION, permissionKey } from "../main/browser-policy.mjs";
import { REFUSED_EVENTS, REQUIRED_SETUP, configureBrowserSession, sessionViolation } from "../main/browser-session.mjs";
import { browserGate } from "../main/build-age.mjs";

/** A session that records what was set on it, and can play the events back. */
function fakeSession() {
  const calls = new Set();
  const events = new Map();
  const ses = { handlers: {}, events };
  const record = (name) => (fn) => {
    calls.add(name);
    ses.handlers[name] = fn;
  };
  for (const name of ["setPermissionRequestHandler", "setPermissionCheckHandler", "setDevicePermissionHandler", "setDisplayMediaRequestHandler", "setBluetoothPairingHandler", "setUSBProtectedClassesHandler", "setCertificateVerifyProc"]) ses[name] = record(name);
  ses.webRequest = { onBeforeRequest: record("webRequest.onBeforeRequest") };
  ses.on = (name, fn) => events.set(name, fn);
  ses.calls = calls;
  return ses;
}

function fakeHost(over = {}) {
  const asked = [];
  const blocked = [];
  const memory = new Map();
  const tab = { id: 7 };
  const host = {
    asked,
    log: blocked,
    memory,
    tabOf: (c) => (c.owned ? tab : null),
    tabOfFrame: (f) => (f.owned ? tab : null),
    topUrl: (c) => c.top ?? "https://slack.com/client",
    ask: async (p) => {
      asked.push(p);
      return host.answer ?? "allow";
    },
    remember: (kind, requesting, top, value) => memory.set(permissionKey(kind, requesting, top), value),
    pickScreen: async () => host.pick ?? null,
    boardPorts: () => [4100],
    allowedSites: new Set(),
    httpAllowed: new Set(),
    topFor: (d) => d.top ?? "https://example.com/",
    gate: () => browserGate(0),
    blocked: (info) => blocked.push(info),
    resolve: async (name) => (name === "rebound.example" ? ["127.0.0.1"] : ["93.184.216.34"]),
    ...over,
  };
  return host;
}

const request = (ses, details) => new Promise((resolve) => ses.handlers["webRequest.onBeforeRequest"](details, resolve));
const permission = (ses, contents, name, details) => new Promise((resolve) => ses.handlers.setPermissionRequestHandler(contents, name, resolve, details));

test("every handler a new session lacks is set before a tab loads, and the device choosers are cancelled", () => {
  const ses = fakeSession();
  configureBrowserSession(ses, fakeHost());
  assert.deepEqual([...ses.calls].sort(), [...REQUIRED_SETUP].sort());
  for (const name of REFUSED_EVENTS) {
    assert.ok(ses.events.has(name), name);
    let prevented = false;
    let answer = "unset";
    ses.events.get(name)({ preventDefault: () => (prevented = true) }, {}, (v) => (answer = v));
    assert.equal(prevented, true);
    assert.equal(answer, "");
  }
  assert.equal(ses.handlers.setDevicePermissionHandler({}), false);
  assert.deepEqual(ses.handlers.setUSBProtectedClassesHandler({}), []);
  let pairing;
  ses.handlers.setBluetoothPairingHandler({}, (r) => (pairing = r));
  assert.deepEqual(pairing, { confirmed: false });
});

test("no way past a bad certificate: the built-in verdict stands", () => {
  const ses = fakeSession();
  configureBrowserSession(ses, fakeHost());
  let verdict;
  ses.handlers.setCertificateVerifyProc({ hostname: "expired.example", verificationResult: "net::ERR_CERT_DATE_INVALID" }, (v) => (verdict = v));
  assert.equal(verdict, -3);
});

test("permissions: a contents that is not a browser tab is refused; a tab is asked, once per site, in the app's own page", async () => {
  const ses = fakeSession();
  const host = fakeHost();
  configureBrowserSession(ses, host);
  assert.equal(await permission(ses, { owned: false }, "notifications", {}), false);
  assert.equal(await permission(ses, null, "notifications", {}), false);
  const tab = { owned: true };
  assert.equal(await permission(ses, tab, "geolocation", { requestingUrl: "https://slack.com/client" }), false, "location is dropped");
  assert.equal(host.asked.length, 0);
  assert.equal(await permission(ses, tab, "media", { mediaTypes: ["audio"], requestingUrl: "https://slack.com/client", isMainFrame: true }), true);
  assert.equal(host.asked.length, 1);
  assert.deepEqual({ ...host.asked[0], tabId: undefined }, { kind: "permission", tabId: undefined, kinds: ["microphone"], origin: "slack.com", top: "slack.com", embedded: false });
  // Remembered for this run: no second prompt, and the synchronous check agrees.
  assert.equal(await permission(ses, tab, "media", { mediaTypes: ["audio"], requestingUrl: "https://slack.com/other" }), true);
  assert.equal(host.asked.length, 1);
  assert.equal(ses.handlers.setPermissionCheckHandler(tab, "media", "https://slack.com", { mediaType: "audio", requestingUrl: "https://slack.com/x" }), true);
  assert.equal(ses.handlers.setPermissionCheckHandler(tab, "media", "https://slack.com", { mediaType: "video", requestingUrl: "https://slack.com/x" }), false);
  assert.equal(ses.handlers.setPermissionCheckHandler({ owned: false }, "media", "https://slack.com", { mediaType: "audio" }), false);
  // A frame from another site, in the same page, is asked about itself and shown as embedded.
  host.answer = "deny";
  assert.equal(await permission(ses, tab, "media", { mediaTypes: ["audio"], requestingUrl: "https://ads.example/f", isMainFrame: false }), false);
  assert.equal(host.asked.length, 2);
  assert.equal(host.asked[1].embedded, true);
  assert.equal(host.asked[1].origin, "ads.example");
  // A no is remembered too.
  assert.equal(await permission(ses, tab, "media", { mediaTypes: ["audio"], requestingUrl: "https://ads.example/f", isMainFrame: false }), false);
  assert.equal(host.asked.length, 2);
});

test("a prompt that fails answers no", async () => {
  const ses = fakeSession();
  configureBrowserSession(ses, fakeHost({ ask: async () => { throw new Error("window gone"); } }));
  assert.equal(await permission(ses, { owned: true }, "notifications", { requestingUrl: "https://slack.com/" }), false);
});

test("screen share needs a click in a browser tab and the app's picker; the tab or a chosen screen is what is shared", async () => {
  const ses = fakeSession();
  const host = fakeHost();
  configureBrowserSession(ses, host);
  const share = (request) => new Promise((resolve) => ses.handlers.setDisplayMediaRequestHandler(request, resolve));
  const frame = { owned: true };
  assert.equal(await share({ frame, userGesture: false, securityOrigin: "https://meet.example", audioRequested: false }), null);
  assert.equal(await share({ frame: { owned: false }, userGesture: true, securityOrigin: "https://meet.example" }), null);
  assert.equal(await share({ frame: null, userGesture: true, securityOrigin: "https://meet.example" }), null);
  assert.equal(await share({ frame, userGesture: true, securityOrigin: "https://meet.example" }), null, "the person closed the picker");
  host.pick = { kind: "tab" };
  assert.deepEqual(await share({ frame, userGesture: true, securityOrigin: "https://meet.example", audioRequested: true }), { video: frame, audio: frame });
  host.pick = { kind: "source", source: { id: "screen:0" } };
  assert.deepEqual(await share({ frame, userGesture: true, securityOrigin: "https://meet.example" }), { video: { id: "screen:0" } });
  // The display-capture permission itself defers to the picker.
  assert.equal(await permission(ses, { owned: true }, "display-capture", { isMainFrame: true }), true);
  assert.equal(await permission(ses, { owned: false }, "display-capture", { isMainFrame: true }), false);
});

test("requests: the board's ports and the person's network are cancelled for a page on the internet", async () => {
  const ses = fakeSession();
  const host = fakeHost();
  configureBrowserSession(ses, host);
  const go = (url, extra = {}) => request(ses, { url, resourceType: "xhr", webContentsId: 1, ...extra });
  assert.deepEqual(await go("https://example.com/api"), { cancel: false });
  assert.deepEqual(await go("http://127.0.0.1:4100/relay"), { cancel: true });
  assert.deepEqual(await go("http://localhost:4100/"), { cancel: true });
  assert.deepEqual(await go("http://[::1]:4100/"), { cancel: true });
  assert.deepEqual(await go("http://192.168.1.1/admin"), { cancel: true });
  assert.deepEqual(await go("http://localhost:3000/"), { cancel: true });
  assert.deepEqual(await go("https://rebound.example/x"), { cancel: true }, "a name that points at this computer");
  assert.deepEqual(await go("https://rebound.example:4100/x", { top: "http://localhost:3000/" }), { cancel: true }, "even from a local page");
  assert.deepEqual(await go("http://localhost:3000/", { top: "http://localhost:3000/" }), { cancel: false }, "a dev server's own page");
  assert.deepEqual(await go("file:///etc/passwd"), { cancel: true });
  assert.deepEqual(await go("ftp://example.com/x"), { cancel: true });
  assert.deepEqual(await go("data:text/plain,x"), { cancel: false });
  assert.deepEqual(await go("blob:https://example.com/1"), { cancel: false });
  assert.equal(host.log.filter((b) => b.kind === "board").length, 4);
  assert.equal(host.log.find((b) => b.kind === "private").site, "https://example.com");
  // Allowed for that site this run:
  host.allowedSites.add("https://example.com");
  assert.deepEqual(await go("http://192.168.1.1/admin"), { cancel: false });
  assert.deepEqual(await go("http://127.0.0.1:4100/relay"), { cancel: true }, "the board's ports stay shut");
});

test("requests: http is for a site the person allowed; nothing opens when the build is too old", async () => {
  const ses = fakeSession();
  const host = fakeHost();
  configureBrowserSession(ses, host);
  const top = (url) => request(ses, { url, resourceType: "mainFrame", webContentsId: 1, top: url });
  assert.deepEqual(await top("http://example.com/"), { cancel: true });
  assert.equal(host.log.at(-1).kind, "http");
  host.httpAllowed.add("http://example.com");
  assert.deepEqual(await top("http://example.com/"), { cancel: false });
  host.gate = () => browserGate(75);
  assert.deepEqual(await top("https://example.com/"), { cancel: true });
  assert.equal(host.log.at(-1).kind, "age");
  host.gate = () => browserGate(75, { override: true });
  assert.deepEqual(await top("https://example.com/"), { cancel: false });
});

test("a failed check cancels the request instead of letting it through", async () => {
  const ses = fakeSession();
  configureBrowserSession(ses, fakeHost({ gate: () => { throw new Error("boom"); } }));
  assert.deepEqual(await request(ses, { url: "https://example.com/", resourceType: "mainFrame" }), { cancel: true });
});

test("a tab is on the browser's session and nothing else is", () => {
  assert.equal(sessionViolation({ isTab: true, onBrowserSession: true, onDefaultSession: false }), null);
  assert.equal(sessionViolation({ isTab: false, onBrowserSession: false, onDefaultSession: true }), null);
  assert.match(sessionViolation({ isTab: true, onBrowserSession: false, onDefaultSession: true }), /tab is not on the browser/);
  assert.match(sessionViolation({ isTab: false, onBrowserSession: true, onDefaultSession: false }), /outside the browser/);
});

test("the source: the browser's partition is named in one place, in memory, and only the browser's files use it", () => {
  const main = new URL("../main/", import.meta.url);
  const users = readdirSync(main).filter((f) => f.endsWith(".mjs") && readFileSync(new URL(f, main), "utf8").includes("BROWSER_PARTITION"));
  assert.deepEqual(users.sort(), ["browser-policy.mjs", "browser.mjs"].sort());
  assert.equal(BROWSER_PARTITION.startsWith("persist:"), false);
  // No other file spells the partition's name out.
  for (const f of readdirSync(main).filter((f) => f.endsWith(".mjs") && f !== "browser-policy.mjs")) {
    assert.doesNotMatch(readFileSync(new URL(f, main), "utf8"), /["'`]sochen-browser["'`]/, f);
  }
  // Every tab names the browser's session itself, and has no preload.
  const browser = readFileSync(new URL("browser.mjs", main), "utf8");
  assert.match(browser, /new WebContentsView\(\{ webPreferences: tabPreferences\(/);
  assert.doesNotMatch(browser, /preload\s*:/);
  // No window of the app asks for it by partition or session.
  const index = readFileSync(new URL("index.mjs", main), "utf8");
  assert.doesNotMatch(index, /partition:/);
  assert.doesNotMatch(index, /new BrowserWindow\([^)]*session/s);
});

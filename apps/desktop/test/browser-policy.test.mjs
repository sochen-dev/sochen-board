import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BROWSER_PARTITION, addressClass, cleanBrowserSettings, downloadFolderOk, externalLaunch, interpretAddress, isPersistentPartition, networkBlock, permissionDecision, permissionHeld, permissionKey, popupAllowed, safeFileName, shareChoices, systemBrowserUrl, tabNavigation, uniqueName,
} from "../main/browser-policy.mjs";
import { browserGate } from "../main/build-age.mjs";

test("the browser's partition is in memory, so logins are forgotten on quit", () => {
  assert.equal(isPersistentPartition(BROWSER_PARTITION), false);
  assert.equal(isPersistentPartition("persist:browser"), true);
});

test("a tab loads https, and http only for a site the person allowed this run", () => {
  assert.deepEqual(tabNavigation("https://example.com/a?b=1"), { ok: true });
  assert.deepEqual(tabNavigation("about:blank"), { ok: true });
  assert.equal(tabNavigation("http://example.com/").kind, "http");
  assert.deepEqual(tabNavigation("http://example.com/x", { httpAllowed: new Set(["http://example.com"]) }), { ok: true });
  assert.equal(tabNavigation("http://example.com:8080/", { httpAllowed: new Set(["http://example.com"]) }).kind, "http", "another port is another origin");
});

test("script, file, data, devtools and browser-internal addresses are never opened", () => {
  for (const u of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,<b>x", "chrome://settings", "devtools://devtools/bundled/x.html", "view-source:https://example.com", "blob:https://example.com/1", "about:srcdoc", "about:config", "filesystem:https://example.com/x", "ftp://example.com/", "not an address"]) {
    const r = tabNavigation(u);
    assert.equal(r.ok, false, u);
    assert.notEqual(r.kind, "http", u);
  }
  assert.equal(tabNavigation("https://user:pw@example.com/").ok, false);
});

test("a frame inside a page may be built from a data, blob or srcdoc address; the top frame may not", () => {
  for (const u of ["data:text/html,hi", "blob:https://example.com/1", "about:srcdoc"]) {
    assert.equal(tabNavigation(u, { isMainFrame: false }).ok, true, u);
    assert.equal(tabNavigation(u, { isMainFrame: true }).ok, false, u);
  }
  assert.equal(tabNavigation("javascript:1", { isMainFrame: false }).ok, false);
  assert.equal(tabNavigation("file:///x", { isMainFrame: false }).ok, false);
});

test("mailto:, slack:, vscode: and ms-*: are external: asked about every time, with the whole address", () => {
  for (const [u, scheme] of [["mailto:a@b.c", "mailto"], ["slack://channel?team=T1", "slack"], ["vscode://file/etc/hosts", "vscode"], ["ms-settings:network", "ms-settings"], ["ms-msdt:/id", "ms-msdt"]]) {
    assert.equal(tabNavigation(u).kind, "external", u);
    const launch = externalLaunch(u);
    assert.equal(launch.scheme, scheme);
    assert.equal(launch.shown, u);
  }
  for (const u of ["javascript:1", "file:///x", "https://example.com", "http://example.com", "data:text/plain,x", "about:blank", "mailto:a\nb", `slack://${"a".repeat(3000)}`, ""]) assert.equal(externalLaunch(u), null, u);
});

test("the address bar: addresses, hosts, search, and nothing that skips the allow-list", () => {
  assert.equal(interpretAddress("https://example.com/a").url, "https://example.com/a");
  assert.equal(interpretAddress("example.com/docs").url, "https://example.com/docs");
  assert.equal(interpretAddress("localhost:3000").url, "https://localhost:3000/");
  assert.equal(interpretAddress("http://192.168.1.1/").url, "http://192.168.1.1/");
  const search = interpretAddress("how to rebase");
  assert.equal(search.searched, true);
  assert.equal(search.url, "https://duckduckgo.com/?q=how%20to%20rebase");
  assert.equal(interpretAddress("cats", { engine: "google" }).url, "https://www.google.com/search?q=cats");
  assert.equal(interpretAddress("cats", { engine: "custom", custom: "https://s.example/?q=%s" }).url, "https://s.example/?q=cats");
  assert.equal(interpretAddress("cats", { engine: "custom", custom: "http://s.example/?q=%s" }).url, "https://duckduckgo.com/?q=cats", "a custom engine must be https");
  for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "mailto:a@b.c", "data:text/html,x", "chrome://gpu", "", "   "]) assert.ok(interpretAddress(bad).error, bad);
  // Typed text that is not a host is a search, never a scheme.
  assert.equal(interpretAddress("javascript:1").searched, true);
});

test("address classes: loopback, private ranges, IPv6, and the mapped forms", () => {
  const cases = {
    "127.0.0.1": "loopback", "127.9.9.9": "loopback", localhost: "loopback", "a.localhost": "loopback", "[::1]": "loopback", "::1": "loopback", "0.0.0.0": "loopback",
    "10.0.0.5": "private", "172.16.0.1": "private", "172.31.255.255": "private", "192.168.0.10": "private", "169.254.169.254": "private", "fc00::1": "private", "fd12:3456::1": "private", "fe80::1": "private", "[fe80::1]": "private",
    "::ffff:127.0.0.1": "loopback", "::ffff:7f00:1": "loopback", "::ffff:192.168.1.1": "private",
    "172.15.0.1": "public", "172.32.0.1": "public", "192.169.0.1": "public", "8.8.8.8": "public", "example.com": "public", "2001:db8::1": "public", "999.1.1.1": "public",
  };
  for (const [host, want] of Object.entries(cases)) assert.equal(addressClass(host), want, host);
});

test("board ports are refused for everyone; private ranges for a public page unless allowed", () => {
  const boardPorts = [4100, 4200];
  assert.equal(networkBlock({ url: "http://127.0.0.1:4100/x", top: "https://example.com/", boardPorts }).why, "board");
  assert.equal(networkBlock({ url: "http://localhost:4200/", top: "http://localhost:3000/", boardPorts }).why, "board", "even a local page");
  assert.equal(networkBlock({ url: "ws://[::1]:4100/", top: null, boardPorts }).why, "board");
  assert.equal(networkBlock({ url: "http://127.0.0.1:4101/", top: "http://localhost:3000/", boardPorts }), null, "another local port is a dev server");
  const priv = networkBlock({ url: "http://192.168.1.1/", top: "https://example.com/a", boardPorts });
  assert.equal(priv.why, "private");
  assert.equal(priv.site, "https://example.com");
  assert.equal(networkBlock({ url: "http://localhost:3000/", top: "https://example.com/", boardPorts }).why, "private");
  assert.equal(networkBlock({ url: "http://localhost:3000/", top: null, boardPorts }).why, "private", "an unknown page counts as public");
  assert.equal(networkBlock({ url: "http://10.0.0.2/", top: "https://example.com/", boardPorts, allowedSites: new Set(["https://example.com"]) }), null);
  assert.equal(networkBlock({ url: "http://10.0.0.2/", top: "https://other.example/", boardPorts, allowedSites: new Set(["https://example.com"]) }).why, "private");
  assert.equal(networkBlock({ url: "http://10.0.0.2/", top: "http://192.168.0.5/", boardPorts }), null, "a page on the network may talk to the network");
  assert.equal(networkBlock({ url: "https://example.com/x", top: "https://example.com/", boardPorts }), null);
  assert.equal(networkBlock({ url: "https://rebound.example/", top: "https://example.com/", boardPorts, targetClass: "loopback" }).why, "private", "a name that resolves to this computer");
  assert.equal(networkBlock({ url: "https://rebound.example:4100/", top: "https://example.com/", boardPorts, targetClass: "loopback" }).why, "board");
  assert.equal(networkBlock({ url: "data:text/plain,x", top: null, boardPorts }), null);
});

test("permissions: asked about only camera, microphone, notifications, fullscreen, clipboard read and screen share; the rest refused", () => {
  const memory = new Map();
  const ask = (permission, extra = {}) => permissionDecision({ permission, requestingUrl: "https://slack.com/a", topUrl: "https://slack.com/b", memory, ...extra });
  assert.deepEqual(ask("media", { mediaTypes: ["video", "audio"] }), { action: "ask", kinds: ["camera", "microphone"] });
  assert.deepEqual(ask("media", { mediaTypes: ["audio"] }), { action: "ask", kinds: ["microphone"] });
  assert.equal(ask("media", { mediaTypes: [] }).action, "deny");
  assert.equal(ask("notifications").action, "ask");
  assert.equal(ask("fullscreen").action, "ask");
  assert.equal(ask("clipboard-read").action, "ask");
  assert.equal(ask("display-capture").action, "ask");
  assert.equal(ask("clipboard-sanitized-write").action, "allow");
  for (const p of ["geolocation", "geolocation-approximate", "hid", "usb", "serial", "bluetooth", "midi", "midiSysex", "openExternal", "pointerLock", "window-management", "idle-detection", "local-fonts", "fileSystem", "storage-access", "top-level-storage-access", "local-network-access", "loopback-network", "mediaKeySystem", "sensors", "unknown", "something-new"]) {
    assert.equal(ask(p).action, "deny", p);
  }
});

test("a permission is remembered for the requesting origin AND the page it is in, not for the tab", () => {
  const memory = new Map();
  memory.set(permissionKey("microphone", "https://slack.com/x", "https://slack.com/y"), "allow");
  const base = { permission: "media", mediaTypes: ["audio"], memory };
  assert.equal(permissionDecision({ ...base, requestingUrl: "https://slack.com/z", topUrl: "https://slack.com/" }).action, "allow");
  // An ad frame inside Slack's page asks for itself.
  assert.equal(permissionDecision({ ...base, requestingUrl: "https://ads.example/f", topUrl: "https://slack.com/" }).action, "ask");
  // Slack's frame inside another site's page asks again.
  assert.equal(permissionDecision({ ...base, requestingUrl: "https://slack.com/z", topUrl: "https://evil.example/" }).action, "ask");
  // The synchronous check agrees.
  assert.equal(permissionHeld({ permission: "media", mediaType: "audio", requestingUrl: "https://slack.com/", topUrl: "https://slack.com/", memory }), true);
  assert.equal(permissionHeld({ permission: "media", mediaType: "video", requestingUrl: "https://slack.com/", topUrl: "https://slack.com/", memory }), false);
  assert.equal(permissionHeld({ permission: "media", mediaType: "audio", requestingUrl: "https://ads.example/", topUrl: "https://slack.com/", memory }), false);
  assert.equal(permissionHeld({ permission: "geolocation", requestingUrl: "https://slack.com/", topUrl: "https://slack.com/", memory }), false);
  // A "no" stays a no; with camera allowed and microphone denied, a request for both is denied.
  memory.set(permissionKey("camera", "https://slack.com/", "https://slack.com/"), "allow");
  memory.set(permissionKey("microphone", "https://slack.com/", "https://slack.com/"), "deny");
  assert.equal(permissionDecision({ permission: "media", mediaTypes: ["video", "audio"], requestingUrl: "https://slack.com/", topUrl: "https://slack.com/", memory }).action, "deny");
});

test("the screen picker leaves the board's own windows out unless asked", () => {
  const sources = [{ id: "screen:0" }, { id: "window:board" }, { id: "window:other" }];
  assert.deepEqual(shareChoices(sources, { own: ["window:board"] }).map((s) => s.id), ["screen:0", "window:other"]);
  assert.equal(shareChoices(sources, { own: ["window:board"], includeBoard: true }).length, 3);
});

test("downloads: names are made safe, risky types flagged, folders limited", () => {
  assert.equal(safeFileName("../../etc/passwd"), "passwd");
  assert.equal(safeFileName("C:\\Windows\\evil.exe"), "evil.exe");
  assert.equal(safeFileName("a<b>:c.txt"), "a_b__c.txt");
  assert.equal(safeFileName("CON.txt"), "download-CON.txt");
  assert.equal(safeFileName("..."), "download");
  assert.equal(safeFileName(""), "download");
  assert.ok(safeFileName(`${"x".repeat(300)}.pdf`).endsWith(".pdf"));
  assert.ok(safeFileName(`${"x".repeat(300)}.pdf`).length <= 120);
  assert.equal(uniqueName("a.txt", (n) => ["a.txt", "a (1).txt"].includes(n)), "a (2).txt");
  const ok = { dataDir: "/home/u/.config/sochen", repos: ["/home/u/code/app"], sochenDir: "/home/u/.sochen" };
  assert.equal(downloadFolderOk("/home/u/Downloads", ok), true);
  assert.equal(downloadFolderOk("/home/u/code/app/dist", ok), false);
  assert.equal(downloadFolderOk("/home/u/.sochen/x", ok), false);
  assert.equal(downloadFolderOk("/home/u/.config/sochen", ok), false);
  assert.equal(downloadFolderOk("/home/u", ok), false, "a folder that holds a repo is not a place for a page's files");
  assert.equal(downloadFolderOk("relative/dir", ok), false);
});

test("popups need a click, and a tab may have only a few open", () => {
  const now = 100_000;
  assert.equal(popupAllowed({ open: 0, lastGesture: now - 500, now }).ok, true);
  assert.equal(popupAllowed({ open: 0, lastGesture: now - 5_000, now }).ok, false);
  assert.equal(popupAllowed({ open: 0, lastGesture: 0, now }).ok, false);
  assert.equal(popupAllowed({ open: 4, lastGesture: now, now }).ok, false);
});

test("settings are checked: engine, minutes, tab cap, pinned addresses", () => {
  const s = cleanBrowserSettings({ searchEngine: "nope", discardMinutes: 9999, maxTabs: 1, pinned: ["https://a.example/", "http://b.example/", "javascript:1", "https://a.example/", "https://u:p@c.example/"], dockWidth: 5, extra: 1 });
  assert.equal(s.searchEngine, "duckduckgo");
  assert.equal(s.discardMinutes, 240);
  assert.equal(s.maxTabs, 2);
  assert.equal(s.dockWidth, 320);
  assert.deepEqual(s.pinned, ["https://a.example/"]);
  assert.equal("extra" in s, false);
  assert.equal(cleanBrowserSettings({ discardMinutes: 0 }).discardMinutes, 0);
  assert.equal(cleanBrowserSettings({ searchEngine: "custom", searchCustom: "https://s.example/?q=%s" }).searchEngine, "custom");
  assert.equal(cleanBrowserSettings({ searchEngine: "custom", searchCustom: "nope" }).searchEngine, "duckduckgo");
  assert.deepEqual(cleanBrowserSettings({}).pinned, [], "no pinned tabs unless the person pins one");
});

test("build age: ok, a warning at 30 days, no sites at 60 unless the person allows it this run", () => {
  assert.equal(browserGate(null).state, "ok");
  assert.equal(browserGate(0).state, "ok");
  assert.equal(browserGate(29).state, "ok");
  assert.equal(browserGate(30).state, "warn");
  assert.equal(browserGate(59).state, "warn");
  assert.equal(browserGate(60).state, "block");
  assert.equal(browserGate(400).state, "block");
  assert.deepEqual(browserGate(61, { override: true }), { state: "warn", days: 61, overridden: true });
});

test("Open in your browser hands over an https address and nothing else", () => {
  assert.equal(systemBrowserUrl("https://example.com/a?b=1#c"), "https://example.com/a?b=1#c");
  for (const u of ["http://example.com/", "mailto:a@b.c", "javascript:alert(1)", "file:///etc/passwd", "https://user:pw@example.com/", "slack://x", "", null, `https://example.com/${"a".repeat(2100)}`]) assert.equal(systemBrowserUrl(u), null, String(u));
});

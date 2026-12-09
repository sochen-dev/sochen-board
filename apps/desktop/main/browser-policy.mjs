/**
 * The rules of the in-app browser, as plain functions with no Electron in
 * them, so each one can be tested on its own: which addresses a tab may
 * load, what the address bar does with typed text, which requests a page
 * may not make (the board's own ports, the person's network), who may be
 * asked for the camera, which files may be saved where.
 *
 * browser-session.mjs and browser.mjs apply them; nothing here touches a
 * window, a session or the disk.
 */
import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * The browser's own network session. No "persist:" prefix: cookies, local
 * storage and the cache live in memory and are gone when the app quits,
 * on Windows and Linux alike. Nothing else in the app may use this name.
 */
export const BROWSER_PARTITION = "sochen-browser";

/** True for a partition name that would put the session on disk. */
export const isPersistentPartition = (name) => String(name ?? "").startsWith("persist:");

// ── What a tab may load ──────────────────────────────────────────────

/** Schemes that are never opened, in a tab or through the system: they run code or read this computer. */
const NEVER = new Set(["javascript:", "file:", "data:", "chrome:", "devtools:", "view-source:", "blob:", "filesystem:", "chrome-extension:", "chrome-untrusted:", "chrome-error:", "ftp:", "ws:", "wss:"]);

/** Longest address shown in a prompt or accepted from a page. */
export const MAX_URL = 2_000;

function parse(url) {
  try {
    return new URL(String(url));
  } catch {
    return null;
  }
}

/**
 * Whether a tab may go to `url`.
 *
 *  - Top-level: `https:` and `about:blank`. `http:` only for an origin the
 *    person allowed for this run (`httpAllowed`, a Set of origins).
 *  - A frame inside a page may also hold `about:srcdoc`, `blob:` and `data:`
 *    (sites build frames from them); nothing else.
 *
 * Returns `{ ok: true }`, or `{ ok: false, why, kind }` with kind
 * `http` (could be allowed for this run), `external` (an app on this
 * computer handles it: ask before launching it) or `blocked`.
 */
export function tabNavigation(url, { isMainFrame = true, httpAllowed = new Set() } = {}) {
  const text = String(url ?? "");
  if (text.length > MAX_URL) return { ok: false, kind: "blocked", why: "that address is too long" };
  const u = parse(text);
  if (!u) return { ok: false, kind: "blocked", why: "that is not an address" };
  if (u.href === "about:blank") return { ok: true };
  if (!isMainFrame && (u.href === "about:srcdoc" || u.protocol === "blob:" || u.protocol === "data:")) return { ok: true };
  if (u.protocol === "https:") return u.username || u.password ? { ok: false, kind: "blocked", why: "addresses with a name and password in them are not opened" } : { ok: true };
  if (u.protocol === "http:") {
    if (u.username || u.password) return { ok: false, kind: "blocked", why: "addresses with a name and password in them are not opened" };
    return httpAllowed.has(u.origin) ? { ok: true } : { ok: false, kind: "http", why: "this site does not use a secure connection (https)" };
  }
  if (NEVER.has(u.protocol) || u.protocol === "about:") return { ok: false, kind: "blocked", why: `${u.protocol} addresses are not opened here` };
  return { ok: false, kind: "external", why: `an app on this computer handles ${u.protocol} addresses`, scheme: u.protocol.slice(0, -1) };
}

/**
 * A link an app on this computer handles (mailto:, slack:, vscode:, ms-...:):
 * the cleaned address and its scheme for the prompt, or null when it must
 * not be offered at all. Some registered handlers run what their address
 * says, so the person is asked every time, with the whole address in view.
 */
export function externalLaunch(url) {
  const text = String(url ?? "").trim();
  if (!text || text.length > MAX_URL || /[\u0000-\u001f\u007f]/.test(text)) return null;
  const u = parse(text);
  if (!u || !/^[a-z][a-z0-9+.-]*:$/.test(u.protocol)) return null;
  if (NEVER.has(u.protocol) || u.protocol === "about:" || u.protocol === "http:" || u.protocol === "https:") return null;
  return { url: u.href, scheme: u.protocol.slice(0, -1), shown: text };
}

/**
 * The address to hand to the person's own browser ("Open in your browser"):
 * the page's https address with no name or password in it, or null. Nothing
 * else is ever launched this way; an http page or an app link is not.
 */
export function systemBrowserUrl(url) {
  const text = String(url ?? "");
  if (!text || text.length > MAX_URL) return null;
  const u = parse(text);
  return u && u.protocol === "https:" && !u.username && !u.password ? u.href : null;
}

// ── The address bar ──────────────────────────────────────────────────

export const SEARCH_ENGINES = {
  duckduckgo: { label: "DuckDuckGo", url: "https://duckduckgo.com/?q=%s" },
  startpage: { label: "Startpage", url: "https://www.startpage.com/do/search?q=%s" },
  brave: { label: "Brave Search", url: "https://search.brave.com/search?q=%s" },
  bing: { label: "Bing", url: "https://www.bing.com/search?q=%s" },
  google: { label: "Google", url: "https://www.google.com/search?q=%s" },
};
export const DEFAULT_ENGINE = "duckduckgo";

/** A search address the person typed in Settings: https only, with %s where the words go. */
export function validSearchTemplate(template) {
  const t = String(template ?? "").trim();
  if (t.length > 300 || (t.match(/%s/g) ?? []).length !== 1) return null;
  const u = parse(t.replace("%s", "x"));
  return u && u.protocol === "https:" && !u.username && !u.password ? t : null;
}

/** The address for a search, from the person's engine choice (`engine` a key or `{ custom }`). */
export function searchUrl(text, { engine = DEFAULT_ENGINE, custom = null } = {}) {
  const template = (engine === "custom" ? validSearchTemplate(custom) : null) ?? (SEARCH_ENGINES[engine] ?? SEARCH_ENGINES[DEFAULT_ENGINE]).url;
  return template.replace("%s", encodeURIComponent(String(text).trim()));
}

const LOOKS_LIKE_HOST = /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:.]+\]|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*)(?::\d{1,5})?(?:[/?#]\S*)?$/i;

/**
 * What the address bar does with what was typed. Returns
 * `{ url }` to load (`searched: true` when it is a search), or `{ error }`.
 * The result of `url` still goes through `tabNavigation`: typing never
 * skips the scheme allow-list.
 */
export function interpretAddress(input, { engine = DEFAULT_ENGINE, custom = null } = {}) {
  const text = String(input ?? "").trim();
  if (!text) return { error: "type an address or something to search for" };
  if (text.length > MAX_URL) return { error: "that is too long" };
  if (/^about:blank$/i.test(text)) return { url: "about:blank" };
  // "localhost:3000" and "example.com:8080" read as a scheme to a URL parser; they are a host and port.
  const hostAndPort = /^[^\s/?#:]+:\d{1,5}(?:[/?#]\S*)?$/.test(text);
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text);
  if (scheme && !hostAndPort) {
    const u = parse(text);
    if (!u) return { error: "that is not an address" };
    // A typed mailto: or slack: is not a page. It is refused here, not handed to the system.
    if (u.protocol !== "https:" && u.protocol !== "http:") return { error: `${u.protocol} addresses are not opened here; type a web address (https://...) or words to search for` };
    return { url: u.href };
  }
  if (!/\s/.test(text) && LOOKS_LIKE_HOST.test(text)) {
    const u = parse(`https://${text}`);
    if (u) return { url: u.href };
  }
  return { url: searchUrl(text, { engine, custom }), searched: true };
}

// ── Addresses on this computer and the person's network ──────────────

/**
 * What kind of address a host is: "loopback" (this computer), "private"
 * (a home or office network, link-local, unique-local), or "public". A name
 * that is not an address reads as "public" here; the caller resolves it
 * (`resolveHost`) and asks again for each address it finds.
 */
export function addressClass(host) {
  let h = String(host ?? "").toLowerCase().replace(/\.$/, "");
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h === "localhost" || h.endsWith(".localhost")) return "loopback";
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if ([a, b, Number(v4[3]), Number(v4[4])].some((n) => n > 255)) return "public";
    if (a === 127 || a === 0) return "loopback";
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)) return "private";
    return "public";
  }
  if (h.includes(":")) {
    // An IPv4 address inside an IPv6 one (::ffff:127.0.0.1, or its hex form ::ffff:7f00:1).
    const mapped = /^(?:0{0,4}:){0,5}(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h) ?? /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
    if (mapped) {
      const text = mapped.length === 3 ? [parseInt(mapped[1], 16) >> 8, parseInt(mapped[1], 16) & 255, parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255].join(".") : mapped[1];
      return addressClass(text);
    }
    if (h === "::1" || h === "::") return "loopback";
    const first = parseInt(h.split(":")[0] || "0", 16);
    if (Number.isNaN(first)) return "public";
    if ((first & 0xfe00) === 0xfc00) return "private"; // fc00::/7
    if ((first & 0xffc0) === 0xfe80) return "private"; // fe80::/10
    return "public";
  }
  return "public";
}

const hostOf = (url) => parse(url)?.hostname ?? "";
const portOf = (u) => Number(u.port || (u.protocol === "https:" || u.protocol === "wss:" ? 443 : 80));

/**
 * Whether a request from the browser must be cancelled because of where it
 * goes. `boardPorts` are the ports the board itself listens on (its pages,
 * the permission relay, the inbox tools, the hook listener, the context
 * server): those are refused whoever asks, the person's own typing too.
 * Any other address on this computer or the person's network is refused
 * for a page on the public internet, unless the person allowed that page's
 * site for this run (`allowedSites`, a Set of origins).
 *
 * `top` is the address of the page the request belongs to (null when
 * unknown, which counts as public). `targetClass` replaces the host's own
 * class when the caller resolved a name to an address.
 */
export function networkBlock({ url, top = null, boardPorts = [], allowedSites = new Set(), targetClass = null }) {
  const u = parse(url);
  if (!u || !["http:", "https:", "ws:", "wss:"].includes(u.protocol)) return null;
  const klass = targetClass ?? addressClass(u.hostname);
  if (klass === "loopback" && boardPorts.includes(portOf(u))) return { why: "board", reason: "that is one of Sochen Board's own ports" };
  if (klass === "public") return null;
  const topUrl = top ? parse(top) : null;
  // A page on this computer or the person's network talking to its own kind is ordinary (a task's dev server).
  if (topUrl && addressClass(topUrl.hostname) !== "public") return null;
  if (topUrl && allowedSites.has(topUrl.origin)) return null;
  return { why: "private", reason: klass === "loopback" ? "a page on the internet tried to reach this computer" : "a page on the internet tried to reach a device on your network", site: topUrl?.origin ?? null, host: u.host };
}

// ── Permissions ──────────────────────────────────────────────────────

/** What the person is asked about, per site, for this run. Everything else is refused. */
export const ASKED = ["camera", "microphone", "notifications", "fullscreen", "clipboard-read", "screen"];

const LABEL = { camera: "use your camera", microphone: "use your microphone", notifications: "show notifications", fullscreen: "go full screen", "clipboard-read": "read your clipboard", screen: "share your screen" };
export const permissionLabel = (kind) => LABEL[kind] ?? kind;

/** Allowed without asking: copying out of a page. */
const SILENT = new Set(["clipboard-sanitized-write"]);

/**
 * What a permission request means: the kinds the person would be asked
 * about, or a refusal. `permission` is Electron's name; `mediaTypes` comes
 * with "media" (["video"], ["audio"] or both). Location, devices
 * (Bluetooth, USB, HID, serial), MIDI, sensors, local-network access, DRM,
 * window management and everything else not named here is refused.
 */
export function permissionKinds(permission, { mediaTypes = [] } = {}) {
  if (SILENT.has(permission)) return { silent: true, kinds: [] };
  if (permission === "media") {
    const kinds = [...(mediaTypes.includes("video") ? ["camera"] : []), ...(mediaTypes.includes("audio") ? ["microphone"] : [])];
    return kinds.length ? { kinds } : { deny: true, kinds: [] };
  }
  if (permission === "notifications" || permission === "fullscreen" || permission === "clipboard-read") return { kinds: [permission] };
  if (permission === "display-capture") return { kinds: ["screen"] };
  return { deny: true, kinds: [] };
}

/**
 * The key a decision is remembered under: what is asked, the origin of the
 * frame asking, and the origin of the page it is in. An ad frame inside
 * Slack's page has a different requesting origin, so it never inherits
 * Slack's microphone.
 */
export function permissionKey(kind, requestingUrl, topUrl) {
  const origin = (url) => parse(url)?.origin ?? "null";
  return `${kind}|${origin(requestingUrl)}|${origin(topUrl)}`;
}

/**
 * Decide a request from what was remembered this run (`memory`, a Map from
 * key to "allow" | "deny"): "allow", "deny", or "ask" with the kinds still
 * undecided. Any kind denied before denies the whole request.
 */
export function permissionDecision({ permission, mediaTypes, requestingUrl, topUrl, memory }) {
  const what = permissionKinds(permission, { mediaTypes });
  if (what.silent) return { action: "allow", kinds: [] };
  if (what.deny) return { action: "deny", kinds: [] };
  const states = what.kinds.map((kind) => ({ kind, state: memory.get(permissionKey(kind, requestingUrl, topUrl)) }));
  if (states.some((s) => s.state === "deny")) return { action: "deny", kinds: what.kinds };
  const open = states.filter((s) => s.state !== "allow").map((s) => s.kind);
  return open.length ? { action: "ask", kinds: open } : { action: "allow", kinds: what.kinds };
}

/** A synchronous check ("is this already allowed?"): true only for what the person allowed this run. */
export function permissionHeld({ permission, mediaType, requestingUrl, topUrl, memory }) {
  const what = permissionKinds(permission, { mediaTypes: mediaType === "video" ? ["video"] : mediaType === "audio" ? ["audio"] : [] });
  if (what.silent) return true;
  if (what.deny || !what.kinds.length) return false;
  return what.kinds.every((kind) => memory.get(permissionKey(kind, requestingUrl, topUrl)) === "allow");
}

// ── Downloads ────────────────────────────────────────────────────────

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const RISKY = /\.(exe|msi|lnk|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|scr|com|pif|jar|dll|reg|hta|desktop|sh|bash|run|appimage|deb|rpm|apk|dmg|pkg|cpl|msc|gadget|url|iso|img)$/i;

/** A file name the page suggested, made safe to save under: no folders, no reserved names, no trailing dots. */
export function safeFileName(name) {
  let n = String(name ?? "").normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, "");
  n = n.split(/[\\/]/).pop() ?? "";
  n = n.replace(/[<>:"|?*]/g, "_").replace(/^[.\s]+/, "").replace(/[.\s]+$/, "");
  if (!n) n = "download";
  else if (RESERVED.test(n)) n = `download-${n}`;
  if (n.length > 120) {
    const dot = n.lastIndexOf(".");
    const ext = dot > 0 && n.length - dot <= 12 ? n.slice(dot) : "";
    n = n.slice(0, 120 - ext.length) + ext;
  }
  return n;
}

/** A file that runs when opened: warned about in the prompt. */
export const riskyFile = (name) => RISKY.test(String(name ?? ""));

/** `a.txt`, then `a (1).txt`, `a (2).txt`... the first name `taken` does not claim. */
export function uniqueName(name, taken) {
  if (!taken(name)) return name;
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let i = 1; i < 1_000; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!taken(candidate)) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

/** Whether `child` is inside (or is) `parent`, by path. */
export function inside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`));
}

/**
 * Whether files may be saved to `folder`: never the app's own data, a repo
 * the person added, or anything under ~/.sochen (a file dropped where an
 * agent works is a way to reach the agent).
 */
export function downloadFolderOk(folder, { dataDir, repos = [], sochenDir = null }) {
  if (!folder || !isAbsolute(folder)) return false;
  const bad = [dataDir, sochenDir, ...repos].filter(Boolean);
  return !bad.some((p) => inside(p, folder) || inside(folder, p));
}

// ── Settings the person can change ───────────────────────────────────

export const BROWSER_DEFAULTS = {
  searchEngine: DEFAULT_ENGINE,
  searchCustom: null,
  /** Minutes a hidden tab keeps its page before it is discarded (0: never). */
  discardMinutes: 10,
  /** Live tabs at once (a discarded tab is not live). */
  maxTabs: 8,
  /** Addresses the person pinned. None until they pin one; restored unloaded. */
  pinned: [],
  /** The split's width in pixels. */
  dockWidth: 520,
};

const clampInt = (value, lo, hi, fallback) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
};

/** The settings after a change, each value checked; unknown keys dropped. */
export function cleanBrowserSettings(input, previous = BROWSER_DEFAULTS) {
  const base = { ...BROWSER_DEFAULTS, ...(previous ?? {}) };
  const i = input && typeof input === "object" ? input : {};
  const out = { ...base };
  if ("searchEngine" in i) out.searchEngine = i.searchEngine === "custom" || i.searchEngine in SEARCH_ENGINES ? i.searchEngine : base.searchEngine;
  if ("searchCustom" in i) out.searchCustom = validSearchTemplate(i.searchCustom);
  if (out.searchEngine === "custom" && !out.searchCustom) out.searchEngine = DEFAULT_ENGINE;
  if ("discardMinutes" in i) out.discardMinutes = clampInt(i.discardMinutes, 0, 240, base.discardMinutes);
  if ("maxTabs" in i) out.maxTabs = clampInt(i.maxTabs, 2, 20, base.maxTabs);
  if ("dockWidth" in i) out.dockWidth = clampInt(i.dockWidth, 320, 1400, base.dockWidth);
  if ("pinned" in i) out.pinned = cleanPinned(i.pinned);
  out.pinned = cleanPinned(out.pinned);
  return out;
}

/** Pinned addresses: https only, no password in them, at most 12, no repeats. */
export function cleanPinned(list) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const u = parse(typeof item === "string" ? item : "");
    if (!u || u.protocol !== "https:" || u.username || u.password || seen.has(u.href)) continue;
    seen.add(u.href);
    out.push(u.href);
    if (out.length >= 12) break;
  }
  return out;
}

// ── Screen share ─────────────────────────────────────────────────────

/**
 * The windows and screens a page may be offered: the board's own windows
 * are left out unless the person asks for them deliberately (`includeBoard`),
 * since they show diffs, tokens and prompts. `own` is a list of media
 * source ids of the board's windows.
 */
export function shareChoices(sources, { own = [], includeBoard = false } = {}) {
  return sources.filter((s) => includeBoard || !own.includes(s.id));
}

// ── Popups ───────────────────────────────────────────────────────────

/** Popups one tab may have open at once. */
export const POPUP_CAP = 4;
/** A popup needs a click or key this recently, in the opening tab (ms). */
export const GESTURE_MS = 2_000;

/** Whether a tab may open another popup now. `lastGesture` is a time in ms, `open` how many it has. */
export function popupAllowed({ open, lastGesture, now = Date.now() }) {
  if (open >= POPUP_CAP) return { ok: false, why: "this page opened too many windows" };
  if (!lastGesture || now - lastGesture > GESTURE_MS) return { ok: false, why: "a page opened a window without you clicking" };
  return { ok: true };
}

/** A short origin for display: "slack.com", "localhost:3000", or the whole address when it has none. */
export function shownOrigin(url) {
  const u = parse(url);
  return u?.host || String(url ?? "");
}

/**
 * Sochen Board as an MCP Apps host (https://github.com/modelcontextprotocol/ext-apps,
 * specification 2026-01-26): a tool whose definition names a `ui://` resource
 * (`_meta.ui.resourceUri`) can be shown as a small HTML view in the task's thread,
 * under the tool call it belongs to.
 *
 * Which servers: only the ones the board itself can read and call. The agents' own
 * MCP servers are the agent CLI's connections, not the board's: their tool
 * definitions, `ui://` resources and the person's credentials for them stay with
 * that CLI (docs/guide/generative-ui.md says what each driver passes on). Today that
 * is the board's own sochen-inbox server (inbox-app.mjs), through the same path any
 * other would take: the tool's `_meta.ui`, the server's resources/read, this host.
 *
 * How a view is held:
 *  - Its HTML is read here and served from a loopback server of its own (startAppServer),
 *    on its own port, under a random path that ends when the view does. The board's pages
 *    never hold it; the frame loads it.
 *  - The frame (renderer McpApp.tsx) is `sandbox="allow-scripts"` with no
 *    allow-same-origin, so the view runs in an opaque origin of its own: no cookies, no
 *    storage, no reach into the page, no window.api (the preload is the main frame's).
 *    It is `credentialless` too, so even what it loads is in a fresh partition.
 *  - The response carries the CSP: no network of any kind (connect-src 'none'), no
 *    frames, no forms, no base, images and fonts from data: only, `sandbox allow-scripts`
 *    again so the document is sandboxed however it is loaded, and frame-ancestors the
 *    board's own pages. Domains a resource declares (`_meta.ui.csp`) are not granted:
 *    the spec lets a host be stricter, and this app makes no connections of its own.
 *  - main stops the frame leaving its address (index.mjs guardAllContents) and any
 *    request it starts that is not its own document (index.mjs lockNetwork).
 *  - What it may ask the host is the page's to decide (McpApp.tsx): a link and a tool
 *    call only after the person clicks in it, each through the board's own path (a
 *    link is confirmed with its address; a tool must be one the server marks for apps,
 *    called as the task, from this host). Messages to the agent and changes to its
 *    context are not offered.
 */
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";

export const APP_MIME = "text/html;profile=mcp-app";
export const UI_EXTENSION = "io.modelcontextprotocol/ui";
export const APP_PROTOCOL = "2026-01-26";

/**
 * The person's clicks in a view, as main sees them. A view is a frame in another process, so the page
 * cannot see a click in it; it sees only its own window lose the focus to the frame. main sees the
 * window's real mouse presses (the OS's input, never a page's script). A request from a view needs
 * both, at the same moment: a press, and the focus going into that frame within PRESS_MATCH_MS of it.
 * One press lets one request through, within CLICK_MS.
 */
export const CLICK_MS = 8_000;
export const PRESS_MATCH_MS = 500;

export class Presses {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.last = 0;
  }

  /** A mouse button went down in the main window. */
  press() {
    this.last = this.now();
  }

  /** Whether the focus that went into a view at `focusedAt` came with a press, lately; uses it up either way. */
  take(focusedAt) {
    const at = this.last;
    this.last = 0;
    const f = Number(focusedAt);
    return at > 0 && Number.isFinite(f) && Math.abs(f - at) <= PRESS_MATCH_MS && this.now() - at <= CLICK_MS;
  }
}

export const APP_LIMITS = {
  html: 512 * 1024, // characters of a view's HTML
  views: 24, // views served at once; the oldest goes first
  callsPerMinute: 20, // tools/call from one view
};

/** The CSP every view is served with, whatever it declares. `ancestors`: the board's pages' origin. */
export function appCsp(ancestors) {
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "img-src data:",
    "media-src data:",
    "font-src data:",
    "connect-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${ancestors || "'none'"}`,
    "sandbox allow-scripts",
  ].join("; ");
}

/**
 * A tool's name as the drivers report it, as a server and a tool: Claude Code's mcp__server__tool,
 * or Codex's server.tool (where the server is its config key: sochen_inbox).
 */
export function splitToolName(raw) {
  const name = String(raw ?? "");
  const m = /^mcp__(.+?)__(\w+)$/.exec(name) ?? /^([\w-]+)\.(\w+)$/.exec(name);
  return m ? { server: m[1].replace(/_/g, "-"), tool: m[2] } : null;
}

const visibleTo = (ui, who) => !Array.isArray(ui?.visibility) || ui.visibility.includes(who);

/**
 * The views of the servers the board can read.
 *   servers  name → { tools(): tool definitions with their `_meta`, read(uri): resources/read's result,
 *            call(taskId, name, args): a tools/call as that task }
 *   serve    (html, { csp }) → { url, token }; revoke(token)
 */
export class McpAppHost {
  constructor({ servers, serve, revoke, now = () => Date.now() }) {
    this.servers = servers;
    this.serve = serve;
    this.revoke = revoke;
    this.now = now;
    this.views = new Map(); // view token → { taskId, server, tool, calls: [times] }
  }

  /** The view a tool call of that name has, or null: { server, tool, uri, def }. */
  uiFor(rawName) {
    const parts = splitToolName(rawName);
    const server = parts && this.servers.get(parts.server);
    if (!server) return null;
    const def = server.tools().find((t) => t.name === parts.tool);
    const uri = def?._meta?.ui?.resourceUri;
    if (typeof uri !== "string" || !uri.startsWith("ui://")) return null;
    return { server: parts.server, tool: parts.tool, uri, def };
  }

  /**
   * Serve the view for a tool call that finished: `call` is the builder's own record of it
   * ({ name, input, result, status, isError }), never what a page sends. Returns what the
   * page's frame needs, and the call's input and result to hand to the view.
   */
  async open(taskId, call) {
    if (!call || call.status !== "completed" || call.isError) throw new Error("that tool call has not finished well");
    const ui = this.uiFor(call.name);
    if (!ui) throw new Error("that tool has no view");
    const read = await this.servers.get(ui.server).read(ui.uri);
    const content = (read?.contents ?? []).find((c) => c?.uri === ui.uri);
    if (!content) throw new Error("the server did not give the view");
    if (content.mimeType !== APP_MIME) throw new Error(`the view is ${content.mimeType ?? "of no type"}, not ${APP_MIME}`);
    const html = typeof content.text === "string" ? content.text : typeof content.blob === "string" ? Buffer.from(content.blob, "base64").toString("utf8") : null;
    if (html === null) throw new Error("the view is empty");
    if (html.length > APP_LIMITS.html) throw new Error(`the view is larger than ${APP_LIMITS.html / 1024} KB`);
    // The oldest view goes when too many are open (a long thread of them).
    while (this.views.size >= APP_LIMITS.views) this.close(this.views.keys().next().value);
    const { url, token } = this.serve(html);
    this.views.set(token, { taskId: String(taskId), server: ui.server, tool: ui.tool, calls: [] });
    const meta = content._meta?.ui ?? {};
    return {
      view: token,
      url,
      server: ui.server,
      tool: { name: ui.def.name, ...(ui.def.description ? { description: ui.def.description } : {}), ...(ui.def.inputSchema ? { inputSchema: ui.def.inputSchema } : {}) },
      ...(typeof meta.prefersBorder === "boolean" ? { prefersBorder: meta.prefersBorder } : {}),
      input: call.input && typeof call.input === "object" ? call.input : {},
      // What the agent's CLI passed on of the result: its text. A driver gives no structuredContent or _meta.
      result: { content: [{ type: "text", text: String(call.result ?? "") }] },
    };
  }

  /** A tools/call from a view, after the person clicked in it (the page holds that rule). */
  async call(token, name, args) {
    const v = this.views.get(String(token));
    if (!v) throw new Error("that view is closed");
    const server = this.servers.get(v.server);
    // Only a tool of the view's own server that the server lets apps call.
    // Stricter than the spec's default (a tool with no visibility is open to apps): a tool must name a view itself and let apps call it.
    const def = server.tools().find((t) => t.name === String(name));
    if (!def?._meta?.ui || !visibleTo(def._meta.ui, "app")) throw new Error(`${name} is not a tool this view may call`);
    const at = this.now();
    v.calls = v.calls.filter((t) => at - t < 60_000);
    if (v.calls.length >= APP_LIMITS.callsPerMinute) throw new Error("this view has called its server too often; wait a minute");
    v.calls.push(at);
    return server.call(v.taskId, def.name, args && typeof args === "object" && !Array.isArray(args) ? args : {});
  }

  close(token) {
    if (!this.views.delete(String(token))) return;
    this.revoke(String(token));
  }

  /** A task ended: its views go. */
  forget(taskId) {
    for (const [token, v] of [...this.views]) if (v.taskId === String(taskId)) this.close(token);
  }
}

/**
 * The views' own loopback server: GET /view/<token> answers that view's HTML with the board's CSP,
 * for a frame only. Resolves to { origin, port, serve(html), revoke(token), owns(url), stop() }.
 *   ancestors  () → the board's pages' origin, the one place a view may be framed
 */
export function startAppServer({ ancestors = () => null, log = () => {}, host = "127.0.0.1" } = {}) {
  const views = new Map(); // token → html
  let port = 0;
  const server = createServer((req, res) => {
    const refuse = (status) => {
      res.writeHead(status, { "cache-control": "no-store" });
      res.end();
    };
    const m = /^\/view\/([0-9a-f]{32})$/.exec(String(req.url ?? ""));
    // A browser names this server's own address; a page on another name (DNS rebinding) is refused.
    if (req.headers.host !== `127.0.0.1:${port}`) return refuse(403);
    if (req.method !== "GET" || !m || !views.has(m[1])) return refuse(404);
    // A view is a frame's document, never a page of its own, a script or a fetch.
    const dest = req.headers["sec-fetch-dest"];
    if (dest !== undefined && dest !== "iframe") return refuse(403);
    const html = views.get(m[1]);
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": appCsp(ancestors()),
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      "permissions-policy": "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), display-capture=(), fullscreen=(), payment=(), usb=(), serial=(), hid=(), bluetooth=()",
      "cross-origin-resource-policy": "same-site",
    });
    res.end(html);
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      port = server.address().port;
      const origin = `http://127.0.0.1:${port}`;
      log(`app views on ${origin}`);
      resolve({
        origin,
        port,
        serve(html) {
          const token = randomBytes(16).toString("hex");
          views.set(token, String(html));
          return { token, url: `${origin}/view/${token}` };
        },
        revoke: (token) => views.delete(String(token)),
        /** Whether a URL is one of this server's: a view's frame, or something it tried to reach. */
        owns(url) {
          try {
            return new URL(String(url)).origin === origin;
          } catch {
            return false;
          }
        },
        stop: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

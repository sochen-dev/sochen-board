/**
 * The window's pages, served to the app's own windows on loopback.
 *
 * Passkeys (WebAuthn) are only available to https pages and to http pages
 * on "localhost"; a page loaded from a file cannot use them. So the
 * renderer is served from http://localhost:<random port>, bound to
 * 127.0.0.1 only, and every request must carry this run's token, which
 * the app's own session adds as a header. Nothing else on the machine can
 * read the pages, and the pages hold no data: that stays behind IPC.
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { loopbackRefusal } from "./loopback-guard.mjs";
import { extname, join, normalize, resolve, sep } from "node:path";

export const TOKEN_HEADER = "x-sochen-token";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
};

/**
 * The bytes a single-range `Range` header asks for in a file of `size`
 * bytes: `{ start, end }` (inclusive), `"unsatisfiable"`, or null to send
 * the whole file (no header, a unit other than bytes, or several ranges,
 * which a server may answer in full). The <video> element seeks with
 * these, so the tour can jump to any point.
 */
export function byteRange(header, size) {
  if (!header) return null;
  const m = /^bytes=\s*(\d*)\s*-\s*(\d*)\s*$/.exec(String(header));
  if (!m) return null;
  const [, from, to] = m;
  if (!from && !to) return null;
  let start;
  let end;
  if (!from) {
    // The last `to` bytes.
    const n = Number(to);
    if (n === 0) return "unsatisfiable";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(from);
    end = to ? Math.min(Number(to), size - 1) : size - 1;
    if (to && Number(to) < start) return null;
  }
  if (start >= size) return "unsatisfiable";
  return { start, end };
}

/**
 * The Vite dev server the pages come from when running from source
 * (`pnpm dev` sets VITE_DEV_SERVER_URL), else null. A packaged app always
 * serves its own built pages: a variable in the environment must never
 * point its windows, which hold the full preload bridge, somewhere else.
 */
export function devServerUrl({ packaged, env = process.env }) {
  if (packaged) return null;
  return env.VITE_DEV_SERVER_URL || null;
}

/**
 * Whether a page may navigate (or be redirected) to `url`. The top frame
 * stays on the app's own origin. A frame inside it may also go to a task's
 * local dev server (the Preview tab), loopback http only. `devtools:` is
 * allowed in a development run so the inspector keeps working.
 */
export function navigationAllowed(url, { origin, isMainFrame = true, packaged = false } = {}) {
  if (onOrigin(url, origin)) return true;
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return false;
  }
  if (!packaged && u.protocol === "devtools:") return true;
  if (isMainFrame) return false;
  if (u.href === "about:blank") return true;
  return u.protocol === "http:" && !u.username && !u.password && ["localhost", "127.0.0.1"].includes(u.hostname);
}

/**
 * Whether `url` is on exactly `origin` (scheme, host and port), by
 * parsing it: a prefix check would let `http://localhost:4000@elsewhere/`
 * or `http://localhost:40001/` through.
 */
export function onOrigin(url, origin) {
  try {
    return Boolean(origin) && new URL(String(url)).origin === new URL(String(origin)).origin;
  } catch {
    return false;
  }
}

/** The file a URL path names inside `root`, or null when it would leave it. */
export function fileFor(root, urlPath) {
  let path;
  try {
    path = decodeURIComponent(String(urlPath ?? "/").split("?")[0]);
  } catch {
    return null;
  }
  if (path.includes("\0")) return null;
  if (path === "/" || path === "") path = "/index.html";
  const full = resolve(root, `.${normalize(path).replace(/\\/g, "/")}`);
  const base = resolve(root);
  return full === base || full.startsWith(base + sep) ? full : null;
}

/**
 * Serve `root` on 127.0.0.1. Resolves to `{ origin, port, close }`;
 * `origin` uses the name "localhost", which is what WebAuthn accepts.
 */
export function servePages({ root, token, csp = null }) {
  const server = createServer(async (req, res) => {
    const fail = (status) => res.writeHead(status, { "content-type": "text/plain" }).end(String(status));
    // The app's own pages may name themselves as the origin; no other site may.
    const port = server.address()?.port;
    if (loopbackRefusal(req, port, { origins: [`http://localhost:${port}`, `http://127.0.0.1:${port}`] })) return fail(403);
    if (req.headers[TOKEN_HEADER] !== token) return fail(403);
    if (req.method !== "GET" && req.method !== "HEAD") return fail(405);
    const file = fileFor(root, req.url);
    if (!file) return fail(404);
    let body;
    try {
      body = await readFile(join(file));
    } catch {
      return fail(404);
    }
    const headers = {
      "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "accept-ranges": "bytes",
      ...(csp ? { "content-security-policy": csp } : {}),
    };
    const range = byteRange(req.headers.range, body.length);
    if (range === "unsatisfiable") {
      res.writeHead(416, { ...headers, "content-type": "text/plain", "content-range": `bytes */${body.length}` });
      return res.end();
    }
    if (range) {
      const size = body.length;
      body = body.subarray(range.start, range.end + 1);
      res.writeHead(206, { ...headers, "content-length": body.length, "content-range": `bytes ${range.start}-${range.end}/${size}` });
    } else {
      res.writeHead(200, { ...headers, "content-length": body.length });
    }
    res.end(req.method === "HEAD" ? undefined : body);
  });
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolvePromise({ origin: `http://localhost:${port}`, port, close: () => server.close() });
    });
  });
}

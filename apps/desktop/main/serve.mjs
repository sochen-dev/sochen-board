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
};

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
    res.writeHead(200, {
      "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      ...(csp ? { "content-security-policy": csp } : {}),
    });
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

/**
 * A stand-in for a service: a local HTTP server on 127.0.0.1 that answers
 * with the shapes the service's own documentation shows, and records every
 * request it gets. No test talks to a real service.
 */
import { createServer } from "node:http";

/**
 * @param {{ method: string, path: string|RegExp, reply: (req: object, m: RegExpMatchArray|null) => object|Promise<object> }[]} routes
 *   each reply is { status, headers, json } or { status, headers, text }
 */
export async function fakeService(routes = []) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body = text;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        // not JSON
      }
      const url = new URL(req.url, "http://fake");
      const entry = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body, raw: text };
      requests.push(entry);
      let out = { status: 404, json: { message: "no such route in the fake" } };
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = typeof r.path === "string" ? (r.path === url.pathname ? [url.pathname] : null) : url.pathname.match(r.path);
        if (!m) continue;
        try {
          out = await r.reply(entry, m);
        } catch (err) {
          out = { status: 500, json: { message: String(err?.message ?? err) } };
        }
        break;
      }
      if (out.hang) return; // never answer: for timeouts
      const headers = { ...(out.headers ?? {}) };
      let payload = "";
      if (out.json !== undefined) {
        headers["content-type"] ??= "application/json";
        payload = JSON.stringify(out.json);
      } else if (out.text !== undefined) {
        headers["content-type"] ??= "text/plain";
        payload = out.text;
      }
      res.writeHead(out.status ?? 200, headers);
      res.end(payload);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    requests,
    routes,
    /** Requests matching a method and path (string prefix or RegExp). */
    calls(method, path) {
      return requests.filter((r) => r.method === method && (typeof path === "string" ? r.path === path : path.test(r.path)));
    },
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

/** A sleep that waits for nothing and remembers what it was asked for. */
export function recordingSleep() {
  const waits = [];
  const sleep = async (ms) => {
    waits.push(ms);
  };
  return { waits, sleep };
}

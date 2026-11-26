/**
 * A stand-in for the context server's HTTP API: the same routes, the same
 * response shapes, canned answers. Synthetic data only.
 */
import { createServer } from "node:http";

/** A request handler that checks the bearer token and records each request. */
export function fakeHandler({ token, log = [], override = () => null }) {
  let next = 1;
  return async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://fake");
    const body = raw ? JSON.parse(raw) : null;
    log.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body });
    const send = (status, data) => {
      res.writeHead(status, { "content-type": typeof data === "string" ? "text/plain" : "application/json" });
      res.end(typeof data === "string" ? data : JSON.stringify(data));
    };
    if (url.pathname === "/healthz") return send(200, "ok");
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "missing or wrong bearer token" });
    const forced = await override(req.method, url.pathname, body);
    if (forced) return send(forced.status, forced.body);
    const m = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/(events|compact|recall|check|end)$/);
    if (req.method === "POST" && url.pathname === "/v1/sessions") return send(200, { session_id: `s${next++}-fake` });
    if (!m) return send(404, { error: "no such route" });
    switch (m[2]) {
      case "events":
        return send(200, { steps: body.events.length });
      case "compact":
        return send(200, {
          session_id: m[1],
          evicted_steps: 4,
          evicted_tokens: 900,
          kept: [{ step: 1, tokens: 120, action: "open src/widget.js", why: "Cmd:npm test -MENTIONS-> File:src/widget.js", text: "$ open src/widget.js\nexport const widget = 1;" }],
          kept_tokens: 120,
          recent_start: 4,
          in_memory: ["File:src/gadget.js"],
          summary_md: "## Context paged out\n4 earlier steps moved to the memory graph.",
        });
      case "recall":
        return send(200, { items: [{ step: 2, tokens: 40, action: "search_dir widget", why: `recall: ${url.searchParams.get("q")}`, text: "src/widget.js:1" }] });
      case "check":
        return send(200, { warning: body.command === "npm test" ? "`npm test` already failed at step 0 with TypeError: N and nothing was edited since." : null });
      case "end":
        return send(200, { learned: { faults_seen: 1, fixed_by: 1, next_created: 2, next_strengthened: 0, next_weakened: 0 } });
    }
  };
}

/** Serve `fakeHandler` on 127.0.0.1 at a free port. */
export function serveFake(options) {
  const log = options.log ?? [];
  const server = createServer(fakeHandler({ ...options, log }));
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ baseUrl: `http://127.0.0.1:${port}`, log, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

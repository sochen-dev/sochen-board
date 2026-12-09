/**
 * The permission relay: how Claude Code's permission prompts reach the app.
 *
 * Claude Code in print mode asks through an MCP tool (server/permission-
 * mcp.mjs), which posts the question here and polls for the answer. This
 * is the app's only HTTP listener: loopback only, and every request must
 * carry this run's random token, so nothing else on the machine can read
 * or answer a prompt.
 *
 * Context help uses it too: after Claude Code compacts its history, its
 * SessionStart hook (source "compact") posts here, and the answer adds the
 * local context server's summary, or nothing at all.
 */
import { createServer } from "node:http";
import { loopbackRefusal } from "./loopback-guard.mjs";

const ROUTE = /^\/api\/fleet\/([\w-]+)\/ask(?:\/([\w-]+))?$/;
const CONTEXT = /^\/api\/fleet\/([\w-]+)\/context$/;

/** Claude Code's SessionStart hook answer: the summary as added context, or nothing. */
export function compactAnswer(summary) {
  return summary ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: summary } } : {};
}

export function startRelay(fleet, token) {
  const server = createServer(async (req, res) => {
    const json = (status, body) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    // No browser page and no rebinding name gets to the token check at all.
    const refusal = loopbackRefusal(req, server.address()?.port);
    if (refusal) return json(403, { error: refusal });
    if (req.headers["x-sochen-token"] !== token) return json(403, { error: "forbidden" });
    const c = CONTEXT.exec(req.url ?? "");
    if (c && req.method === "POST") {
      for await (const chunk of req) void chunk; // the hook's input says nothing we need
      const owner = fleet.get(c[1]);
      // Whatever goes wrong, an empty answer leaves Claude Code's own compaction as it was.
      const summary = await Promise.resolve(owner?.contextAfterCompaction?.()).catch(() => null);
      return json(200, compactAnswer(summary));
    }
    const m = ROUTE.exec(req.url ?? "");
    const session = m && fleet.get(m[1]);
    if (!session) return json(404, { error: "no such session" });
    try {
      if (req.method === "POST" && !m[2]) {
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 1_000_000) return json(413, { error: "too large" });
        }
        return json(200, { requestId: session.ask(JSON.parse(body || "{}")) });
      }
      if (req.method === "GET" && m[2]) return json(200, session.decision(m[2]));
      return json(405, { error: "method not allowed" });
    } catch (err) {
      return json(500, { error: String(err?.message ?? err) });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}`, server }));
  });
}

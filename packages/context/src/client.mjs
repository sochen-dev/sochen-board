/**
 * The HTTP client for the local context server.
 *
 * Every call resolves, never rejects. A call that cannot be answered (the
 * server is gone, slow, refuses the token or returns an error) resolves to
 * `{ available: false, reason }`, and the caller runs the agent's own
 * compaction instead. Context help is an optimisation; it must never be the
 * reason a turn fails.
 */

const DEFAULT_TIMEOUT_MS = 5_000;
// Compaction scores every evicted step; give it longer than a plain call.
const COMPACT_TIMEOUT_MS = 20_000;

/** The result every call returns when the server cannot help. */
export function notAvailable(reason) {
  return { available: false, reason: String(reason) };
}

/**
 * A client for a server already listening at `baseUrl`.
 * `down` lets the owner of the process say why it is gone (or null while it
 * runs), so calls stop waiting on a socket that will never answer.
 */
export function createClient({ baseUrl, token, fetch = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, down = () => null }) {
  const base = String(baseUrl).replace(/\/+$/, "");

  async function call(method, path, body, ms = timeoutMs) {
    const gone = down();
    if (gone) return { error: gone };
    let response;
    try {
      response = await fetch(base + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(ms),
      });
    } catch (err) {
      const why = err?.name === "TimeoutError" ? `no answer within ${ms} ms` : err?.message || String(err);
      return { error: `context server unreachable: ${why}` };
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      // A body that is not JSON is reported by status below.
    }
    if (!response.ok) {
      const detail = data && typeof data.error === "string" ? `: ${data.error}` : "";
      return { error: `context server answered ${response.status}${detail}` };
    }
    if (data === null || typeof data !== "object") return { error: "context server sent a body that is not JSON" };
    return { data };
  }

  const ses = (id) => `/v1/sessions/${encodeURIComponent(id)}`;
  const done = (result, shape) => (result.error ? notAvailable(result.error) : { available: true, ...shape(result.data) });

  return {
    /** Start a session for `repo`; `root` lets paths be stored relative to it. */
    async startSession({ repo, harness = "", model = "", root = "" }) {
      const r = await call("POST", "/v1/sessions", { repo, harness, model, root });
      if (!r.error && typeof r.data.session_id !== "string") return notAvailable("context server sent no session id");
      return done(r, (d) => ({ sessionId: d.session_id }));
    },

    /** Stream tool calls: `{ tool, args, output, isError, thought }`. */
    async addEvents(sessionId, events) {
      const body = {
        events: events.map((e) => ({
          tool: e.tool,
          args: e.args ?? {},
          output: e.output ?? "",
          is_error: Boolean(e.isError),
          thought: e.thought ?? "",
        })),
      };
      return done(await call("POST", `${ses(sessionId)}/events`, body), (d) => ({ steps: d.steps }));
    },

    /** Page old steps out; `summary` is ready to put in place of the history. */
    async compact(sessionId, { keepRecentTokens, budgetTokens } = {}) {
      const body = { keep_recent_tokens: keepRecentTokens ?? null, budget_tokens: budgetTokens ?? null };
      const r = await call("POST", `${ses(sessionId)}/compact`, body, Math.max(timeoutMs, COMPACT_TIMEOUT_MS));
      if (!r.error && typeof r.data.summary_md !== "string") return notAvailable("context server sent no summary");
      return done(r, (d) => ({
        summary: d.summary_md,
        kept: d.kept ?? [],
        keptTokens: d.kept_tokens ?? 0,
        evictedSteps: d.evicted_steps ?? 0,
        evictedTokens: d.evicted_tokens ?? 0,
        inMemory: d.in_memory ?? [],
      }));
    },

    /** Page something back in by query. */
    async recall(sessionId, query, { k = 3 } = {}) {
      const qs = new URLSearchParams({ q: query, k: String(k) });
      return done(await call("GET", `${ses(sessionId)}/recall?${qs}`), (d) => ({ items: d.items ?? [] }));
    },

    /** A warning before re-running a command that already failed, or null. */
    async check(sessionId, command) {
      return done(await call("POST", `${ses(sessionId)}/check`, { command }), (d) => ({ warning: d.warning ?? null }));
    },

    /** End the session; the repo's memory learns from it. */
    async endSession(sessionId, { resolved = false } = {}) {
      return done(await call("POST", `${ses(sessionId)}/end`, { resolved: Boolean(resolved) }), (d) => ({ learned: d.learned ?? null }));
    },
  };
}

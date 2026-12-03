/**
 * A minimal stdio ACP agent, for testing the bridge and the fleet
 * without spending a real agent's tokens. It speaks just enough of the
 * protocol to prove the relay and the cockpit are faithful:
 *
 *   initialize      → protocolVersion + capabilities
 *   session/new     → a sessionId
 *   session/prompt  → streamed session/update notifications, then a
 *                     result. The prompt text picks the scenario:
 *       "ask"   the agent asks permission before finishing
 *       "fail"  the test run comes back red
 *       "slow"  the turn takes a while (for cancel tests)
 *       "port"  the reply says which PORT and SOCHEN_PORTS it was given
 *       "held"  the reply says whether GEMINI_API_KEY reached it (never its value)
 *       "env NAME"  the reply gives NAME's value, for a variable that is not
 *               a key
 *       "keys"  the reply names the known vendor key variables that reached
 *               it, never their values
 *       "usage" it reports its context and cost with ACP's standard
 *               usage_update (used 53000 of 200000, cost 0.05 USD)
 *       "limit-error"  the prompt fails with a JSON-RPC error whose text
 *               says a usage limit was hit and resets in 2 hours (ACP has
 *               no standard field for that: the text is all there is)
 *   session/cancel  → the in-flight prompt ends with "cancelled"
 *
 * Sign-in and modes, set by the test through the environment:
 *   FAKE_ACP_AUTH      a method id session/new requires `authenticate` with
 *                      first (auth required, -32000, until then)
 *   FAKE_ACP_METHODS   the authMethods initialize offers (JSON)
 *   FAKE_ACP_MODES     the modes session/new reports (JSON); session/set_mode
 *                      changes the current one, and a "mode" prompt says it
 *   FAKE_ACP_DRIFT     a "drift" prompt moves the session to this mode itself
 *                      and says so (current_mode_update), before it asks
 *   FAKE_ACP_SET_MODE_FAILS  every session/set_mode after the first fails
 *   FAKE_ACP_MCP_HTTP  initialize says it takes MCP servers over HTTP
 *   Every authenticate and set_mode is listed on stderr, never a key's value.
 *
 * It also emits a line of noise on stderr and a non-JSON line on stdout,
 * so the tests can pin that neither reaches the wire.
 */
import { createInterface } from "node:readline";
import { knownKeyEnv } from "../src/agents/registry.mjs";

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const update = (sessionId, update) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

process.stderr.write("fake-acp-agent: starting\n");
if (process.env.CODEX_HOME) process.stderr.write(`fake-acp-agent: CODEX_HOME ${process.env.CODEX_HOME}\n`);
process.stdout.write("this line is not json and must be dropped\n");

/** The known vendor key variables set in this process: names only. */
const keyNames = () => {
  const known = new Set(knownKeyEnv());
  return Object.keys(process.env).filter((k) => known.has(k.toUpperCase())).map((k) => k.toUpperCase()).sort();
};

let inflight = null; // { id, cancelled }
let signedIn = !process.env.FAKE_ACP_AUTH;
const modes = process.env.FAKE_ACP_MODES ? JSON.parse(process.env.FAKE_ACP_MODES) : null;
let setModes = 0;
const waiting = new Map(); // permission request id → resolver

async function runTurn(req) {
  const sessionId = req.params?.sessionId;
  const text = (req.params?.prompt ?? []).map((b) => b.text ?? "").join(" ");
  inflight = { id: req.id, cancelled: false };

  if (text.includes("limit-error")) {
    send({ jsonrpc: "2.0", id: req.id, error: { code: -32603, message: "Usage limit reached for your plan. Try again in 2 hours." } });
    inflight = null;
    return;
  }
  if (text.includes("usage")) update(sessionId, { sessionUpdate: "usage_update", used: 53000, size: 200000, cost: { amount: 0.05, currency: "USD" } });

  if (text.includes("drift") && modes && process.env.FAKE_ACP_DRIFT) {
    modes.currentModeId = process.env.FAKE_ACP_DRIFT;
    update(sessionId, { sessionUpdate: "current_mode_update", currentModeId: modes.currentModeId });
    await sleep(100);
  }

  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: /^env [A-Z_]+$/.test(text) && !knownKeyEnv().includes(text.slice(4)) ? `${text.slice(4)}=${process.env[text.slice(4)] ?? ""} ` : text.includes("mode") ? `mode: ${modes?.currentModeId ?? "none"} ` : text.includes("port") ? `PORT=${process.env.PORT} SOCHEN_PORTS=${process.env.SOCHEN_PORTS} ` : text.includes("held") ? `held key ${process.env.GEMINI_API_KEY ? "present" : "absent"} ` : text.includes("keys") ? `keys: ${keyNames().join(",") || "none"} ` : "working on it" },
  });
  await sleep(text.includes("slow") ? 1500 : 30);
  if (inflight?.cancelled) return;

  if (text.includes("ask")) {
    const permId = "perm-1";
    send({
      jsonrpc: "2.0",
      id: permId,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "t-ask", title: "Write .env", kind: "edit", status: "pending" },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    const decision = await new Promise((resolve) => waiting.set(permId, resolve));
    if (inflight?.cancelled) return;
    const allowed = decision?.outcome?.outcome === "selected" && decision.outcome.optionId === "allow-once";
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "t-ask",
      status: allowed ? "completed" : "failed",
      rawOutput: allowed ? "wrote .env" : "permission denied",
    });
  }

  const red = text.includes("fail");
  update(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "t1",
    title: "pnpm test",
    kind: "execute",
    status: "in_progress",
    rawInput: { command: "pnpm test" },
  });
  await sleep(20);
  if (inflight?.cancelled) return;
  update(sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: "t1",
    status: red ? "failed" : "completed",
    rawOutput: red ? "      Tests  2 failed | 9 passed (11)\n FAIL tests/a.ts" : "      Tests  11 passed (11)",
  });
  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: red ? "two tests are red" : "all green" },
  });
  send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
  inflight = null;
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }

  // A response to one of our permission requests.
  if (req.id !== undefined && req.method === undefined && waiting.has(req.id)) {
    waiting.get(req.id)(req.result);
    waiting.delete(req.id);
    return;
  }

  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false, ...(process.env.FAKE_ACP_MCP_HTTP ? { mcpCapabilities: { http: true } } : {}) },
        agentInfo: { name: "fake-acp-agent", version: "1.0.0" },
        authMethods: process.env.FAKE_ACP_METHODS ? JSON.parse(process.env.FAKE_ACP_METHODS) : [],
      },
    });
    return;
  }

  if (req.method === "authenticate") {
    process.stderr.write(`fake-acp-agent: authenticate ${req.params?.methodId} ${JSON.stringify(req.params?._meta ?? {})}\n`);
    signedIn = signedIn || req.params?.methodId === process.env.FAKE_ACP_AUTH;
    send({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }

  if (req.method === "session/new") {
    // What it was given, for a test to check that what reached the agent is what was sent.
    if (req.params?.mcpServers?.length) process.stderr.write(`fake-acp-agent: mcpServers ${JSON.stringify(req.params.mcpServers)}\n`);
    if (!signedIn) {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: "sess-fake-1", ...(modes ? { modes } : {}) } });
    return;
  }

  if (req.method === "session/set_mode") {
    process.stderr.write(`fake-acp-agent: set_mode ${req.params?.modeId}\n`);
    setModes += 1;
    if (process.env.FAKE_ACP_SET_MODE_FAILS && setModes > 1) {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32603, message: "mode is locked" } });
      return;
    }
    if (modes) modes.currentModeId = req.params?.modeId;
    send({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }

  if (req.method === "session/prompt") {
    runTurn(req);
    return;
  }

  if (req.method === "session/cancel") {
    if (inflight) {
      inflight.cancelled = true;
      send({ jsonrpc: "2.0", id: inflight.id, result: { stopReason: "cancelled" } });
      inflight = null;
    }
    return;
  }

  if (req.id !== undefined) {
    send({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: `unknown method ${req.method}` },
    });
  }
});

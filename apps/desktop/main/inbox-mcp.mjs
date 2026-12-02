/**
 * The inbox's tools for the agents this app launches: a Model Context
 * Protocol server over Streamable HTTP, on 127.0.0.1 and a random port.
 *
 * Each task gets its own random token when it starts (`open`), and loses
 * it when it closes (`close`). A call without a token this app handed out
 * is refused, and the token says which task is calling, so an agent can
 * only ever write as itself. Requests from a browser (any Origin header)
 * or for another host name are refused too, so a web page cannot reach it
 * by DNS rebinding. It answers with plain JSON; it offers no event stream.
 *
 * Three tools, and nothing else:
 *   send_message(to, text)  write to the person ("me"), another task, a
 *                           teammate or a teammate's task (inbox.mjs
 *                           decides whether it waits for the person)
 *   list_inbox()            this task's address, who it can write to, and
 *                           its messages
 *   ask_person(question)    a question for the person, in Needs you; the
 *                           answer comes back as the next prompt
 *
 * Spec: https://modelcontextprotocol.io/specification/2025-06-18/basic/transports
 * (Streamable HTTP; a server may answer a POST with one JSON response).
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { MAX_MESSAGE } from "./inbox.mjs";

export const PATH = "/mcp";
const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY = 64 * 1024;
/** The most requests one JSON-RPC batch may hold; a bigger one is refused whole. */
export const MAX_BATCH = 16;

const hash = (token) => createHash("sha256").update(String(token)).digest("hex");

export const TOOLS = [
  {
    name: "send_message",
    description:
      "Send a message through Sochen Board's inbox. `to` is an address from list_inbox: \"me\" for the person you work for, \"task:<id>\" for another of their tasks, \"mate:<key>\" for a teammate, or \"mate:<key>/task:<id>\" for a teammate's task; a name works when only one address has it. A message to an agent reaches it as its next prompt after its current turn, and only once the person allows it where they must; nothing you send to a teammate leaves this computer until the person says so. The result says where the message is.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "An address from list_inbox, or a name only one address has." },
        text: { type: "string", description: `The message, at most ${MAX_MESSAGE} characters.` },
      },
      required: ["to", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "list_inbox",
    description: "Your own address, the addresses you can write to, and the messages you sent or were given.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "ask_person",
    description:
      "Ask the person you work for a question. It waits in their Needs you; their answer reaches you as your next prompt after this turn ends, so finish the turn after asking.",
    inputSchema: {
      type: "object",
      properties: { question: { type: "string", description: `The question, at most ${MAX_MESSAGE} characters.` } },
      required: ["question"],
      additionalProperties: false,
    },
  },
];

const NOTES = {
  queued: "It reaches them as their next prompt, once their current turn ends.",
  held: "It waits for the person's OK in Needs you.",
  unread: "The person sees it in their inbox.",
  asked: "The question waits in the person's Needs you. Their answer comes as your next prompt after this turn ends.",
  sent: "Sent, sealed to that teammate alone.",
  delivered: "Delivered.",
};

/** What a tool call does, for the task `taskId` the token belongs to. Returns MCP's tool result. */
export async function callTool(inbox, taskId, name, args = {}) {
  const result = (value, isError = false) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) });
  try {
    if (name === "list_inbox") return result(inbox.forTask(taskId));
    if (name === "send_message" || name === "ask_person") {
      const question = name === "ask_person";
      const m = await inbox.send({ from: { kind: "agent", taskId }, to: question ? "me" : args.to, text: question ? args.question : args.text, question });
      const outgoing = m.direction === "out" && m.state === "held";
      return result({ id: m.id, to: m.to.address, state: m.state, ...(m.reason ? { reason: m.reason } : {}), note: m.state === "refused" ? "Refused; it was not given to them." : outgoing ? "It waits for the person's OK before it leaves this computer." : (NOTES[m.state] ?? "") }, m.state === "refused");
    }
    return result(`unknown tool ${name}`, true);
  } catch (err) {
    return result(String(err?.message ?? err), true);
  }
}

/**
 * Listen on 127.0.0.1. Resolves to `{ url, open(taskId), close(taskId), stop() }`;
 * `open` gives a task its address and a fresh token, which the fleet hands its driver.
 */
export function startInboxMcp({ inbox, log = () => {}, host = "127.0.0.1" }) {
  const tokens = new Map(); // sha256(token) → task id
  const byTask = new Map(); // task id → sha256(token)
  let port = 0;

  const taskFor = (req) => {
    const m = /^Bearer ([0-9a-f]{64})$/.exec(String(req.headers.authorization ?? ""));
    return m ? (tokens.get(hash(m[1])) ?? null) : null;
  };

  async function rpc(msg, taskId) {
    // Anything but an object (null, a number, a list inside a batch) is no request, and has no id to answer.
    const request = msg !== null && typeof msg === "object" && !Array.isArray(msg);
    const id = request && (typeof msg.id === "string" || typeof msg.id === "number") ? msg.id : null;
    const reply = (result) => ({ jsonrpc: "2.0", id, result });
    const fail = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
    if (!request || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "not a JSON-RPC request");
    if (msg.id === undefined || msg.id === null) return null; // a notification: nothing to answer
    switch (msg.method) {
      case "initialize": {
        const asked = msg.params?.protocolVersion;
        return reply({
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "sochen-inbox", version: "0.1.0" },
          instructions: "Sochen Board's inbox: write to the person you work for, their other tasks and their teammates. Messages that would make another agent act wait for its person's OK.",
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: TOOLS });
      case "tools/call":
        return reply(await callTool(inbox, taskId, msg.params?.name, msg.params?.arguments ?? {}));
      default:
        return fail(-32601, `unknown method ${msg.method}`);
    }
  }

  const server = createServer((req, res) => {
    // Nothing a caller sends may throw out of here: that would leave it waiting and the app with an unhandled rejection.
    handle(req, res).catch((err) => {
      log(`inbox tools: ${err?.message ?? err}`);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "internal error" } }));
      } else res.destroy();
    });
  });

  async function handle(req, res) {
    const send = (status, body = null, headers = {}) => {
      res.writeHead(status, { ...(body ? { "content-type": "application/json" } : {}), "cache-control": "no-store", ...headers });
      res.end(body ? JSON.stringify(body) : undefined);
    };
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    // A browser always says where a request comes from; agents' clients do not.
    if (req.headers.origin !== undefined) return send(403, { error: "requests from a browser are refused" });
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(String(req.headers.host ?? ""))) return send(403, { error: "wrong host" });
    if (url.pathname !== PATH) return send(404, { error: "not found" });
    const taskId = taskFor(req);
    if (!taskId) return send(401, { error: "a task's token is required" }, { "www-authenticate": "Bearer" });
    if (req.method !== "POST") return send(405, { error: "this server offers no event stream" }, { allow: "POST" });
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > MAX_BODY) return send(413, { error: "too large" });
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    }
    const batch = Array.isArray(body);
    if (batch && !body.length) return send(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "an empty batch" } });
    if (batch && body.length > MAX_BATCH) return send(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: `a batch holds at most ${MAX_BATCH} requests` } });
    // One after another: each call sees what the one before it did (the per-task limits count them).
    const answers = [];
    for (const m of batch ? body : [body]) {
      const answer = await rpc(m, taskId);
      if (answer) answers.push(answer);
    }
    if (!answers.length) return send(202);
    return send(200, batch ? answers : answers[0]);
  }
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      port = server.address().port;
      const url = `http://127.0.0.1:${port}${PATH}`;
      log(`inbox tools on ${url}`);
      resolve({
        url,
        /** A task's address and fresh token, for its driver; a task asked twice gets a new one. */
        open(taskId) {
          const id = String(taskId);
          if (byTask.has(id)) tokens.delete(byTask.get(id));
          const token = randomBytes(32).toString("hex");
          tokens.set(hash(token), id);
          byTask.set(id, hash(token));
          return { url, token };
        },
        close(taskId) {
          const h = byTask.get(String(taskId));
          if (h) tokens.delete(h);
          byTask.delete(String(taskId));
        },
        tokens: () => tokens.size,
        stop: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

import { doing, relativeIn, toolAction } from "./activity.mjs";
import { placeCard } from "./card-part.mjs";
/**
 * From Claude Code's stream-json to a document.
 *
 * `claude -p --output-format stream-json --input-format stream-json` is
 * Claude Code's own multi-turn wire protocol: one JSON object per line,
 * the same message shapes it writes to its session logs. This builder
 * turns that stream into the viewer's cells — live for the fleet, and
 * again from a recording — exactly as TranscriptBuilder does for ACP.
 * Same interface, so the session core never knows which driver produced
 * the document.
 *
 *   c2a  {type:"user", message:{role:"user", content:[{type:"text"}]}}
 *   a2c  {type:"system", subtype:"init", model, session_id, tools…}
 *        {type:"assistant", message:{content:[text | thinking | tool_use]}}
 *        {type:"user", message:{content:[tool_result…]}}
 *        {type:"result", subtype, is_error, total_cost_usd, usage}
 *   c2a  {type:"steer", how}  from the session, before a prompt it sent by
 *        steering: "mid-turn" makes the next user message a part of the
 *        turn under way; "after-stop" marks the turn it opens
 *        {type:"control_request", request:{subtype:"interrupt"}}: the turn
 *        ends as stopped ("cancelled"), not as an error
 *        {type:"steer-returned", text}  a message sent mid-turn that the
 *        stop left untaken: its part is marked `unsent`
 *        {type:"card", card}  a card the board put in the thread
 *        (card-part.mjs)
 */

/** The newest part for a message sent mid-turn with `text` that is not marked yet: it was not sent after all. */
export function markUnsent(cells, text) {
  for (let i = cells.length - 1; i >= 0; i--) {
    const part = [...cells[i].parts].reverse().find((p) => p.kind === "steer" && !p.unsent && p.text === text);
    if (part) {
      part.unsent = true;
      return true;
    }
  }
  return false;
}

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (typeof b === "string" ? b : b?.type === "text" ? (b.text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
};

export { relativeIn };

/** A one-line title for a tool call, the way ACP would phrase it. */
export function titleOf(name, input, cwd = null) {
  const i = input ?? {};
  const first = (...keys) => {
    for (const k of keys) if (typeof i[k] === "string" && i[k]) return i[k];
    return "";
  };
  switch (name) {
    case "Bash":
    case "PowerShell":
      return first("command").split("\n")[0].slice(0, 80);
    case "Read":
    case "Edit":
    case "Write":
    case "MultiEdit":
      return `${name} ${relativeIn(cwd, first("file_path"))}`;
    case "Glob":
    case "Grep":
      return `${name} ${first("pattern")}`;
    case "Agent":
      return first("description") || "Working with a helper agent";
    default: {
      // Never a tool's own name: what it does, in plain words.
      const now = toolAction(name, i, { cwd }).now;
      return now[0].toUpperCase() + now.slice(1);
    }
  }
}

export class ClaudeStreamBuilder {
  /** `cwd`: the task's folder, so tool titles name files from it. */
  constructor({ cwd = null } = {}) {
    this.cwd = cwd;
    this.cells = [];
    this.current = null;
    this.toolsById = new Map();
    this.entryCount = 0;
    this.plan = null;
    this.activity = null;
    this.model = null;
    this.sessionId = null;
    this.costUsd = null; // set from `result.total_cost_usd`; null until then
    this.totalOutputTokens = 0;
  }

  openCell(prompt, at) {
    // A steer marker (a "steer" frame from the session) says how this prompt was sent.
    const steer = this.steer ?? null;
    this.steer = null;
    if (steer === "mid-turn" && this.current) {
      // Taken into the turn under way: a part of it, not a turn of its own.
      this.current.parts.push({ kind: "steer", text: prompt, at });
      return this.current;
    }
    this.current = { prompt, promptAt: at, parts: [], outputTokens: 0, ...(steer ? { steer } : {}) };
    this.cells.push(this.current);
    return this.current;
  }

  cell(at) {
    return this.current ?? this.openCell("(session resumed)", at);
  }

  feed(dir, msg, at) {
    if (!msg || typeof msg !== "object") return;
    this.entryCount++;
    if (dir === "c2a") {
      if (msg.type === "steer") {
        this.steer = msg.how ?? null;
        return;
      }
      if (msg.type === "steer-returned") {
        markUnsent(this.cells, msg.text);
        return;
      }
      if (msg.type === "card") {
        placeCard(this.cells, () => this.cell(at), msg.card, at);
        return;
      }
      // The turn under way was interrupted: it ends as stopped, not as an error.
      if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
        if (this.current && !this.current.stopReason) this.interrupted = true;
        return;
      }
      if (msg.type === "user") {
        const text = textOf(msg.message?.content).trim();
        const midTurn = this.steer === "mid-turn" && this.current;
        this.openCell(text || "(empty prompt)", at);
        if (!midTurn) this.activity = { kind: "thinking", text: "starting the turn" };
      }
      return;
    }

    switch (msg.type) {
      case "system":
        if (msg.subtype === "init") {
          this.model = msg.model ?? this.model;
          this.sessionId = msg.session_id ?? this.sessionId;
        }
        return;

      case "assistant": {
        const cell = this.cell(at);
        const usage = msg.message?.usage;
        if (usage?.output_tokens) {
          cell.outputTokens += usage.output_tokens;
          this.totalOutputTokens += usage.output_tokens;
        }
        for (const b of msg.message?.content ?? []) {
          if (b?.type === "text" && b.text) {
            const last = cell.parts.at(-1);
            if (last?.kind === "text") last.text += b.text;
            else cell.parts.push({ kind: "text", text: b.text, at });
            this.activity = { kind: "message", text: "replying" };
          } else if (b?.type === "thinking" && b.thinking) {
            cell.parts.push({ kind: "thinking", text: b.thinking, at });
            this.activity = { kind: "thinking", text: "thinking" };
          } else if (b?.type === "tool_use" && b.id) {
            const input = b.input ?? {};
            const tool = {
              id: b.id,
              name: b.name ?? "tool",
              input: { title: titleOf(b.name, input, this.cwd), ...input },
              isError: false,
              status: "in_progress",
            };
            this.toolsById.set(b.id, tool);
            cell.parts.push({ kind: "tool", tool, at });
            // Claude Code's own to-do list is its plan for the turn.
            if (b.name === "TodoWrite" && Array.isArray(input.todos)) {
              this.plan = input.todos
                .filter((t) => t && typeof t.content === "string")
                .map((t) => ({ content: t.content, status: typeof t.status === "string" ? t.status : "pending" }));
            }
            this.activity = { kind: "tool", text: doing(tool.name, input, { cwd: this.cwd }) };
          }
        }
        return;
      }

      case "user": {
        // Tool results come back as user-role messages.
        for (const b of msg.message?.content ?? []) {
          if (b?.type !== "tool_result" || !b.tool_use_id) continue;
          const tool = this.toolsById.get(b.tool_use_id);
          if (!tool) continue;
          tool.result = textOf(b.content).slice(0, 20000);
          tool.isError = b.is_error === true;
          tool.status = tool.isError ? "failed" : "completed";
        }
        return;
      }

      case "result": {
        const cell = this.current;
        const interrupted = this.interrupted;
        this.interrupted = false;
        if (cell) {
          cell.stopReason = interrupted
            ? "cancelled"
            : msg.is_error
            ? "error"
            : msg.subtype === "success"
              ? "end_turn"
              : (msg.subtype ?? "end_turn");
        }
        if (typeof msg.total_cost_usd === "number") this.costUsd = msg.total_cost_usd;
        this.activity = null;
        return;
      }

      default:
        return; // stream_event and future types
    }
  }
}

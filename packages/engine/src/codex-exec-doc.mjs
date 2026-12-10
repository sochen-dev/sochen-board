import { doing } from "./activity.mjs";
import { placeCard } from "./card-part.mjs";

/**
 * From `codex exec --json` events to a document.
 *
 *   c2a  {type:"prompt", text}                       (drivers/codex-exec.mjs)
 *        {type:"stop"}  the run was stopped (its process ended)
 *        {type:"steer", how}  how the next prompt was sent (fleet.mjs)
 *        {type:"card", card}  a card the board put in the thread (card-part.mjs)
 *   a2c  {type:"thread.started", thread_id}
 *        {type:"turn.started"} / {type:"turn.completed", usage}
 *        {type:"turn.failed", error} / {type:"error", message}
 *        {type:"item.started"|"item.updated"|"item.completed", item}
 *
 * Items become parts: an agent_message is text, a command_execution is
 * an `execute` tool row with its real exit code (what the evidence gate
 * reads), and a file_change is one edit row per file so the edited count
 * and the "later edit makes earlier tests stale" rule both work.
 */

export class CodexExecBuilder {
  constructor() {
    this.cells = [];
    this.current = null;
    this.entryCount = 0;
    this.plan = null;
    this.activity = null;
    this.model = null;
    this.totalOutputTokens = 0;
    this.costUsd = null; // a subscription run has no per-call price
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

  /** The tool row for an item id, created on first sight. */
  tool(cell, id, at, init) {
    let part = cell.parts.find((p) => p.kind === "tool" && p.tool.id === id);
    if (!part) {
      part = { kind: "tool", at, tool: { id, isError: false, status: "in_progress", ...init } };
      cell.parts.push(part);
    }
    return part.tool;
  }

  feed(dir, msg, at) {
    if (!msg || typeof msg !== "object") return;
    this.entryCount++;

    if (dir === "c2a") {
      if (msg.type === "steer") {
        this.steer = msg.how ?? null;
        return;
      }
      if (msg.type === "card") {
        placeCard(this.cells, () => this.cell(at), msg.card, at);
        return;
      }
      if (msg.type === "stop") {
        if (this.current && !this.current.stopReason) this.current.stopReason = "cancelled";
        this.activity = null;
        return;
      }
      if (msg.type === "prompt") {
        this.openCell(String(msg.text ?? "").trim() || "(empty prompt)", at);
        this.activity = { kind: "thinking", text: "thinking" };
      }
      return;
    }

    const cell = this.cell(at);
    if (msg.type === "turn.completed") {
      const out = Number(msg.usage?.output_tokens ?? 0);
      cell.outputTokens += out;
      this.totalOutputTokens += out;
      cell.stopReason = "end_turn";
      this.activity = null;
      return;
    }
    if (msg.type === "turn.failed" || msg.type === "error") {
      const text = msg.error?.message ?? msg.message ?? "Codex reported an error";
      cell.parts.push({ kind: "text", text: `Error: ${text}`, at });
      cell.stopReason = "error";
      this.activity = null;
      return;
    }
    if (!msg.type?.startsWith("item.") || !msg.item) return;

    const item = msg.item;
    const done = msg.type === "item.completed";
    if (item.type === "agent_message" && done) {
      if (item.text) cell.parts.push({ kind: "text", text: item.text, at });
      this.activity = { kind: "message", text: "replying" };
    } else if (item.type === "reasoning") {
      this.activity = { kind: "thinking", text: "thinking" };
    } else if (item.type === "command_execution") {
      const tool = this.tool(cell, item.id, at, {
        name: "execute",
        input: { command: item.command, title: item.command },
      });
      tool.result = String(item.aggregated_output ?? "").slice(0, 20_000);
      if (typeof item.exit_code === "number") tool.exitCode = item.exit_code;
      tool.status = item.status ?? (done ? "completed" : "in_progress");
      tool.isError = done && (item.status === "failed" || (item.exit_code ?? 0) !== 0);
      this.activity = done ? null : { kind: "tool", text: doing("execute", { command: item.command }) };
    } else if (item.type === "file_change" && done) {
      for (const change of item.changes ?? []) {
        this.tool(cell, `${item.id}:${change.path}`, at, {
          name: "Edit",
          input: { file_path: change.path, kind: change.kind },
          status: "completed",
        });
      }
      const changes = item.changes ?? [];
      this.activity = { kind: "tool", text: doing("Edit", changes.length === 1 ? { file_path: changes[0]?.path } : { files: changes.length }) };
    } else if (item.type === "todo_list") {
      this.plan = (item.items ?? []).map((t) => ({ content: t.text, status: t.completed ? "completed" : "pending" }));
    } else if (item.type === "mcp_tool_call" || item.type === "web_search") {
      const tool = this.tool(cell, item.id, at, {
        name: item.type === "web_search" ? "WebSearch" : `${item.server ?? "mcp"}.${item.tool ?? "tool"}`,
        input: item.arguments ?? { query: item.query },
      });
      tool.status = item.status ?? (done ? "completed" : "in_progress");
      tool.isError = item.status === "failed";
      this.activity = done ? null : { kind: "tool", text: doing(tool.name, tool.input) };
    }
  }
}

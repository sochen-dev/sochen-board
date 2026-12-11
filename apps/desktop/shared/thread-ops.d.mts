import type { ThreadCard } from "./genui.mjs";

/** A part as the page draws it: a tool call's label and status, never its input or output. */
export interface PartView {
  /** "steer": a message the person sent while the turn ran, taken into it. "card": a card the board put in the thread. */
  kind: "text" | "thinking" | "tool" | "steer" | "card";
  text?: string;
  /** A "card": what main read from the agent's show_ui or ask_person, never the text the agent wrote. */
  card?: ThreadCard;
  at?: string;
  /** A "steer" that a stop left untaken: it was not sent, and went back to the composer. */
  unsent?: boolean;
  tool?: {
    id: string;
    name: string;
    isError: boolean;
    status?: string;
    label?: string;
    group?: "read" | "edit" | "run" | "search" | "web" | "plan" | "helper" | "other";
    /** The tool names an MCP App view the board can show (main/mcp-apps.mjs): the thread draws it under the call. */
    app?: boolean;
  };
}

export interface CellView {
  prompt: string;
  promptAt?: string;
  parts: PartView[];
  stopReason?: string;
  /** "after-stop": sent by Stop and send, after the turn before it was stopped. */
  steer?: "after-stop";
  /** The agent (and model) that took this turn, once the task has had more than one. */
  agent?: string;
  model?: string;
}

export interface ThreadLog {
  id: string;
  seq: number;
  /** The index of the first cell held. */
  offset: number;
  cells: CellView[];
  /** Cells in the whole task. */
  total: number;
  plan: { content: string; status?: string }[] | null;
  model: string | null;
  external?: boolean;
  stored?: boolean;
}

export type ThreadOp =
  | { op: "cell"; index: number; cell: CellView }
  | { op: "parts"; index: number; from: number; parts: PartView[] }
  | { op: "part"; index: number; part: number; value: PartView }
  | { op: "text"; index: number; part: number; append: string }
  | { op: "stop"; index: number; stopReason: string | null }
  | { op: "drop"; before: number };

export interface ThreadMessage {
  id: string;
  base: number;
  seq: number;
  ops: ThreadOp[];
  total?: number;
  plan?: ThreadLog["plan"];
  model?: string | null;
}

export declare function applyThread(thread: ThreadLog | null, msg: ThreadMessage): ThreadLog | null;

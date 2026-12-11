/**
 * A task's thread for a window, as an append-only log with sequence
 * numbers (../shared/thread-ops.mjs).
 *
 * A window opens one task's thread and gets its last cells once. After
 * that, each time the agent's output moves, it is sent only what changed:
 * text appended to the reply, a part added, a tool call's status, a new
 * cell. Nothing is fetched again: the reply that grows to 20,000 lines
 * crosses to the page once, a line at a time, instead of in full on every
 * change. Tool calls go as their label and status, never their input or
 * output, which the page does not show.
 *
 * What a window was sent is kept here as a signature per part (a text's
 * length and its last characters, a tool's status and label), so working
 * out a message reads the cells and allocates little. The page checks each
 * message's base against its own sequence number and asks for the whole
 * thread again on a gap.
 */
import { toolAction } from "@sochen/engine/activity.mjs";
import { splitToolName } from "./mcp-apps.mjs";
import { INBOX_APP_TOOLS } from "./inbox-app.mjs";

/** Whether a tool call has a view the board can show: one of its own server's tools that names one (mcp-apps.mjs). */
const hasView = (name) => {
  const p = splitToolName(name);
  return Boolean(p && p.server === "sochen-inbox" && INBOX_APP_TOOLS[p.tool]);
};

const TAIL = 24; // characters of a text part kept to check that it only grew

const labels = new WeakMap(); // tool → { name, input, value }

/** A tool call that has not finished: still running, or waiting for the person's answer. */
export const underWay = (tool) => tool.status === "in_progress" || tool.status === "pending";

/**
 * A tool call in plain words, worked out once per tool, input and state: "Read src/total.mjs" once
 * it finished, "Writing math.test.mjs" while it runs or waits for you. A step that waits for your
 * answer has not happened, so it is never told in the past.
 */
export function toolLabel(tool, cwd = null) {
  const going = underWay(tool);
  const hit = labels.get(tool);
  if (hit && hit.name === tool.name && hit.input === tool.input && hit.going === going) return hit.value;
  const { group, now, past } = toolAction(tool.name, tool.input, { cwd });
  const words = going ? now : past;
  const value = { label: words[0].toUpperCase() + words.slice(1), group };
  labels.set(tool, { name: tool.name, input: tool.input, going, value });
  return value;
}

/** A part as the page draws it. */
export function partView(part, cwd = null) {
  if (part.kind === "tool" && part.tool) {
    const t = part.tool;
    return { kind: "tool", at: part.at, tool: { id: t.id, name: t.name, isError: Boolean(t.isError), status: t.status, ...toolLabel(t, cwd), ...(hasView(t.name) ? { app: true } : {}) } };
  }
  // Thinking is not shown; its words stay here.
  if (part.kind === "thinking") return { kind: "thinking", at: part.at };
  // A card is already what the page draws: the tree main read, never the agent's text (cards.mjs).
  if (part.kind === "card") return { kind: "card", at: part.at, card: part.card };
  return { kind: part.kind, text: part.text ?? "", at: part.at, ...(part.unsent ? { unsent: true } : {}) };
}

export function cellView(cell, cwd = null) {
  return {
    prompt: cell.prompt,
    ...(cell.promptAt ? { promptAt: cell.promptAt } : {}),
    ...(cell.stopReason ? { stopReason: cell.stopReason } : {}),
    ...(cell.steer ? { steer: cell.steer } : {}),
    // The agent (and model) that took this turn, once a task has had more than one.
    ...(cell.agent ? { agent: cell.agent } : {}),
    ...(cell.model ? { model: cell.model } : {}),
    parts: cell.parts.map((p) => partView(p, cwd)),
  };
}

function partSig(part, cwd) {
  if (part.kind === "tool" && part.tool) {
    const t = part.tool;
    return { key: `tool|${t.id}|${t.status}|${Boolean(t.isError)}|${toolLabel(t, cwd).label}` };
  }
  if (part.kind === "thinking") return { key: "thinking" };
  // A card never changes; another one takes its place, with its own id.
  if (part.kind === "card") return { key: `card|${part.card?.id}` };
  const text = part.text ?? "";
  return { key: part.unsent ? `${part.kind}|unsent` : part.kind, len: text.length, tail: text.slice(-TAIL) };
}

const cellSig = (cell, cwd) => ({ prompt: cell.prompt, stop: cell.stopReason ?? null, parts: cell.parts.map((p) => partSig(p, cwd)) });

const sameSig = (a, b) => a.key === b.key && a.len === b.len && a.tail === b.tail;

export class ThreadFeed {
  /**
   * @param {object} o
   * @param {(id: string) => null | { cells: object[], base?: number, plan?: object[] | null, model?: string | null, cwd?: string | null, external?: boolean }} o.source
   *   a live task's cells (the builder's own, read only); `base` is how many
   *   earlier cells the session let go of, so indexes stay those of the whole task
   * @param {number} [o.window] how many of the last cells a window holds
   */
  constructor({ source, window = 40 }) {
    this.source = source;
    this.window = window;
    this.subs = new Map(); // window key → { id, seq, offset, sigs, plan, model, total }
  }

  /** The thread now, for `key`, which from now on is sent changes (next). Null when the task is not live. */
  open(key, id) {
    const now = this.read(id);
    if (!now) {
      this.subs.delete(key);
      return null;
    }
    const sub = { ...now.sub, seq: (this.subs.get(key)?.seq ?? 0) + 1 };
    this.subs.set(key, sub);
    return { ...now.thread, seq: sub.seq };
  }

  /** The thread now, followed by no one: { thread, sub } or null. */
  read(id) {
    const src = this.source(id);
    if (!src) return null;
    const cwd = src.cwd ?? null;
    const base = src.base ?? 0;
    const total = base + src.cells.length;
    const offset = Math.max(base, total - this.window);
    const held = src.cells.slice(offset - base);
    const sub = { id, seq: 0, offset, sigs: held.map((c) => cellSig(c, cwd)), plan: JSON.stringify(src.plan ?? null), model: src.model ?? null, total };
    const thread = {
      id,
      seq: 0,
      offset,
      cells: held.map((c) => cellView(c, cwd)),
      total: sub.total,
      plan: src.plan ?? null,
      model: sub.model,
      ...(src.external ? { external: true } : {}),
    };
    return { thread, sub };
  }

  close(key) {
    this.subs.delete(key);
  }

  /** The task `key` follows, if any. */
  following(key) {
    return this.subs.get(key)?.id ?? null;
  }

  /** What changed for `key` since it was last sent anything, as one message; null when nothing did. */
  next(key) {
    const sub = this.subs.get(key);
    if (!sub) return null;
    const src = this.source(sub.id);
    if (!src) return null;
    const cwd = src.cwd ?? null;
    const { cells } = src;
    const base = src.base ?? 0;
    const total = base + cells.length;
    const ops = [];
    // New cells push the oldest out of the window.
    const offset = Math.max(sub.offset, total - this.window, base);
    if (offset > sub.offset) {
      ops.push({ op: "drop", before: offset });
      sub.sigs.splice(0, offset - sub.offset);
      sub.offset = offset;
    }
    for (let i = sub.offset; i < total; i++) {
      const cell = cells[i - base];
      const k = i - sub.offset;
      const old = sub.sigs[k];
      if (!old || old.prompt !== cell.prompt || old.parts.length > cell.parts.length) {
        ops.push({ op: "cell", index: i, cell: cellView(cell, cwd) });
        sub.sigs[k] = cellSig(cell, cwd);
        continue;
      }
      for (let j = 0; j < old.parts.length; j++) {
        const part = cell.parts[j];
        const was = old.parts[j];
        const now = partSig(part, cwd);
        if (sameSig(was, now)) continue;
        const grew = was.len !== undefined && now.key === was.key && now.len > was.len && part.text.slice(was.len - was.tail.length, was.len) === was.tail;
        ops.push(grew ? { op: "text", index: i, part: j, append: part.text.slice(was.len) } : { op: "part", index: i, part: j, value: partView(part, cwd) });
        old.parts[j] = now;
      }
      if (cell.parts.length > old.parts.length) {
        const added = cell.parts.slice(old.parts.length);
        ops.push({ op: "parts", index: i, from: old.parts.length, parts: added.map((p) => partView(p, cwd)) });
        old.parts.push(...added.map((p) => partSig(p, cwd)));
      }
      if ((cell.stopReason ?? null) !== old.stop) {
        ops.push({ op: "stop", index: i, stopReason: cell.stopReason ?? null });
        old.stop = cell.stopReason ?? null;
      }
    }
    const msg = { id: sub.id, base: sub.seq, ops };
    const plan = JSON.stringify(src.plan ?? null);
    if (plan !== sub.plan) {
      msg.plan = src.plan ?? null;
      sub.plan = plan;
    }
    if ((src.model ?? null) !== sub.model) {
      msg.model = src.model ?? null;
      sub.model = msg.model;
    }
    if (total !== sub.total) sub.total = total;
    if (!ops.length && !("plan" in msg) && !("model" in msg)) return null;
    msg.total = sub.total;
    msg.seq = ++sub.seq;
    return msg;
  }
}

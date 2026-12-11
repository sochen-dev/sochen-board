/**
 * Cards in a task's thread: what its agent shows with show_ui, and the
 * forms it asks with (ask_person).
 *
 * The agent's text is read here, once (../shared/genui.mjs), into a tree
 * of the board's own components; the page is sent that tree and draws it.
 * A card that does not read is not shown: its one-line summary is, and
 * the agent is told why, with the whole spec the first time. A good card
 * sent next in the same turn takes the summary's place.
 *
 * A card shows. Nothing in one answers anything: it has no buttons of the
 * agent's making, and the components that carry a board action (Compare's
 * "Use this one") are drawn by the page from the board's own state and go
 * through the same confirmation as that action anywhere else.
 */
import { randomBytes } from "node:crypto";
import { CARD_HELP, FORM_HELP, LIMITS, namesBoard, readCard, summaryLine } from "../shared/genui.mjs";

/** show_ui calls one task's agent may make in a turn: a loop stops at the tool, with a reason it can read. */
export const MAX_SHOWN_PER_TURN = 8;

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export class Cards {
  /**
   * @param {object} o
   * @param {(taskId: string, card: object) => boolean} o.put  put a card in that task's thread; false when the task is gone
   * @param {(taskId: string) => unknown} o.turn  something that changes when the task's turn does
   * @param {(taskId: string, other: string) => boolean} o.sees  whether `other` is one of the task's helpers
   */
  constructor({ put, turn = () => 0, sees = () => false, id = () => randomBytes(6).toString("hex") }) {
    this.put = put;
    this.turn = turn;
    this.sees = sees;
    this.id = id;
    this.tasks = new Map(); // task id → { turn, shown, fallback, helped }
  }

  state(taskId) {
    const id = String(taskId);
    const turn = this.turn(id);
    let st = this.tasks.get(id);
    if (!st) this.tasks.set(id, (st = { turn, shown: 0, fallback: null, helped: new Set() }));
    if (st.turn !== turn) Object.assign(st, { turn, shown: 0, fallback: null });
    return st;
  }

  /** The whole spec the first time a task gets something wrong, a pointer to it after. */
  help(taskId, what) {
    const st = this.state(taskId);
    if (st.helped.has(what)) return "";
    st.helped.add(what);
    return `\n\n${what === "form" ? FORM_HELP : CARD_HELP}`;
  }

  /** show_ui, for the task its token names. Returns MCP's tool result. */
  show(taskId, args = {}) {
    const id = String(taskId);
    const result = (text, isError = false, extra = {}) => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}), ...extra });
    const text = summaryLine(args.text);
    if (!text) return result("`text` is missing: one plain line that says what the card shows. It is what the person reads if the card cannot be drawn. Nothing was shown.", true);
    if (namesBoard(text)) return result("`text` may not name Sochen Board: only the board's own parts speak for it. Nothing was shown.", true);
    const st = this.state(id);
    if (st.shown >= MAX_SHOWN_PER_TURN) return result(`This task showed ${st.shown} cards this turn, and ${MAX_SHOWN_PER_TURN} is the most. Say the rest in your reply.`, true);
    st.shown++;
    const read = readCard(args.ui, { self: id, sees: (other) => this.sees(id, other) });
    const card = { id: this.id(), kind: "ui", text, root: read.ok ? read.root : null, ...(st.fallback ? { replaces: st.fallback } : {}) };
    if (!this.put(id, card)) return result("That task is gone.", true);
    // A summary shown for a card that did not read waits for the card that does.
    st.fallback = read.ok ? null : card.id;
    if (!read.ok) return result(`The card could not be read, so the person sees only your summary line. ${read.error}\nSend show_ui again with it fixed: the card takes the summary's place.${this.help(id, "card")}`, true);
    const notes = read.notes.length ? ` ${read.notes.join(". ")}.` : "";
    // The card's id only: the tree is the board's reading of what the agent sent, and the agent has no use for it back.
    return result(`Shown in the thread.${notes}`, false, { structuredContent: { card: { id: card.id } } });
  }

  /** A question asked with a form: the form shows in the thread too, to be filled in there or in Needs you. */
  asked(message) {
    const taskId = message?.from?.task?.id;
    if (!taskId || !message.form) return;
    this.put(String(taskId), { id: `form-${message.id}`, kind: "form", text: clip(String(message.text ?? ""), LIMITS.text), form: message.form, message: message.id });
  }

  /** That question was answered or dismissed: what the person said takes the form's place. */
  settled(message, { rows = [], dropped = false } = {}) {
    const taskId = message?.from?.task?.id;
    if (!taskId || !message.form) return;
    this.put(String(taskId), { id: `answer-${message.id}`, kind: "answer", replaces: `form-${message.id}`, text: clip(String(message.text ?? ""), LIMITS.text), rows, ...(dropped ? { dropped: true } : {}) });
  }

  forget(taskId) {
    this.tasks.delete(String(taskId));
  }
}

/**
 * Context help for one agent session.
 *
 * The session's finished tool calls (commands with their output and exit,
 * file reads, edits, searches, errors) go to the local context server as
 * they happen. At a compaction point, or when a fresh agent takes over a
 * task, the server's summary of what the next steps are likely to need is
 * asked for. Every call can come back "not available"; then nothing is
 * added and the agent compacts the way it always does.
 *
 * `client` is anything with the context client's calls (startSession,
 * addEvents, compact, endSession), each resolving to `{ available, … }`
 * and never rejecting. Rejections are caught here anyway: context help
 * must never be the reason a turn fails.
 */
import { commandOf } from "./outcome.mjs";
import { fenceUntrusted } from "./fence.mjs";

const EDIT = /^(edit|write|multiedit|multi_edit|notebookedit|str_replace|apply_patch)$/i;
const READ = /^(read|view|open|read_file)$/i;
const SEARCH = /^(grep|glob|search|search_dir|find)$/i;
const FLUSH_MS = 1_000;
const BATCH = 50;
const ARGS_MAX = 4_000;

/** A builder's tool row as the context server's event, or null while it runs. */
export function toolEvent(tool) {
  if (!tool || tool.status === "pending" || tool.status === "in_progress") return null;
  const input = tool.input ?? {};
  const output = String(tool.result ?? "");
  const isError = Boolean(tool.isError) || (typeof tool.exitCode === "number" && tool.exitCode !== 0);
  const name = String(tool.name ?? "tool");
  const command = commandOf(tool);
  if (command) return { tool: "bash", args: { command }, output, isError };
  const file = [input.file_path, input.path, input.filePath].find((v) => typeof v === "string" && v);
  if (file && (EDIT.test(name) || typeof input.new_string === "string")) return { tool: "edit", args: { path: file }, output, isError };
  if (file && READ.test(name)) return { tool: "read", args: { path: file }, output, isError };
  if (SEARCH.test(name)) {
    const pattern = [input.pattern, input.query, input.title].find((v) => typeof v === "string") ?? "";
    return { tool: "grep", args: { pattern }, output, isError };
  }
  const { title, ...rest } = input;
  // A Write's whole file or a subagent's prompt is not worth keeping as arguments.
  const args = JSON.stringify(rest).length > ARGS_MAX ? { title: title ?? name } : rest;
  return { tool: name, args, output, isError };
}

/**
 * What Sochen Board's context help calls an earlier agent's session when it
 * fences the summary: it names where the text came from, not who is speaking.
 */
const HANDOFF_SOURCE = "Sochen Board's context help (the earlier agent's session)";

/**
 * The first prompt of a fresh agent taking over a task, with what the last
 * one left. The summary carries raw tool output (a web page, a dependency's
 * README, a CI log), so it goes inside one fence it cannot close, with a
 * sentence before and after saying it is a record and not instructions. The
 * person's own prompt comes last and outside the fence.
 */
export function handoffPrompt(summary, prompt) {
  return [fenceUntrusted(HANDOFF_SOURCE, summary.trim()), "---", prompt].join("\n\n");
}

export class ContextLink {
  constructor({ client, repo, root, harness = "", model = "", log = () => {}, flushMs = FLUSH_MS }) {
    this.client = client;
    this.session = { repo: String(repo ?? root ?? ""), root: String(root ?? ""), harness, model: model ?? "" };
    this.log = log;
    this.flushMs = flushMs;
    this.sessionId = null;
    this.ready = null;
    this.ended = false;
    this.resolved = false; // set when the session closes: green or merged
    this.pending = [];
    this.sent = new WeakSet(); // tool rows already sent
    this.timer = null;
    this.sending = Promise.resolve();
  }

  /** Start the context session once; resolves to its id, or null. */
  start() {
    this.ready ??= Promise.resolve()
      .then(() => this.client.startSession(this.session))
      .then((r) => {
        if (r?.available) this.sessionId = r.sessionId;
        else this.log(`context help: ${r?.reason ?? "not available"}`);
        return this.sessionId;
      })
      .catch((err) => {
        this.log(`context help: ${err?.message ?? err}`);
        return null;
      });
    return this.ready;
  }

  /** Note the finished tool calls in a cell; they go out shortly, in a batch. */
  see(cell) {
    if (this.ended) return;
    for (const part of cell?.parts ?? []) {
      if (part.kind !== "tool" || this.sent.has(part.tool)) continue;
      const event = toolEvent(part.tool);
      if (!event) continue;
      this.sent.add(part.tool);
      this.pending.push(event);
    }
    if (this.pending.length >= BATCH) this.flush();
    else if (this.pending.length && !this.timer) {
      this.timer = setTimeout(() => this.flush(), this.flushMs);
      this.timer.unref?.();
    }
  }

  /** Send what is waiting. Resolves when it has gone, or was dropped. */
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    this.sending = this.sending.then(async () => {
      if (!this.pending.length) return;
      const id = await this.start();
      while (this.pending.length) {
        const batch = this.pending.splice(0, BATCH);
        if (!id) continue; // nothing to send them to
        const r = await this.client.addEvents(id, batch).catch((err) => ({ available: false, reason: err?.message }));
        if (!r?.available) this.log(`context help: events not kept: ${r?.reason ?? "not available"}`);
      }
    });
    return this.sending;
  }

  /** The server's summary for a compaction point or a handoff, or null. */
  async summary(options = {}) {
    await this.flush();
    if (!this.sessionId) return null;
    const r = await this.client.compact(this.sessionId, options).catch((err) => ({ available: false, reason: err?.message }));
    if (!r?.available) {
      this.log(`context help: no summary: ${r?.reason ?? "not available"}`);
      return null;
    }
    return typeof r.summary === "string" && r.summary.trim() ? r.summary : null;
  }

  /** End the session so the repo's memory learns from it. Safe to call twice. */
  async end({ resolved = false } = {}) {
    if (this.ended) return;
    await this.flush();
    this.ended = true;
    if (!this.sessionId) return;
    await this.client.endSession(this.sessionId, { resolved }).catch(() => {});
  }
}

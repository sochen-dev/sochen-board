/**
 * What an agent is doing, in plain words: "reading src/total.mjs",
 * "editing 2 files", "running npm test", "updating its plan".
 *
 * Every driver names its tools its own way (Claude Code's Read, Edit,
 * Bash and TodoWrite; Codex's item types; ACP's tool kinds). The board,
 * the tray and the notifications never show those names: they show the
 * phrase this module makes, in the present for what is happening now and
 * in the past for a finished row in the thread. A tool it does not know
 * is "working", never its raw name.
 */
import { isAbsolute, relative, sep } from "node:path";
import { agentEntry } from "./agents/registry.mjs";

/** A file inside the task's folder, named from that folder with forward
    slashes; anything outside it keeps its full path. */
export function relativeIn(cwd, file) {
  if (!cwd || !file) return file;
  const rel = relative(cwd, file);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return file;
  return rel.split(sep).join("/");
}

const clip = (text, max) => {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
};

/** The command itself: its first line, without a shell wrapper, short. */
export function shortCommand(command) {
  const text = String(Array.isArray(command) ? command.join(" ") : (command ?? "")).trim();
  const inner = text.match(/-Command\s+'(.*)'$|-l?c\s+'(.*)'$|-l?c\s+"(.*)"$/s);
  const line = (inner?.[1] ?? inner?.[2] ?? inner?.[3] ?? text).split(/\r?\n/).find((l) => l.trim()) ?? "";
  return clip(line, 48);
}

const hostOf = (url) => {
  try {
    return new URL(String(url)).host || null;
  } catch {
    return null;
  }
};

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Each kind of action: its group (for a thread's summary line) and its two phrasings. */
const say = (group, now, past) => ({ group, now, past });

const KNOWN = {
  read: (o) => say("read", o ? `reading ${o}` : "reading files", o ? `read ${o}` : "read files"),
  list: () => say("read", "looking through files", "looked through files"),
  edit: (o) => say("edit", o ? `editing ${o}` : "editing files", o ? `edited ${o}` : "edited files"),
  write: (o) => say("edit", o ? `writing ${o}` : "writing a file", o ? `wrote ${o}` : "wrote a file"),
  delete: (o) => say("edit", o ? `deleting ${o}` : "deleting files", o ? `deleted ${o}` : "deleted files"),
  move: (o) => say("edit", o ? `moving ${o}` : "moving files", o ? `moved ${o}` : "moved files"),
  run: (o) => say("run", o ? `running ${o}` : "running a command", o ? `ran ${o}` : "ran a command"),
  output: () => say("run", "checking a command's output", "checked a command's output"),
  stop: () => say("run", "stopping a command", "stopped a command"),
  search: () => say("search", "searching the code", "searched the code"),
  find: () => say("search", "looking for files", "looked for files"),
  fetch: (o) => say("web", o ? `reading ${o}` : "reading a web page", o ? `read ${o}` : "read a web page"),
  web: () => say("web", "searching the web", "searched the web"),
  plan: () => say("plan", "updating its plan", "updated its plan"),
  present: () => say("plan", "showing you its plan", "showed you its plan"),
  think: () => say("other", "thinking", "thought it through"),
  helper: () => say("helper", "working with a helper agent", "worked with a helper agent"),
  tools: () => say("other", "looking up its tools", "looked up its tools"),
  service: (o) => say("other", o ? `using ${o}` : "using a connected tool", o ? `used ${o}` : "used a connected tool"),
  other: () => say("other", "working", "used a tool"),
};

/** Claude Code's tools, by name. */
const CLAUDE = {
  Read: "read", NotebookRead: "read", LS: "list",
  Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", Write: "write",
  Bash: "run", PowerShell: "run", BashOutput: "output", KillShell: "stop", KillBash: "stop",
  Grep: "search", Glob: "find",
  WebFetch: "fetch", WebSearch: "web",
  TodoWrite: "plan", ExitPlanMode: "present", ToolSearch: "tools",
  Task: "helper", Agent: "helper",
};

/**
 * Sochen Board's own tools (the sochen-inbox server, drivers/claude.mjs INBOX_SERVER), in the
 * person's words: which page an agent opened matters more than which server it asked.
 */
const BOARD = {
  list_helpers: () => say("helper", "looking at which helpers it can start", "looked at which helpers it can start"),
  start_helper: (i) => { const a = agentEntry(first(i, "agent"))?.label ?? first(i, "agent"); return say("helper", a ? `starting a ${a} helper` : "starting a helper", a ? `started a ${a} helper` : "started a helper"); },
  helper_result: (i) => (Number(i?.wait_seconds) > 0 ? say("helper", "waiting on a helper", "waited on a helper") : say("helper", "reading a helper's result", "read a helper's result")),
  stop_helper: () => say("helper", "stopping a helper", "stopped a helper"),
  browser_open: (i) => { const h = hostOf(first(i, "url")); return say("web", h ? `opening ${h}` : "opening a page", h ? `opened ${h}` : "opened a page"); },
  browser_read: () => say("web", "reading a page", "read a page"),
  browser_click: () => say("web", "clicking on a page", "clicked on a page"),
  browser_type: () => say("web", "typing into a page", "typed into a page"),
  browser_select: () => say("web", "choosing on a page", "chose on a page"),
  browser_scroll: () => say("web", "scrolling a page", "scrolled a page"),
  browser_back: () => say("web", "going back a page", "went back a page"),
  browser_close: () => say("web", "closing a tab", "closed a tab"),
  browser_screenshot: () => say("web", "taking a screenshot of a page", "took a screenshot of a page"),
  browser_tabs: () => say("web", "looking at its tabs", "looked at its tabs"),
  sochen_browser: () => say("web", "asking Sochen's cloud browser", "asked Sochen's cloud browser"),
  sochen_browser_status: () => say("web", "checking on Sochen's cloud browser", "checked on Sochen's cloud browser"),
  send_message: () => say("other", "sending a message", "sent a message"),
  list_inbox: () => say("other", "reading its inbox", "read its inbox"),
  ask_person: (i) => (first(i, "form") ? say("other", "asking you, with a form", "asked you, with a form") : say("other", "asking you", "asked you")),
  show_ui: () => say("other", "showing you a card", "showed you a card"),
};

/** ACP's tool kinds, and the lower-case names some agents send instead. */
const ACP = {
  read: "read", edit: "edit", delete: "delete", move: "move", search: "search", execute: "run",
  think: "think", fetch: "fetch", command: "run", shell: "run", write: "write", grep: "search", glob: "find",
};

const first = (input, ...keys) => {
  for (const k of keys) if (typeof input?.[k] === "string" && input[k].trim()) return input[k].trim();
  return "";
};

/**
 * One tool call in plain words.
 *   name    the tool's name or ACP kind ("Read", "execute", "mcp__github__create_issue")
 *   input   its arguments, as the builder keeps them
 *   cwd     the task's folder, so paths are named from it
 * → { group, now, past }
 */
export function toolAction(name, input = {}, { cwd = null } = {}) {
  const i = input && typeof input === "object" ? input : {};
  const raw = String(name ?? "");
  const file = relativeIn(cwd, first(i, "file_path", "notebook_path", "path"));
  const files = Number.isInteger(i.files) ? i.files : Array.isArray(i.changes) ? i.changes.length : null;
  const target = files !== null && files !== 1 ? plural(files, "file") : file;

  // The board's own tools, by Claude Code's name (mcp__sochen-inbox__browser_open) or Codex's, which is its config key
  // (sochen_inbox.browser_open: drivers/codex-exec.mjs), or the server's own name (sochen-inbox.browser_open).
  const own = raw.match(/^(?:mcp__sochen-inbox__|sochen[-_]inbox\.)(\w+)$/);
  if (own && BOARD[own[1]]) return BOARD[own[1]](i);

  // A connected tool server: Claude Code's mcp__server__tool, Codex's server.tool.
  const mcp = raw.match(/^mcp__([^_]+(?:_[^_]+)*?)__/) ?? (raw.includes(".") && !raw.includes(" ") ? [null, raw.split(".")[0]] : null);
  if (mcp && mcp[1] && mcp[1] !== "mcp") return KNOWN.service(mcp[1].replace(/[_-]+/g, " "));
  if (mcp) return KNOWN.service(null);

  const kind = CLAUDE[raw] ?? ACP[raw.toLowerCase()] ?? null;
  switch (kind) {
    case "read":
    case "edit":
    case "write":
    case "delete":
    case "move":
      return KNOWN[kind](target);
    case "run": {
      const command = shortCommand(first(i, "command", "cmd") || (Array.isArray(i.command) ? i.command : ""));
      return KNOWN.run(command);
    }
    case "fetch":
      return KNOWN.fetch(hostOf(first(i, "url")));
    case null:
      return KNOWN.other();
    default:
      return KNOWN[kind]();
  }
}

/** The present-tense phrase alone, for a session's activity line. */
export const doing = (name, input, options) => toolAction(name, input, options).now;

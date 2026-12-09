/**
 * Fleet driver: Claude Code, natively.
 *
 * No adapter, no download: `claude -p --input-format stream-json
 * --output-format stream-json` is Claude Code's own multi-turn protocol.
 * We write one user message per turn to stdin and read its stream back
 * — the same message shapes it keeps in its session logs.
 *
 * Permissions: print mode has no terminal to ask on, so Claude Code's
 * `--permission-prompt-tool` calls an MCP tool and treats the JSON that
 * comes back as the decision. Sochen Board registers a tiny stdio MCP
 * server (permission-mcp.mjs) per session; it posts the question to the
 * fleet, which marks the session blocked — top of the queue — and polls
 * until the person answers. Deny by default if the fleet vanishes.
 *
 * Context help: Claude Code compacts its own history. With context help
 * on, a SessionStart hook for source "compact" (an http hook, in the
 * per-session `--settings` file) asks the fleet for the local context
 * server's summary, which Claude Code adds as context right after its own
 * summary. An empty answer leaves its compaction as it was.
 *
 * Steering: a user message written to stdin while a turn runs is taken
 * by Claude Code at its next step (after the tool call under way), in the
 * same turn; `--replay-user-messages` echoes each one as it is taken, so
 * a message that arrives as the turn ends is known to start the next one
 * (checked against Claude Code 2.1, 2 Dec 2026). The stream-json control
 * request `interrupt` ends the turn and keeps the process and the
 * session, so the next message continues the same conversation.
 *
 * Each message carries its own `uuid`, and the driver follows each one
 * until it is echoed. A turn ends only on a result after its own message
 * was taken, so the turn of a message Claude Code still had queued never
 * ends the turn of a later one. At an interrupt, a message sent mid-turn
 * and not taken yet is not "sent": the interrupt asks Claude Code to
 * cancel what is queued (`cancel_queued`), and its answer says which went
 * (`cancelled`) and which it kept (`still_queued`, from Claude Code 2.1
 * builds that report it). One that went comes back to the person
 * (`onSteerReturned`), to their composer. One it kept runs in a turn of
 * its own: after Stop and send, before the person's new message, whose
 * turn waits for it; after a plain Stop it is withdrawn
 * (`cancel_async_message`) and comes back too. An older build that says
 * neither is taken to have dropped it.
 *
 * The inbox: the desktop app's inbox tools (send_message, list_inbox,
 * ask_person) are a Streamable HTTP MCP server on 127.0.0.1, named in the
 * same per-session config with this task's own bearer token.
 *
 * `SOCHEN_CLAUDE="…"` overrides the binary (a pinned version, a
 * wrapper, or the fake used in tests).
 */
import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnAgent } from "../acp.mjs";
import { commandFromLine, launchEnv, resolveAgentBinary } from "../agent-bin.mjs";
import { terminateProcessTree } from "./process.mjs";
import { titleOf } from "../claude-stream.mjs";

// In a packaged app this file sits inside app.asar; the relay is a
// separate process, so it runs from the unpacked copy beside it.
const MCP_SERVER = fileURLToPath(new URL("../permission-mcp.mjs", import.meta.url))
  .replace(/app\.asar([\\/])/, "app.asar.unpacked$1");

export function claudeSpec() {
  const override = commandFromLine(process.env.SOCHEN_CLAUDE);
  if (override) return { label: "claude code", ...override, overridden: true };
  const found = resolveAgentBinary("claude");
  return { label: "claude code", command: found?.command ?? "claude", args: found?.args ?? [] };
}

/**
 * Sochen Board's permission modes, as Claude Code's own `--permission-mode`:
 *   read-only  plan mode: it reads and answers, and edits nothing
 *   ask        Claude Code's default: whatever it would ask comes to you
 *   edits      file edits in its folder go ahead; anything else still asks
 */
export const CLAUDE_PERMISSION = { "read-only": "plan", ask: null, edits: "acceptEdits" };

/**
 * `handover`: the task may be handed a signed-in tab (a task a person started, in "ask" or "read-only"). Its "ask" is
 * then said to Claude Code in words, `--permission-mode default`, so a `defaultMode` in the person's or the repo's
 * settings (acceptEdits, bypassPermissions...) cannot be what runs: a command-line mode wins over a settings file.
 * Allow rules and hooks in those files are not undone by a mode; the board refuses to hand a tab over while they exist
 * (main/claude-settings.mjs). Claude Code 2.1.339 accepts `default` here beside `manual`.
 */
export function claudePermissionArgs(permission = "ask", { handover = false } = {}) {
  if (!Object.hasOwn(CLAUDE_PERMISSION, permission)) throw new Error(`unknown permission mode: ${permission}`);
  const mode = CLAUDE_PERMISSION[permission] ?? (handover ? "default" : null);
  return mode ? ["--permission-mode", mode] : [];
}

/** ACP-style kind for Claude Code's tool names, for the queue's labels. */
function kindOf(name) {
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(name)) return "edit";
  if (name === "Read") return "read";
  if (/^(Bash|PowerShell)$/.test(name)) return "execute";
  if (/^(Glob|Grep)$/.test(name)) return "search";
  if (/^Web(Fetch|Search)$/.test(name)) return "fetch";
  return "other";
}

/**
 * The person's own memory files. `--setting-sources` does not cover them:
 * on 18 Oct a session started with "project,local" still read
 * ~/.claude/CLAUDE.md (instructions to file every task on a work board).
 * Claude Code's claudeMdExcludes keeps them out, while the repo's own
 * CLAUDE.md and .claude/CLAUDE.md still load.
 */
export function userMemoryExcludes(env = process.env) {
  const dir = (env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")).replace(/\\/g, "/").replace(/\/$/, "");
  return [`${dir}/CLAUDE.md`, `${dir}/rules/**`];
}

/**
 * The hooks for context help: after Claude Code compacts, it posts to the
 * fleet's relay, which answers with `additionalContext` or nothing.
 */
export function contextHooks({ fleetUrl, fleetToken = null, id }) {
  return {
    SessionStart: [
      {
        matcher: "compact",
        hooks: [
          {
            type: "http",
            url: `${fleetUrl}/api/fleet/${id}/context`,
            // Compaction on the context server may take up to 20 s.
            timeout: 30,
            ...(fleetToken ? { headers: { "x-sochen-token": fleetToken } } : {}),
          },
        ],
      },
    ],
  };
}

/** The app's inbox as Claude Code's MCP config names it, and its tools (the desktop's main/inbox-mcp.mjs). */
export const INBOX_SERVER = "sochen-inbox";
export const INBOX_TOOLS = ["send_message", "list_inbox", "ask_person", "list_helpers", "start_helper", "helper_result", "stop_helper"];
/** The browser tools the same server offers a task a person started (main/agent-browser.mjs). Their own checks decide what waits for the person. */
/** A handed-over tab's tools. The board offers them only to a task in "ask" or "read-only"; each action asks the person before it runs. */
export const HANDOVER_TOOLS = ["handover_status", "handover_read", "handover_scroll", "handover_click", "handover_type", "handover_enter", "handover_select", "handover_navigate"];
export const BROWSER_TOOLS = ["browser_open", "browser_read", "browser_click", "browser_type", "browser_select", "browser_scroll", "browser_back", "browser_close", "browser_screenshot", "browser_tabs"];
/** The cloud browser tools, offered with them while Sochen Cloud is connected (main/sochen-browser.mjs). A job runs only after the person says yes in the Sochen app. */
export const SOCHEN_TOOLS = ["sochen_browser", "sochen_browser_status"];

/**
 * The inbox as a Streamable HTTP server in Claude Code's MCP config: on
 * 127.0.0.1, with this task's own token. The file it is written to is
 * owner-only, like the permission relay's.
 */
export function inboxServer({ url, token }) {
  return { type: "http", url, headers: { Authorization: `Bearer ${token}` } };
}

/**
 * @param {string | null} [opts.settingSources] e.g. "project,local" to start
 *   Claude Code without the user's own settings; null keeps them all.
 * @param {string | null} [opts.model] a model name or alias for `--model`;
 *   null leaves Claude Code's own choice
 * @param {string} [opts.permission] read-only | ask | edits
 * @param {string | null} [opts.resume] a session id to continue, with
 *   Claude Code's own `--resume`
 * @param {boolean} [opts.contextHook] add the context help hook (needs fleetUrl)
 * @param {{ url: string, token: string } | null} [opts.inbox] the app's inbox
 *   tools: an MCP server on 127.0.0.1 with this task's own token
 */
/** How long an interrupt's answer, or a withdrawal's, is waited for before it is taken as not coming. */
const ANSWER_MS = 3_000;

export function createClaudeDriver({ id, cwd, fleetUrl, fleetToken, settingSources = null, model = null, permission = "ask", resume = null, contextHook = false, inbox = null, env: extraEnv = {}, log, onFrame, onPermission, onSteerReturned = () => {} }) {
  const spec = claudeSpec();
  // A task a person started, in "ask" or "read-only", may later be handed a tab: it is held to what it would ask from the start.
  const handoverEligible = Boolean(inbox?.browser) && permission !== "edits";
  const permissionArgs = claudePermissionArgs(permission, { handover: handoverEligible });
  let child = null;
  let holding = false; // a turn is held to "ask" (holdAsk), whatever the task's own mode
  let buffered = "";
  let turn = null; // { resolve, reject, own } for the in-flight prompt; `own` is its message
  // Every user message written to stdin, in order, until Claude Code takes it:
  // { uuid, text, steer, echoed }. A carried one (`carried`) was kept queued by
  // Claude Code at an interrupt and runs in a turn of its own.
  let sent = [];
  let replays = false; // this build echoes user messages (--replay-user-messages)
  let ownUuids = false; // ...with the uuid each was sent with (Claude Code 2.1 does)
  let interrupting = null; // { requestId, then, answer?, stopped? } for an interrupt asked of the turn in flight
  const asked = new Map(); // control request id → (response) => void
  const decisions = new Map(); // requestId → null | boolean
  const mcpFile = join(homedir(), ".sochen", `mcp-${id}.json`);
  const settingsFile = join(homedir(), ".sochen", `settings-${id}.json`);
  // Mid-turn messages and an interrupt that keeps the session.
  const driver = { kind: "claude", sessionId: null, steering: { now: true, stop: true }, inboxTools: Boolean(inbox) };

  function receive(msg) {
    onFrame("a2c", msg);
    if (msg.type === "system" && msg.subtype === "init") {
      driver.sessionId = msg.session_id ?? null;
    }
    if (msg.type === "user" && msg.isReplay) {
      replays = true;
      // Only our own messages count: a resumed session may replay its history.
      // By the uuid it was sent with; a build that does not echo those, in order.
      const byUuid = msg.uuid ? sent.find((x) => x.uuid === msg.uuid) : null;
      if (byUuid) ownUuids = true;
      const m = byUuid ?? (ownUuids ? null : sent.find((x) => !x.echoed));
      if (m) m.echoed = true;
    }
    if (msg.type === "control_response") {
      const r = msg.response ?? {};
      const answer = asked.get(r.request_id);
      if (answer) {
        asked.delete(r.request_id);
        answer(r.subtype === "success" ? (r.response ?? {}) : null);
      }
    }
    if (msg.type === "result" && turn) {
      releaseAsk();
      if (interrupting) return endInterrupted();
      // A message Claude Code has not taken yet starts a turn of its own
      // right after this one: the turn in flight ends with that one. And a
      // turn whose own message is not taken yet is another one's (a message
      // Claude Code kept queued at an interrupt): it is not this turn's end.
      if (replays && (sent.some((x) => !x.echoed) || (turn.own && !turn.own.echoed))) return;
      sent = sent.filter((x) => !x.echoed);
      const t = turn;
      turn = null;
      let stopReason = "end_turn";
      if (msg.is_error) stopReason = "error";
      else if (msg.subtype && msg.subtype !== "success") stopReason = msg.subtype;
      t.resolve({ stopReason });
    }
  }

  /** Ask Claude Code something on its control channel; `onAnswer` gets its response, or null when none came in time. */
  function control(request, onAnswer = () => {}) {
    const requestId = `${request.subtype}-${randomUUID()}`;
    const msg = { type: "control_request", request_id: requestId, request };
    let done = false;
    const once = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      onAnswer(r);
    };
    const timer = setTimeout(() => {
      asked.delete(requestId);
      once(null);
    }, ANSWER_MS);
    timer.unref?.();
    asked.set(requestId, once);
    onFrame("c2a", msg);
    child?.stdin.write(JSON.stringify(msg) + "\n");
    return requestId;
  }

  /** The interrupted turn's result: it ends as stopped; what was sent mid-turn and not taken is settled once the interrupt is answered. */
  function endInterrupted() {
    const stop = interrupting;
    interrupting = null;
    const t = turn;
    turn = null;
    stop.untaken = sent.filter((x) => !x.echoed && x.steer);
    // Whatever else was not taken went with the turn (the interrupt cancels what is queued).
    sent = [];
    stop.ended = true;
    if (stop.answered) settleStop(stop);
    t.resolve({ stopReason: "cancelled" });
  }

  /**
   * What became of the messages sent mid-turn that the stopped turn had
   * not taken: back to the person, or, kept queued by Claude Code, run in
   * a turn of their own before the next message (Stop and send) or
   * withdrawn and back to the person (a plain Stop).
   */
  function settleStop(stop) {
    const r = stop.answer;
    const cancelled = new Set(Array.isArray(r?.cancelled) ? r.cancelled : []);
    const kept = Array.isArray(r?.still_queued) ? new Set(r.still_queued) : null;
    const back = [];
    for (const m of stop.untaken) {
      if (cancelled.has(m.uuid) || !kept || !kept.has(m.uuid)) back.push(m);
      else if (stop.then) {
        m.carried = true;
        sent.unshift(m); // its turn comes before the next message's, which waits for it
      } else {
        control({ subtype: "cancel_async_message", message_uuid: m.uuid }, (answer) => {
          if (answer?.cancelled === true) return onSteerReturned([{ uuid: m.uuid, text: m.text }]);
          // Already taken off the queue for a turn: it runs, and that turn is the agent's own.
          m.carried = true;
          sent.unshift(m);
          log(`a message sent mid-turn could not be withdrawn after the stop (${answer ? "Claude Code had already started it" : "no answer"}); it runs in a turn of its own`);
        });
      }
    }
    if (back.length) onSteerReturned(back.map((m) => ({ uuid: m.uuid, text: m.text })));
  }

  driver.start = async ({ onExit }) => {
    const args = [
      ...spec.args,
      "-p",
      "--output-format",
      "stream-json",
      "--input-format",
      "stream-json",
      "--verbose",
      "--replay-user-messages",
      ...permissionArgs,
      ...(model ? ["--model", model] : []),
      ...(resume ? ["--resume", resume] : []),
    ];
    const extraSettings = {};
    // Claude Code's own memory (a folder it writes notes to, which later sessions of the project read): off for a task that may be
    // handed a tab, so what it read there cannot be left behind for a task that runs without anyone asking. The setting and the
    // environment variable both exist in 2.1.339; either alone is enough.
    if (handoverEligible) extraSettings.autoMemoryEnabled = false;
    if (settingSources) {
      args.push("--setting-sources", settingSources);
      if (!settingSources.split(",").includes("user")) extraSettings.claudeMdExcludes = userMemoryExcludes();
    }
    if (contextHook && fleetUrl) extraSettings.hooks = contextHooks({ fleetUrl, fleetToken, id });
    if (Object.keys(extraSettings).length) {
      await mkdir(join(homedir(), ".sochen"), { recursive: true, mode: 0o700 });
      // Owner-only: these files carry the relay token.
      await writeFile(settingsFile, JSON.stringify(extraSettings), { mode: 0o600 });
      args.push("--settings", settingsFile);
    }
    const servers = {};
    if (fleetUrl) {
      // The permission relay is registered as an MCP server.
      servers.sochen = {
        command: process.execPath,
        args: [MCP_SERVER],
        env: {
          SOCHEN_FLEET: fleetUrl,
          SOCHEN_SESSION: id,
          ...(fleetToken ? { SOCHEN_TOKEN: fleetToken } : {}),
          // Inside the desktop app execPath is Electron, which runs
          // the relay as plain Node only when asked to.
          ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
        },
      };
    }
    if (inbox) servers[INBOX_SERVER] = inboxServer(inbox);
    if (Object.keys(servers).length) {
      // The config goes through a file because inline JSON does not survive shells.
      await mkdir(join(homedir(), ".sochen"), { recursive: true, mode: 0o700 });
      await writeFile(mcpFile, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
      args.push("--mcp-config", mcpFile);
    }
    if (fleetUrl) args.push("--permission-prompt-tool", "mcp__sochen__permission");
    // The inbox's own tools need no permission prompt: whatever they send
    // waits for the person wherever it could make anything happen.
    if (inbox) args.push("--allowedTools", [...INBOX_TOOLS, ...(inbox.browser ? [...BROWSER_TOOLS, ...HANDOVER_TOOLS, ...SOCHEN_TOOLS] : [])].map((t) => `mcp__${INBOX_SERVER}__${t}`).join(","));

    // No API keys (they would bill the API, not the subscription), no
    // other vendor's keys, and no nesting marker (Claude Code refuses to
    // start inside a session). `extraEnv` is the task's own, such as its PORT.
    // A command named in SOCHEN_CLAUDE is not Claude Code as shipped: it gets no login token either.
    const env = launchEnv("claude", { extra: { ...extraEnv, ...(handoverEligible ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : {}) }, withLogin: !spec.overridden });

    child = spawnAgent({ ...spec, args }, cwd, env);
    child.stdout.on("data", (chunk) => {
      buffered += chunk.toString("utf8");
      let nl;
      while ((nl = buffered.indexOf("\n")) !== -1) {
        const line = buffered.slice(0, nl).trim();
        buffered = buffered.slice(nl + 1);
        if (!line) continue;
        try {
          receive(JSON.parse(line));
        } catch {
          // not protocol
        }
      }
    });
    child.stderr.on("data", (c) => log(c.toString().trim()));
    child.on("error", (err) => {
      turn?.reject(err);
      turn = null;
      onExit(null, err);
    });
    child.on("exit", (code) => {
      turn?.reject(new Error("agent exited"));
      turn = null;
      onExit(code);
    });
    // No handshake: the first message starts the conversation.
  };

  const writeUser = (text, { steer = false } = {}) => {
    const uuid = randomUUID();
    const msg = {
      type: "user",
      uuid,
      message: { role: "user", content: [{ type: "text", text }] },
    };
    onFrame("c2a", msg);
    const m = { uuid, text, steer, echoed: false };
    sent.push(m);
    child?.stdin.write(JSON.stringify(msg) + "\n");
    return m;
  };

  /**
   * Hold the next turn to "ask": a task that edits freely goes back to Claude
   * Code's default mode, so what it would do without asking comes to the
   * person, until that turn ends (or the task is closed). Resolves true when
   * Claude Code confirmed the mode; false means it did not, and the caller
   * must not send. A task already asking or read-only needs nothing.
   */
  driver.holdAsk = () =>
    new Promise((resolve) => {
      if (permission !== "edits" || holding) return resolve(true);
      if (!child) return resolve(false);
      control({ subtype: "set_permission_mode", mode: "default" }, (answer) => {
        holding = answer !== null;
        resolve(holding);
      });
    });

  /** Back to the mode the task was started with, when the held turn is over. */
  function releaseAsk() {
    if (!holding) return;
    holding = false;
    control({ subtype: "set_permission_mode", mode: CLAUDE_PERMISSION[permission] ?? "default" });
  }

  driver.prompt = (text) =>
    new Promise((resolve, reject) => {
      turn = { resolve, reject, own: null };
      interrupting = null;
      turn.own = writeUser(text);
    });

  /**
   * A message for the turn in flight: Claude Code reads it at its next
   * step. False when no turn is running (send it as a prompt instead).
   */
  driver.steer = (text) => {
    if (!turn || !child) return false;
    onFrame("c2a", { type: "steer", how: "mid-turn" });
    writeUser(text, { steer: true });
    return true;
  };

  /** Called by the permission relay: register the question, block. */
  driver.ask = ({ tool_name = "tool", input = {}, tool_use_id } = {}) => {
    const requestId = tool_use_id || `perm-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    decisions.set(requestId, null);
    onPermission({
      requestId,
      toolCall: {
        toolCallId: requestId,
        title: titleOf(tool_name, input, cwd) || tool_name,
        kind: kindOf(tool_name),
      },
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
    });
    return requestId;
  };

  driver.decision = (requestId) => {
    if (!decisions.has(requestId)) return { decided: true, allow: false };
    const d = decisions.get(requestId);
    return { decided: d !== null, allow: d === true };
  };

  driver.answerPermission = (requestId, optionId) => {
    decisions.set(requestId, /allow/i.test(optionId));
  };

  /**
   * Stop the turn in flight. `then`: a message of the person's follows it
   * (Stop and send), so a message Claude Code keeps queued may run first.
   */
  driver.cancel = ({ pendingRequestId, then = false } = {}) => {
    if (pendingRequestId !== undefined) decisions.set(pendingRequestId, false);
    const stop = turn ? { then: Boolean(then), answered: false, ended: false } : null;
    if (stop) interrupting = stop;
    // Claude Code's stream-json control channel; ignored by older builds.
    // `cancel_queued`: what was sent and not taken goes too, and the answer says which.
    control({ subtype: "interrupt", cancel_queued: true }, (answer) => {
      if (!stop) return;
      stop.answer = answer;
      stop.answered = true;
      if (stop.ended) settleStop(stop);
    });
  };

  /** The agent process's id, for a check that a connection to the board's tools comes from it (the desktop's peer check). */
  driver.pid = () => child?.pid ?? null;

  driver.close = () => {
    holding = false;
    terminateProcessTree(child);
    turn?.reject(new Error("session closed"));
    turn = null;
    for (const answer of asked.values()) answer(null);
    asked.clear();
    unlink(mcpFile).catch(() => {});
    unlink(settingsFile).catch(() => {});
  };

  return driver;
}

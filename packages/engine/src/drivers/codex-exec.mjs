/**
 * Fleet driver: Codex, through `codex exec --json`.
 *
 * The plain CLI, the way a person runs it in a terminal: one process per
 * turn, the prompt on stdin, events back as JSON lines. The first turn
 * starts a thread; every later turn is `codex exec resume <thread>`.
 * Sochen Board never touches Codex's login. It is the user's own `codex`,
 * signed in with their own ChatGPT plan, and an OPENAI_API_KEY in the
 * environment is stripped so it cannot switch them to API billing.
 *
 * Headless Codex has no one to ask for approval, so it runs in its
 * workspace-write sandbox and "needs you" means the turn ended. Each
 * finished command arrives as an item with a real exit code, which is
 * what the evidence gate reads (see test-run.mjs).
 *
 * Steering: a run reads its one prompt from stdin and nothing after it,
 * so there is no message mid-turn. Stopping ends the run; the next
 * prompt resumes the thread, as any later turn does.
 *
 * The desktop app's inbox tools reach it as a Streamable HTTP MCP server
 * named with `-c` on each turn, its token in a variable Codex reads.
 *
 * `SOCHEN_CODEX="…"` overrides the binary; `model` overrides the one
 * in ~/.codex/config.toml, which may name a model the plan cannot use.
 */
import { spawnAgent } from "../acp.mjs";
import { commandFromLine, launchEnv, resolveAgentBinary } from "../agent-bin.mjs";
import { terminateProcessTree } from "./process.mjs";

export function codexSpec() {
  const override = commandFromLine(process.env.SOCHEN_CODEX);
  if (override) return { label: "codex", ...override, overridden: true };
  const found = resolveAgentBinary("codex");
  return { label: "codex", command: found?.command ?? "codex", args: found?.args ?? [] };
}

/**
 * Codex's sandbox for each of Sochen Board's permission modes. Headless
 * Codex has no one to ask, so "ask" cannot be honoured literally: it runs
 * in the workspace-write sandbox, as "edits" does, and the sandbox is what
 * keeps it to its folder.
 */
export const CODEX_SANDBOX = { "read-only": "read-only", ask: "workspace-write", edits: "workspace-write" };

/** The variable Codex reads the inbox's bearer token from, so the token is never in argv. */
export const INBOX_TOKEN_ENV = "SOCHEN_INBOX_TOKEN";

/**
 * The app's inbox as a Streamable HTTP MCP server, through Codex's own
 * config overrides: `mcp_servers.<name>.url` and `bearer_token_env_var`
 * (https://developers.openai.com/codex/mcp).
 */
export function codexInboxArgs(inbox) {
  if (!inbox) return [];
  return ["-c", `mcp_servers.sochen_inbox.url=${JSON.stringify(inbox.url)}`, "-c", `mcp_servers.sochen_inbox.bearer_token_env_var="${INBOX_TOKEN_ENV}"`];
}

/** The argv for one turn: a new thread, or a resumed one. */
export function codexTurnArgs({ threadId = null, cwd, model = null, permission = "ask", inbox = null }) {
  if (!Object.hasOwn(CODEX_SANDBOX, permission)) throw new Error(`unknown permission mode: ${permission}`);
  const common = ["--json", "-c", `sandbox_mode="${CODEX_SANDBOX[permission]}"`, ...codexInboxArgs(inbox), ...(model ? ["-m", model] : [])];
  return threadId
    ? ["exec", "resume", threadId, ...common, "-"]
    : ["exec", ...common, "-C", cwd, "-"];
}

export function createCodexExecDriver({ cwd, model = null, permission = "ask", resume = null, inbox = null, env: extraEnv = {}, log, onFrame }) {
  const spec = codexSpec();
  codexTurnArgs({ cwd, permission }); // an unknown mode fails now, not at the first turn
  let child = null;
  let onExitOnce = null;
  let lastError = null;
  let stopping = false; // the run in flight was stopped on purpose
  // A thread to resume: the first turn is then `codex exec resume <thread>`.
  // No input mid-run; a stopped run's thread goes on with the next prompt.
  const driver = { kind: "codex-exec", sessionId: resume, steering: { now: false, stop: true }, inboxTools: Boolean(inbox) };
  // The inbox's token reaches Codex as a variable it is told to read, never in argv.
  // `extraEnv` is the task's own object, filled in (its PORT) once it starts: read it at each turn.
  const turnEnv = () => (inbox ? { ...extraEnv, [INBOX_TOKEN_ENV]: inbox.token } : extraEnv);

  driver.start = async ({ onExit }) => {
    // No long-lived process to start: each prompt is its own run.
    onExitOnce = onExit;
  };

  driver.prompt = (text) =>
    new Promise((resolve, reject) => {
      const args = [...spec.args, ...codexTurnArgs({ threadId: driver.sessionId, cwd, model, permission, inbox })];
      lastError = null;
      stopping = false;
      let buffered = "";
      let settled = false;
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };

      child = spawnAgent({ ...spec, args }, cwd, launchEnv("codex", { extra: turnEnv(), withLogin: !spec.overridden }));
      onFrame("c2a", { type: "prompt", text });
      child.stdin.end(text);

      child.stdout.on("data", (chunk) => {
        buffered += chunk.toString("utf8");
        let nl;
        while ((nl = buffered.indexOf("\n")) !== -1) {
          const line = buffered.slice(0, nl).trim();
          buffered = buffered.slice(nl + 1);
          if (!line) continue;
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            continue; // not protocol
          }
          onFrame("a2c", event);
          if (event.type === "thread.started") driver.sessionId = event.thread_id ?? driver.sessionId;
          if (event.type === "error" || event.type === "turn.failed") {
            lastError = event.error?.message ?? event.message ?? "Codex reported an error";
          }
          if (event.type === "turn.completed") settle(resolve, { stopReason: "end_turn" });
          if (event.type === "turn.failed") settle(resolve, { stopReason: "error", error: readableError(lastError) });
        }
      });
      child.stderr.on("data", (c) => log(c.toString().trim()));
      child.on("error", (err) => settle(reject, err));
      child.on("exit", (code) => {
        child = null;
        if (stopping) settle(resolve, { stopReason: "cancelled" });
        else if (code === 0) settle(resolve, { stopReason: "end_turn" });
        else settle(resolve, { stopReason: "error", error: readableError(lastError) ?? `codex exited with ${code}` });
      });
    });

  driver.answerPermission = () => {}; // headless: nothing ever asks
  driver.cancel = () => {
    if (!child) return;
    stopping = true;
    onFrame("c2a", { type: "stop" }); // for the thread: this run was stopped
    terminateProcessTree(child);
  };
  driver.close = () => {
    terminateProcessTree(child);
    onExitOnce?.(0);
  };
  return driver;
}

/** Codex nests the API's error JSON inside its message; show the sentence. */
export function readableError(message) {
  if (!message) return null;
  try {
    const inner = JSON.parse(message);
    return inner?.error?.message ?? message;
  } catch {
    return message;
  }
}

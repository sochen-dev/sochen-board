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
 * named with `-c` on each turn, its token in a variable Codex reads. Only
 * a Codex that reads that config (CODEX_INBOX_MIN or later, from
 * `codex --version`, read once per app start) gets them, so plain Codex
 * never depends on them; and a turn whose run fails to load its config
 * with them runs again once without, and the task's inbox tools go off.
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
 * The first Codex that takes the inbox: `mcp_servers.<name>.url` (a
 * Streamable HTTP server) with `bearer_token_env_var`. Read in Codex's
 * source (github.com/openai/codex, codex-rs/core/src/config_types.rs at
 * each release tag): up to rust-v0.44.0 a server needs `command`, so a
 * `url` alone fails the config load and the run exits before its turn;
 * rust-v0.45.0 takes `url` with an inline `bearer_token` and ignores
 * `bearer_token_env_var`, so the server would be called without the
 * token; rust-v0.46.0 is the first that reads `bearer_token_env_var`, and
 * it starts an HTTP server with no experimental flag set.
 */
export const CODEX_INBOX_MIN = "0.46.0";

/**
 * The version in `codex --version`'s output ("codex-cli 0.46.0", with or
 * without a pre-release part, a "v", colour codes or warnings around it),
 * or null when there is none.
 */
export function parseCodexVersion(out) {
  const text = String(out ?? "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  const semver = /v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(-[0-9A-Za-z.-]+)?(?![\d.])/;
  // The line that names Codex first; else the first version anywhere.
  const line = text.split(/\r?\n/).find((l) => /\bcodex[\w-]*\s+v?\d+\.\d+\.\d+/i.test(l)) ?? text;
  const m = semver.exec(line);
  return m ? `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}${m[4] ?? ""}` : null;
}

/** Semver order of two versions as parseCodexVersion gives them; a pre-release comes before its release. */
export function compareVersions(a, b) {
  const split = (v) => {
    const at = String(v).indexOf("-");
    const core = at < 0 ? String(v) : String(v).slice(0, at);
    return { nums: core.split(".").map(Number), pre: at < 0 ? null : String(v).slice(at + 1) };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i] ? -1 : 1;
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/** Whether a Codex of `version` takes the inbox (null, unknown: no). */
export function codexTakesInbox(version) {
  return Boolean(version) && compareVersions(version, CODEX_INBOX_MIN) >= 0;
}

const versions = new Map(); // command line → Promise<string | null>

/**
 * `codex --version`, read once per app start for each command line and
 * kept; null when it cannot be read or names no version.
 */
export function codexVersion(spec = codexSpec(), { timeoutMs = 10_000 } = {}) {
  const key = JSON.stringify([spec.command, spec.args ?? []]);
  if (!versions.has(key)) versions.set(key, readVersion(spec, timeoutMs));
  return versions.get(key);
}

/** Forget the versions read (for tests). */
export function forgetCodexVersions() {
  versions.clear();
}

function readVersion(spec, timeoutMs) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = spawnAgent({ ...spec, args: [...(spec.args ?? []), "--version"] }, process.cwd(), launchEnv("codex", { withLogin: false }));
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => terminateProcessTree(child), timeoutMs);
    const take = (chunk) => {
      if (out.length < 8_192) out += chunk.toString("utf8");
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.stdin.end();
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? parseCodexVersion(out) : null);
    });
  });
}

/**
 * Whether a run that exited `code` with no protocol event failed to load
 * its config, from what it wrote on stderr: Codex reads its config and
 * every `-c` before the turn, and exits non-zero with the error when it
 * cannot.
 */
export function configLoadFailed({ code, events = 0, stderr = "" }) {
  if (code === 0 || code === null || events > 0) return false;
  return /mcp_servers|sochen_inbox|bearer_token|config\.toml|-c overrides|error loading config|config(uration)? (file|override)|unknown (field|variant)|missing field|invalid type|did not match any variant|\btoml\b/i.test(String(stderr));
}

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

export function createCodexExecDriver({ cwd, model = null, permission = "ask", resume = null, inbox = null, env: extraEnv = {}, log, onFrame, onInboxOff = () => {} }) {
  const spec = codexSpec();
  codexTurnArgs({ cwd, permission }); // an unknown mode fails now, not at the first turn
  let child = null;
  let onExitOnce = null;
  let lastError = null;
  let stopping = false; // the run in flight was stopped on purpose
  // The inbox its runs name: the one it was given, once this Codex is known
  // to read it, and null from the moment it is not.
  let active = null;
  // A thread to resume: the first turn is then `codex exec resume <thread>`.
  // No input mid-run; a stopped run's thread goes on with the next prompt.
  // inboxTools: whether its runs get the inbox, known once it has started.
  const driver = { kind: "codex-exec", sessionId: resume, steering: { now: false, stop: true }, inboxTools: false };
  // The inbox's token reaches Codex as a variable it is told to read, never in argv.
  // `extraEnv` is the task's own object, filled in (its PORT) once it starts: read it at each turn.
  const turnEnv = () => (active ? { ...extraEnv, [INBOX_TOKEN_ENV]: active.token } : extraEnv);
  const inboxOff = (reason) => {
    active = null;
    driver.inboxTools = false;
    log(`inbox tools off for this task: ${reason}`);
    onInboxOff(reason);
  };

  driver.start = async ({ onExit }) => {
    // No long-lived process to start: each prompt is its own run.
    onExitOnce = onExit;
    if (!inbox) return;
    const version = await codexVersion(spec);
    if (codexTakesInbox(version)) {
      active = inbox;
      driver.inboxTools = true;
    } else {
      inboxOff(version
        ? `Codex ${version} is older than ${CODEX_INBOX_MIN}, the first that reads an HTTP MCP server with its token from a variable`
        : "`codex --version` did not say which Codex this is");
    }
  };

  /** One run of `codex exec` for `text`. One that fails to load its config with the inbox runs once more without it. */
  const run = (text, { first = true } = {}) =>
    new Promise((resolve, reject) => {
      const withInbox = active;
      const args = [...spec.args, ...codexTurnArgs({ threadId: driver.sessionId, cwd, model, permission, inbox: withInbox })];
      lastError = null;
      stopping = false;
      let buffered = "";
      let settled = false;
      let events = 0;
      let stderr = "";
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };

      child = spawnAgent({ ...spec, args }, cwd, launchEnv("codex", { extra: turnEnv(), withLogin: !spec.overridden }));
      if (first) onFrame("c2a", { type: "prompt", text });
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
          events++;
          onFrame("a2c", event);
          if (event.type === "thread.started") driver.sessionId = event.thread_id ?? driver.sessionId;
          if (event.type === "error" || event.type === "turn.failed") {
            lastError = event.error?.message ?? event.message ?? "Codex reported an error";
          }
          if (event.type === "turn.completed") settle(resolve, { stopReason: "end_turn" });
          if (event.type === "turn.failed") settle(resolve, { stopReason: "error", error: readableError(lastError) });
        }
      });
      child.stderr.on("data", (c) => {
        const t = c.toString();
        if (stderr.length < 16_384) stderr += t;
        log(t.trim());
      });
      child.on("error", (err) => settle(reject, err));
      child.on("exit", (code) => {
        child = null;
        if (stopping) return settle(resolve, { stopReason: "cancelled" });
        if (code === 0) return settle(resolve, { stopReason: "end_turn" });
        if (withInbox && first && !settled && configLoadFailed({ code, events, stderr })) {
          const said = stderr.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? `exit ${code}`;
          inboxOff(`Codex could not load its config with the inbox server (${said.slice(0, 200)}); the turn ran again without it`);
          settled = true;
          return void run(text, { first: false }).then(resolve, reject);
        }
        settle(resolve, { stopReason: "error", error: readableError(lastError) ?? `codex exited with ${code}` });
      });
    });

  driver.prompt = (text) => run(text);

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

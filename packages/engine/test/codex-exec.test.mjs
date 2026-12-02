import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_INBOX_MIN, INBOX_TOKEN_ENV, codexTakesInbox, codexTurnArgs, compareVersions, configLoadFailed, forgetCodexVersions, parseCodexVersion, readableError } from "../src/drivers/codex-exec.mjs";
import { Fleet } from "../src/fleet.mjs";

test("the first turn starts a thread in the task folder; later turns resume it", () => {
  assert.deepEqual(codexTurnArgs({ cwd: "C:\\work\\repo" }), [
    "exec", "--json", "-c", 'sandbox_mode="workspace-write"', "-C", "C:\\work\\repo", "-",
  ]);
  assert.deepEqual(codexTurnArgs({ threadId: "01a1", cwd: "C:\\work\\repo", model: "model-a" }), [
    "exec", "resume", "01a1", "--json", "-c", 'sandbox_mode="workspace-write"', "-m", "model-a", "-",
  ]);
});

test("read-only runs in Codex's read-only sandbox; ask and edits in workspace-write", () => {
  assert.ok(codexTurnArgs({ cwd: "/repo", permission: "read-only" }).includes('sandbox_mode="read-only"'));
  assert.ok(codexTurnArgs({ cwd: "/repo", permission: "edits" }).includes('sandbox_mode="workspace-write"'));
  assert.throws(() => codexTurnArgs({ cwd: "/repo", permission: "anything" }), /unknown permission mode/);
});

test("the inbox goes to Codex as an HTTP MCP server through its own config overrides; the token only by name", () => {
  const inbox = { url: "http://127.0.0.1:9/mcp", token: "the-task-token" };
  const args = codexTurnArgs({ cwd: "/repo", inbox });
  assert.ok(args.includes('mcp_servers.sochen_inbox.url="http://127.0.0.1:9/mcp"'));
  assert.ok(args.includes(`mcp_servers.sochen_inbox.bearer_token_env_var="${INBOX_TOKEN_ENV}"`));
  assert.ok(!args.join(" ").includes("the-task-token"), "the token is never in argv");
  assert.ok(codexTurnArgs({ threadId: "01a1", cwd: "/repo", inbox }).includes('mcp_servers.sochen_inbox.url="http://127.0.0.1:9/mcp"'), "every turn, resumed ones too");
  assert.ok(!codexTurnArgs({ cwd: "/repo" }).join(" ").includes("mcp_servers"));
});

test("the prompt never goes in argv", () => {
  const args = codexTurnArgs({ cwd: "/repo" });
  assert.equal(args.at(-1), "-");
});

// The real turn.failed message Codex 0.141.0 printed when ~/.codex/config.toml
// named a model the ChatGPT plan cannot use (14 Oct 2026).
test("a plan-limited model error reads as its sentence", () => {
  const raw =
    '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'model-z\' model is not supported when using Codex with a ChatGPT account."}}';
  assert.equal(readableError(raw), "The 'model-z' model is not supported when using Codex with a ChatGPT account.");
  assert.equal(readableError("plain words"), "plain words");
});

// ── Which Codex gets the inbox ───────────────────────────────────────

test("codex --version is read whatever surrounds it; only 0.46.0 and later take the inbox", () => {
  assert.equal(parseCodexVersion("codex-cli 0.46.0\n"), "0.46.0");
  assert.equal(parseCodexVersion("\u001b[1mcodex-cli\u001b[0m 0.45.9"), "0.45.9");
  assert.equal(parseCodexVersion("WARNING: proxy 1.2.3 is old\ncodex-cli 0.50.1"), "0.50.1");
  assert.equal(parseCodexVersion("codex-cli v1.2.10-alpha.3"), "1.2.10-alpha.3");
  assert.equal(parseCodexVersion("no version here"), null);
  assert.equal(CODEX_INBOX_MIN, "0.46.0");
  for (const v of ["0.46.0", "0.46.1", "0.100.0", "1.0.0-beta.1"]) assert.equal(codexTakesInbox(v), true, v);
  for (const v of ["0.45.9", "0.40.0", "0.46.0-alpha.1", "0.0.0", null]) assert.equal(codexTakesInbox(v), false, String(v));
  assert.ok(compareVersions("0.9.0", "0.10.0") < 0, "numbers, not text");
});

test("a run that failed to load its config is told from one that failed its turn", () => {
  const said = "Error loading config.toml: missing field `command` in `mcp_servers.sochen_inbox`";
  assert.equal(configLoadFailed({ code: 1, events: 0, stderr: said }), true);
  assert.equal(configLoadFailed({ code: 1, events: 0, stderr: "Error: unknown field `bearer_token_env_var`" }), true);
  assert.equal(configLoadFailed({ code: 1, events: 3, stderr: said }), false, "it got as far as its turn");
  assert.equal(configLoadFailed({ code: 1, events: 0, stderr: "network unreachable" }), false);
  assert.equal(configLoadFailed({ code: 0, events: 0, stderr: said }), false);
});

const FAKE = join(import.meta.dirname, "fake-codex-exec.mjs");

async function codexTask(flags, { mcp = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "sochen-codex-inbox-"));
  const logFile = join(dir, "runs.jsonl");
  process.env.SOCHEN_CODEX = `node ${FAKE} ${flags}`;
  process.env.FAKE_CODEX_LOG = logFile;
  const closed = [];
  const defaults = mcp ? { mcp: { open: (id) => ({ url: "http://127.0.0.1:9/mcp", token: `token-for-${id}` }), close: (id) => closed.push(id) } } : {};
  const fleet = new Fleet({ record: false, defaults });
  const s = fleet.get(fleet.launch({ agent: "codex", cwd: dir, name: "inbox", verify: false, by: "person" }).id);
  const events = [];
  s.on("event", (e) => events.push(e));
  const runs = async () => (await readFile(logFile, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { fleet, s, closed, events, runs };
}

const until = (fn, ms = 8000) =>
  new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      if (fn()) return resolve();
      if (Date.now() - t0 > ms) return reject(new Error("timed out waiting"));
      setTimeout(tick, 20);
    };
    tick();
  });

const inboxFlags = (run) => run.argv.filter((a) => a.startsWith("mcp_servers."));

test("a Codex that reads the inbox config gets it on every run, its token in a variable; its version is read once", async () => {
  forgetCodexVersions();
  const { fleet, s, runs } = await codexTask("--fake-version 0.98.0");
  await until(() => s.status === "idle");
  assert.equal(s.snapshot().inboxTools, true);
  s.prompt("first");
  await until(() => s.status === "done");
  s.prompt("second");
  await until(() => s.status === "done" && s.builder.cells.length === 2);
  const turns = (await runs()).filter((r) => r.argv);
  assert.equal(turns.length, 2);
  for (const r of turns) {
    assert.equal(inboxFlags(r).length, 2);
    assert.equal(r.token, true);
  }
  // A second task on the same Codex: its version is not read again.
  const t = fleet.get(fleet.launch({ agent: "codex", cwd: s.cwd, name: "again", verify: false, by: "person" }).id);
  await until(() => t.status === "idle");
  assert.equal((await runs()).filter((r) => r.version).length, 1);
  await fleet.closeAll();
});

test("an older Codex gets no inbox flags and no token, and its task says why", async () => {
  forgetCodexVersions();
  const { fleet, s, closed, events, runs } = await codexTask("--fake-version 0.45.0");
  await until(() => s.status === "idle");
  assert.equal(s.snapshot().inboxTools, false);
  assert.match(s.snapshot().inboxOff, /0\.45\.0 is older than 0\.46\.0/);
  assert.deepEqual(closed, [s.id], "its token is revoked at once");
  assert.equal(events.filter((e) => e.type === "inbox-off").length, 1);
  s.prompt("plain codex");
  await until(() => s.status === "done");
  assert.equal(s.stopReason, "end_turn");
  const [run] = (await runs()).filter((r) => r.argv);
  assert.deepEqual(inboxFlags(run), []);
  assert.equal(run.token, false);
  await fleet.closeAll();
});

test("a Codex whose version cannot be read gets no inbox", async () => {
  forgetCodexVersions();
  const { fleet, s } = await codexTask("--fake-version not-a-version");
  await until(() => s.status === "idle");
  assert.equal(s.snapshot().inboxTools, false);
  assert.match(s.snapshot().inboxOff, /did not say which Codex/);
  await fleet.closeAll();
});

test("a run that fails to load its config with the inbox runs again once without it; the inbox stays off for the task", async () => {
  forgetCodexVersions();
  const { fleet, s, closed, events, runs } = await codexTask("--fake-version 0.98.0 --fake-old-config");
  await until(() => s.status === "idle");
  assert.equal(s.snapshot().inboxTools, true);
  s.prompt("do the work");
  await until(() => s.status === "done");
  assert.equal(s.stopReason, "end_turn", "the turn itself went through");
  assert.match(s.snapshot().lastReply, /do the work/);
  assert.equal(s.builder.cells.length, 1, "one turn in the thread, not two");
  assert.equal(s.snapshot().inboxTools, false);
  assert.match(s.snapshot().inboxOff, /could not load its config.*missing field `command`/);
  assert.deepEqual(closed, [s.id]);
  assert.equal(events.filter((e) => e.type === "inbox-off").length, 1);
  s.prompt("and more");
  await until(() => s.status === "done" && s.builder.cells.length === 2);
  const turns = (await runs()).filter((r) => r.argv);
  assert.deepEqual(turns.map((r) => inboxFlags(r).length), [2, 0, 0]);
  await fleet.closeAll();
});

test("without the inbox, Codex runs as it always did and is not asked its version", async () => {
  forgetCodexVersions();
  const { fleet, s, runs } = await codexTask("--fake-version 0.98.0", { mcp: false });
  await until(() => s.status === "idle");
  s.prompt("no inbox");
  await until(() => s.status === "done");
  assert.equal(s.snapshot().inboxTools, false);
  assert.equal(s.snapshot().inboxOff, undefined);
  assert.equal((await runs()).filter((r) => r.version).length, 0);
  await fleet.closeAll();
});

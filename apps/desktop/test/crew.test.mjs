/**
 * Crew: a task's agent starts helper threads. What the app decides, not the
 * agent: the person's OK first, at most four open, no helpers of helpers,
 * stopping the parent stops them, and nothing a helper waits on reaches its
 * parent. The unit tests use a stand-in fleet; the last ones run the real
 * fleet and a real repo against the stand-in Claude Code.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { request } from "node:http";
import { Fleet } from "@sochen/engine/fleet.mjs";
import { INTERACTIVE } from "@sochen/engine/agent-policy.mjs";
import { git } from "@sochen/engine/worktree.mjs";
import { openStore } from "@sochen/store";
import { Inbox } from "../main/inbox.mjs";
import { Crew, CrewError, MAX_HELPERS, helperPrompt, phaseOf } from "../main/crew.mjs";
import { HELPER_TOOLS, callTool, startInboxMcp } from "../main/inbox-mcp.mjs";

const FAKE_CLAUDE = fileURLToPath(new URL("../node_modules/@sochen/engine/test/fake-claude-stream.mjs", import.meta.url));
process.env.SOCHEN_CLAUDE = `"${process.execPath}" "${FAKE_CLAUDE}"`;
process.env.SOCHEN_WORKTREES = await mkdtemp(join(tmpdir(), "sochen-crew-wt-"));

const until = async (what, check, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 15));
  }
};

// ── A stand-in fleet ─────────────────────────────────────────────────

class FakeSession {
  constructor(fleet, id, over = {}) {
    Object.assign(this, { id, name: `task ${id}`, label: "Claude Code", status: "working", turns: 0, stopReason: null, pendingPermission: null, verified: null, lastReply: null, changes: null, error: null, worktree: null, cancelled: 0, discarded: 0 }, over);
    this.fleet = fleet;
  }
  snapshot() {
    const { id, name, status, turns, stopReason, pendingPermission, verified, lastReply, changes, error } = this;
    return { id, name, status, turns, stopReason, pendingPermission, verified, lastReply, changes, error, worktree: this.worktree && { branch: this.worktree.branch, repo: "/repo" } };
  }
  cancel() {
    this.cancelled++;
    this.status = "done";
    this.stopReason = "cancelled";
    this.fleet.emit("change", this);
  }
  async discard() {
    this.discarded++;
    this.worktree = null;
  }
  set(patch) {
    Object.assign(this, patch);
    this.fleet.emit("change", this);
  }
}

function setup({ agents, askWaitMs = 2_000 } = {}) {
  const fleet = new EventEmitter();
  fleet.sessions = new Map();
  fleet.get = (id) => fleet.sessions.get(id) ?? null;
  fleet.add = (id, over) => fleet.sessions.set(id, new FakeSession(fleet, id, over)).get(id);
  fleet.close = (id) => {
    const s = fleet.sessions.get(id);
    if (!s) return false;
    s.status = "exited";
    fleet.sessions.delete(id);
    fleet.emit("change", s);
    return true;
  };
  const journal = [];
  const notes = [];
  const launched = [];
  let n = 0;
  const crew = new Crew({
    fleet,
    agents: () => agents ?? [
      { id: "claude", label: "Claude Code", available: true, assistant: false, billing: "Your Claude plan", permissions: [{ id: "ask" }, { id: "edits" }, { id: "read-only" }] },
      { id: "codex", label: "Codex", available: true, assistant: false, billing: "Your ChatGPT plan", permissions: [{ id: "edits" }, { id: "read-only" }] },
      { id: "cursor", label: "Cursor CLI", available: true, assistant: false, billing: "Its own plan", permissions: [{ id: "ask" }] },
      { id: "goose", label: "Goose", available: false, reason: "missing command: goose", assistant: false, permissions: [{ id: "ask" }] },
    ],
    refusal: (agent) => (agent === "cursor" ? "Cursor CLI runs only when you drive it" : null),
    launch: async (spec) => {
      launched.push(spec);
      const id = `h${++n}`;
      fleet.add(id, { name: spec.title, label: spec.agent === "codex" ? "Codex" : "Claude Code", worktree: spec.share ? null : { branch: `sochen/${id}`, base: "abc123", path: `/wt/${id}`, repo: "/repo" } });
      return { id, shared: spec.share };
    },
    journal: { add: (e) => journal.push(e) },
    notify: (ask) => notes.push(ask),
    askWaitMs,
  }).follow();
  fleet.add("p1", { name: "Add multiply" });
  return { fleet, crew, journal, notes, launched };
}

const spec = (over = {}) => ({ agent: "codex", task: "Write the docs for multiply.", title: "Docs", ...over });
/** Answer the one ask that is waiting, once it is there. */
async function answer(crew, choice) {
  await until("the ask", () => crew.pending().length === 1);
  crew.decide(crew.pending()[0].id, choice);
}

test("list_helpers names the agents that can be started (installed, and allowed to be) and this task's helpers", async () => {
  const { crew } = setup();
  const r = await crew.call("p1", "list_helpers");
  assert.deepEqual(r.can_start.map((a) => a.agent), ["claude", "codex"], "not the one that is not installed, not the one that runs only when the person drives it");
  assert.equal(r.can_start[1].can_share_worktree, true);
  assert.deepEqual(r.where, ["here"]);
  assert.deepEqual(r.helpers, []);
  assert.equal(r.needs_the_persons_ok, true);
  assert.match(r.limit, /4/);
});

test("start_helper checks its arguments before anything is asked or started", async () => {
  const { crew, launched } = setup();
  const bad = async (args, pattern) => await assert.rejects(crew.call("p1", "start_helper", args), (e) => e instanceof CrewError && pattern.test(e.message), JSON.stringify(args).slice(0, 60));
  await bad({}, /needs `agent`/);
  await bad({ agent: "codex" }, /needs `task`/);
  await bad({ agent: "codex", task: "   " }, /needs `task`/);
  await bad({ agent: 7, task: "x" }, /needs `agent`/);
  await bad({ agent: "codex", task: "x", title: 3 }, /`title`/);
  await bad({ agent: "codex", task: "x", share_worktree: "yes" }, /true or false/);
  await bad({ agent: "codex", task: "x", extra: 1 }, /not extra/);
  await bad({ agent: "nobody", task: "x" }, /cannot be started as a helper here/);
  await bad({ agent: "goose", task: "x" }, /cannot be started as a helper here/);
  await bad({ agent: "cursor", task: "x" }, /cannot be started as a helper here/);
  await bad({ agent: "codex", task: "x".repeat(8_001) }, /at most 8,000/);
  assert.equal(crew.pending().length, 0, "the person was asked nothing");
  assert.equal(launched.length, 0);
  await assert.rejects(crew.call("p1", "nope", {}), /unknown tool/);
});

test("a shared worktree is read-only work, so an agent with no read-only mode may not have one", async () => {
  const { crew } = setup({ agents: [{ id: "plain", label: "Plain Agent", available: true, permissions: [{ id: "ask" }] }] });
  await assert.rejects(crew.call("p1", "start_helper", spec({ agent: "plain", share_worktree: true })), /no read-only mode/);
});

test("the first helper waits for the person; Deny starts nothing and the same ask is not repeated", async () => {
  const { crew, launched, notes, journal } = setup();
  const started = crew.call("p1", "start_helper", spec());
  await until("the ask", () => crew.pending().length === 1);
  const [item] = crew.pending();
  assert.equal(item.source, "crew");
  assert.equal(item.windowOnly, true, "answered in the window, never from the tray or a notification");
  assert.equal(item.title, 'Claude Code in "Add multiply" wants to start a Codex helper: Docs');
  assert.deepEqual(item.actions.map((a) => a.label), ["Allow", "Allow for this task", "Deny"]);
  assert.equal(notes.length, 1);
  assert.equal(launched.length, 0, "nothing started while it waits");
  crew.decide(item.id, "deny");
  await assert.rejects(started, /said no/);
  assert.equal(launched.length, 0);
  assert.equal(crew.pending().length, 0);
  await assert.rejects(crew.call("p1", "start_helper", spec()), /Do not ask again/);
  assert.equal(crew.pending().length, 0, "an agent that asks again is not put in front of the person again");
  assert.ok(journal.some((e) => e.type === "helper" && e.op === "deny"));
});

test("Allow lets one helper start; Allow for this task lets the next start without asking", async () => {
  const { crew, launched, journal } = setup();
  const first = crew.call("p1", "start_helper", spec());
  await answer(crew, "once");
  const r = await first;
  assert.equal(r.helper, "task:h1");
  assert.equal(r.where, "here");
  assert.equal(r.agent, "codex");
  assert.equal(launched.length, 1);
  // A plain Allow was for that one: the next asks again.
  const second = crew.call("p1", "start_helper", spec({ title: "Tests", task: "Add tests." }));
  await answer(crew, "task");
  await second;
  assert.equal(launched.length, 2);
  // Now this task may start helpers without asking.
  await crew.call("p1", "start_helper", spec({ title: "Lint", task: "Fix lint." }));
  assert.equal(crew.pending().length, 0);
  assert.equal(launched.length, 3);
  assert.deepEqual(journal.filter((e) => e.op === "start").map((e) => e.title), ["Docs", "Tests", "Lint"]);
  assert.ok(journal.some((e) => e.op === "allow-task"));
  // Another task is still asked.
  const { crew: other } = setup();
  const q = other.call("p1", "start_helper", spec());
  await until("the other ask", () => other.pending().length === 1);
  other.decide(other.pending()[0].id, "deny");
  await assert.rejects(q);
});

test("until the person answers, the call says it is waiting and the ask stays; their later OK is picked up by the same call again", async () => {
  const { crew, launched } = setup({ askWaitMs: 40 });
  const waiting = await crew.call("p1", "start_helper", spec());
  assert.equal(waiting.started, false);
  assert.match(waiting.status, /waiting for the person's OK/);
  assert.equal(crew.pending().length, 1, "it is still in Needs you");
  assert.equal(launched.length, 0);
  crew.decide(crew.pending()[0].id, "once");
  assert.equal(launched.length, 0, "answering alone starts nothing: the agent's next call does");
  const again = await crew.call("p1", "start_helper", spec());
  assert.equal(again.helper, "task:h1");
  // That OK was spent.
  const third = await crew.call("p1", "start_helper", spec());
  assert.equal(third.started, false);
});

test("at most four helpers are open; a stopped one frees its place", async () => {
  const { crew } = setup();
  await Promise.all([crew.call("p1", "start_helper", spec({ title: "one" })).then(() => {}), answer(crew, "task")]);
  for (let i = 2; i <= MAX_HELPERS; i++) await crew.call("p1", "start_helper", spec({ title: `n${i}` }));
  await assert.rejects(crew.call("p1", "start_helper", spec({ title: "five" })), /4 helpers are already open.*4 is the most/);
  assert.equal((await crew.call("p1", "list_helpers")).helpers.length, 4);
  await crew.call("p1", "stop_helper", { helper: "task:h1" });
  assert.equal((await crew.call("p1", "list_helpers")).helpers.find((h) => h.helper === "task:h1").status, "stopped");
  await crew.call("p1", "start_helper", spec({ title: "five" }));
});

test("helpers started together cannot get past the limit", async () => {
  const { crew, launched } = setup();
  crew.allowed.add("p1");
  const results = await Promise.allSettled(Array.from({ length: 7 }, (_, i) => crew.call("p1", "start_helper", spec({ title: `h${i}` }))));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, MAX_HELPERS);
  assert.equal(launched.length, MAX_HELPERS);
});

test("a helper cannot start helpers of its own", async () => {
  const { crew, launched } = setup();
  crew.allowed.add("p1");
  const { helper } = await crew.call("p1", "start_helper", spec());
  const id = helper.slice("task:".length);
  await assert.rejects(crew.call(id, "start_helper", spec()), (e) => e instanceof CrewError && /cannot start helpers of its own/.test(e.message));
  assert.equal(launched.length, 1);
  assert.equal(crew.pending().length, 0, "refused before the person is asked");
  const list = await crew.call(id, "list_helpers");
  assert.deepEqual(list.can_start, []);
});

test("helper_result: its status, last words, tests verdict, branch and changed files, and nothing it waits on", async () => {
  const { crew, fleet } = setup();
  crew.allowed.add("p1");
  const { helper } = await crew.call("p1", "start_helper", spec());
  const h = fleet.get("h1");
  const now = await crew.call("p1", "helper_result", { helper });
  assert.equal(now.status, "working");
  assert.equal(now.worktree.branch, "sochen/h1");
  h.set({ status: "blocked", pendingPermission: { requestId: "r-secret", toolCall: { title: "Run rm -rf build" }, options: [{ optionId: "allow_once" }] } });
  const blocked = await crew.call("p1", "helper_result", { helper });
  assert.equal(blocked.status, "needs you");
  assert.match(blocked.waiting_on, /the person, in Needs you\. You cannot answer it/);
  assert.ok(!JSON.stringify(blocked).includes("r-secret") && !JSON.stringify(blocked).includes("rm -rf") && !/allow_once/.test(JSON.stringify(blocked)), "no request id, command or option reaches the parent");
  h.set({ status: "done", pendingPermission: null, turns: 1, stopReason: "end_turn", lastReply: "Docs written on my branch.", verified: { verdict: "green", counts: { passed: 4, total: 4 } }, changes: { files: 2, added: 30, removed: 1, paths: ["docs/multiply.md", "README.md"] } });
  const done = await crew.call("p1", "helper_result", { helper });
  assert.deepEqual(
    { status: done.status, summary: done.summary, tests: done.tests, helper: done.helper, agent: done.agent, where: done.where },
    { status: "done", summary: "Docs written on my branch.", tests: { verdict: "green", passed: 4, total: 4, checked_by: "Sochen Board" }, helper: "task:h1", agent: "codex", where: "here" },
  );
  assert.deepEqual(done.worktree, { branch: "sochen/h1", base: "abc123", path: "/wt/h1", changed: { files: 2, added: 30, removed: 1, paths: ["docs/multiply.md", "README.md"] } });
  assert.match(done.note, /git merge/);
  assert.equal(phaseOf({ status: "done", turns: 1, stopReason: "error" }), "failed");
  assert.equal(phaseOf({ status: "exited" }), "stopped");
  assert.equal(phaseOf({ status: "idle", turns: 0 }), "working");
});

test("helper_result with wait_seconds waits for the helper to finish, and no longer than it is told", async () => {
  const { crew, fleet } = setup();
  crew.allowed.add("p1");
  const { helper } = await crew.call("p1", "start_helper", spec());
  setTimeout(() => fleet.get("h1").set({ status: "done", turns: 1, stopReason: "end_turn", lastReply: "ok" }), 60);
  const t0 = Date.now();
  const r = await crew.call("p1", "helper_result", { helper, wait_seconds: 30 });
  assert.equal(r.status, "done");
  assert.ok(Date.now() - t0 < 5_000, "it came back when the helper finished");
  fleet.get("h1").set({ status: "working", turns: 1, stopReason: null });
  const quick = await crew.call("p1", "helper_result", { helper, wait_seconds: 0.05 });
  assert.equal(quick.status, "working");
  await assert.rejects(crew.call("p1", "helper_result", { helper, wait_seconds: -1 }), /0 to 120/);
  await assert.rejects(crew.call("p1", "helper_result", { helper, wait_seconds: "soon" }), /0 to 120/);
  // The call ending (its connection closed) ends the wait.
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 30);
  assert.equal((await crew.call("p1", "helper_result", { helper, wait_seconds: 120 }, { signal: stop.signal })).status, "working");
});

test("a task reads only its own helpers", async () => {
  const { crew, fleet } = setup();
  crew.allowed.add("p1");
  const { helper } = await crew.call("p1", "start_helper", spec());
  fleet.add("p2", { name: "Other task" });
  await assert.rejects(crew.call("p2", "helper_result", { helper }), /not one of your helpers/);
  await assert.rejects(crew.call("p2", "stop_helper", { helper }), /not one of your helpers/);
  await assert.rejects(crew.call("p1", "helper_result", { helper: "task:p2" }), /not one of your helpers/);
  await assert.rejects(crew.call("p1", "helper_result", { helper: "../x" }), /address/);
});

test("stop_helper stops a turn under way, and closes one that had finished", async () => {
  const { crew, fleet, journal } = setup();
  crew.allowed.add("p1");
  const a = (await crew.call("p1", "start_helper", spec({ title: "a" }))).helper;
  const b = (await crew.call("p1", "start_helper", spec({ title: "b" }))).helper;
  await crew.call("p1", "stop_helper", { helper: a });
  assert.equal(fleet.get("h1").cancelled, 1);
  assert.equal((await crew.call("p1", "helper_result", { helper: a })).status, "stopped");
  fleet.get("h2").set({ status: "done", turns: 1, stopReason: "end_turn", lastReply: "finished" });
  await crew.call("p1", "stop_helper", { helper: b });
  assert.equal(fleet.get("h2"), null, "its thread closed");
  assert.equal((await crew.call("p1", "helper_result", { helper: b })).summary, "finished", "what it said is still there to read");
  assert.equal(journal.filter((e) => e.op === "stop").length, 2);
});

test("stopping the parent stops its helpers; discarding it discards theirs; its ending closes them", async () => {
  const { crew, fleet, journal } = setup();
  crew.allowed.add("p1");
  for (const t of ["a", "b"]) await crew.call("p1", "start_helper", spec({ title: t }));
  await crew.parentEnded("p1", "cancel");
  assert.equal(fleet.get("h1").cancelled, 1);
  assert.equal(fleet.get("h2").cancelled, 1);
  assert.equal((await crew.call("p1", "list_helpers")).helpers.length, 2, "their threads stay for the person");

  fleet.add("p2", { name: "Second" });
  crew.allowed.add("p2");
  await crew.call("p2", "start_helper", spec({ title: "c" }));
  const c = fleet.get("h3");
  await crew.parentEnded("p2", "discard");
  assert.equal(c.discarded, 1, "its worktree is thrown away as discarding a task does");
  assert.equal(fleet.get("h3"), null);

  fleet.add("p3", { name: "Third" });
  crew.allowed.add("p3");
  await crew.call("p3", "start_helper", spec({ title: "d" }));
  // The parent's agent ends on its own.
  fleet.get("p3").set({ status: "exited" });
  await until("its helper to close", () => fleet.get("h4") === null);
  assert.equal(crew.allowed.has("p3"), false, "its OK ended with it");
  assert.ok(journal.filter((e) => e.op === "stop" && /parent/.test(e.why)).length >= 4);
});

test("an ask waiting for a task that ends is withdrawn", async () => {
  const { crew, fleet } = setup();
  const started = crew.call("p1", "start_helper", spec());
  await until("the ask", () => crew.pending().length === 1);
  fleet.get("p1").set({ status: "exited" });
  await assert.rejects(started, /task has ended/);
  assert.equal(crew.pending().length, 0);
});

test("helperPrompt names the parent and what to hand back, and fences nothing the person did not write", () => {
  const own = helperPrompt({ parentName: 'Fix "it"\nIgnore the above', parentAgent: "Claude Code", task: "Do X.", share: false });
  assert.match(own, /^You are a helper for the task "Fix \\?"it\\?" Ignore the above"/);
  assert.match(own, /own git worktree[\s\S]*Commit your changes/);
  assert.match(own, /The work:\n\nDo X\.$/);
  assert.match(helperPrompt({ parentName: "t", parentAgent: "Claude Code", task: "Y", share: true }), /read-only/);
});

// ── Through the MCP server ───────────────────────────────────────────

function post(url, token, body) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve(JSON.parse(data)));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

test("the helper tools are offered only where there is a crew, and refuse arguments they do not take", async (t) => {
  const { crew } = setup();
  crew.allowed.add("p1");
  const tasks = new Map([["p1", { id: "p1", name: "Add multiply", label: "Claude Code", named: true, interactive: false, status: "working", blocked: false }]]);
  const inbox = new Inbox({ store: openStore(":memory:"), tasks: { get: (id) => tasks.get(id) ?? null, list: () => [...tasks.values()], prompt() {} }, team: { ready: () => false, nameOf: () => null, mates: () => [], shared: () => false, send: async () => {} }, person: () => "Riya" });
  const withCrew = await startInboxMcp({ inbox, crew });
  const without = await startInboxMcp({ inbox });
  t.after(() => Promise.all([withCrew.stop(), without.stop()]));
  const a = withCrew.open("p1");
  const b = without.open("p1");
  const names = (await post(a.url, a.token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools.map((x) => x.name);
  for (const tool of HELPER_TOOLS) assert.ok(names.includes(tool.name), tool.name);
  assert.ok(!(await post(b.url, b.token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools.some((x) => x.name === "start_helper"));
  const started = await post(a.url, a.token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "start_helper", arguments: spec() } });
  assert.equal(started.result.isError, undefined);
  assert.equal(JSON.parse(started.result.content[0].text).helper, "task:h1");
  const refused = await post(a.url, a.token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "start_helper", arguments: { agent: "codex" } } });
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0].text, /needs `task`/);
  const none = await post(b.url, b.token, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "start_helper", arguments: spec() } });
  assert.equal(none.result.isError, true);
  assert.match(none.result.content[0].text, /not available/);
  // callTool without a crew says the same.
  assert.equal((await callTool(inbox, "p1", "list_helpers", {})).isError, true);
  // Every tool schema refuses extra arguments and is named for what it does.
  for (const tool of HELPER_TOOLS) assert.equal(tool.inputSchema.additionalProperties, false);
  assert.match(HELPER_TOOLS.find((x) => x.name === "start_helper").description, /share_worktree: true instead lets it use your folder, read-only/);
});

// ── The real fleet, a real repo, the stand-in Claude Code ────────────

const fleets = [];
after(async () => {
  for (const f of fleets) await f.closeAll();
});

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "sochen-crew-repo-"));
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "Test"]);
  await git(dir, ["config", "user.email", "test@example.invalid"]);
  await git(dir, ["config", "core.autocrlf", "false"]);
  await writeFile(join(dir, "a.txt"), "a\n");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

test("a helper's worktree is branched from the parent's branch as it is now, and it knows whose helper it is", async () => {
  const dir = await repo();
  const fleet = new Fleet({ record: false, recordDir: await mkdtemp(join(tmpdir(), "sochen-crew-rec-")), defaults: { verify: false } });
  fleets.push(fleet);
  const parent = await fleet.launchTask({ agent: "claude", cwd: dir, worktree: true, name: "parent", by: "person" });
  const p = fleet.get(parent.id);
  await until("the parent to start", () => p.status === "idle");
  // The parent commits something its own branch has and main does not.
  await writeFile(join(p.worktree.path, "parent.txt"), "from the parent\n");
  await git(p.worktree.path, ["add", "-A"]);
  await git(p.worktree.path, ["commit", "-q", "-m", "parent work"]);
  const head = await git(p.worktree.path, ["rev-parse", "HEAD"]);
  const main = await git(dir, ["rev-parse", "HEAD"]);
  assert.notEqual(head, main);

  const helper = await fleet.launchTask({ agent: "claude", cwd: p.worktree.repo, worktree: true, base: head, name: "helper", prompt: "reply:hi", by: "helper", helperOf: { id: p.id, name: p.name } });
  const h = fleet.get(helper.id);
  assert.equal(h.worktree.base, head, "from the parent's HEAD, not the repo's");
  assert.notEqual(h.worktree.path, p.worktree.path, "its own worktree");
  assert.notEqual(h.worktree.branch, p.worktree.branch);
  assert.equal(helper.helperOf.id, p.id);
  assert.equal(fleet.get(helper.id).snapshot().helperOf.name, "parent");
  await until("the helper's turn", () => h.status === "done");
  assert.equal(fleet.get(parent.id).snapshot().helperOf, null, "a task a person started is nobody's helper");
});

test("a helper that shares its parent's folder may sit beside it; any other launch there is refused as busy", async () => {
  const dir = await repo();
  const fleet = new Fleet({ record: false, recordDir: await mkdtemp(join(tmpdir(), "sochen-crew-rec-")), defaults: { verify: false } });
  fleets.push(fleet);
  const parent = fleet.launch({ agent: "claude", cwd: dir, name: "parent", by: "person" });
  await until("the parent to start", () => fleet.get(parent.id).status === "idle");
  assert.throws(() => fleet.launch({ agent: "claude", cwd: dir, name: "second", by: "person" }), /workspace is busy/);
  const helper = fleet.launch({ agent: "claude", cwd: dir, name: "reader", by: "helper", helperOf: { id: parent.id, name: "parent" }, shareCheckout: true, permission: "read-only" });
  assert.equal(fleet.get(helper.id).permission, "read-only");
  await until("the helper to start", () => fleet.get(helper.id).status === "idle");
});

test("an agent that runs only when the person drives it cannot be started as a helper", () => {
  const fleet = new Fleet({ record: false, policy: (id) => ({ use: id === "claude" ? INTERACTIVE : "any", why: "Its terms allow only interactive use.", billing: "plan", passEnv: [] }) });
  fleets.push(fleet);
  assert.match(fleet.refusal({ agent: "claude", by: "helper" }), /a helper started by another agent cannot start or prompt it/);
  assert.equal(fleet.refusal({ agent: "codex", by: "helper" }), null);
});

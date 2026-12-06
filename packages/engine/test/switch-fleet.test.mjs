/**
 * A task moves to another agent: the same session, folder and thread, the
 * driver underneath swapped, each turn marked with the agent that took it,
 * and the task's mode never looser. Run with the fake Claude Code and the
 * fake Codex.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fleet } from "../src/fleet.mjs";

process.env.SOCHEN_CLAUDE = `node ${join(import.meta.dirname, "fake-claude-stream.mjs")}`;
process.env.SOCHEN_CODEX = `node ${join(import.meta.dirname, "fake-codex-exec.mjs")}`;

const fleets = [];
after(async () => {
  for (const f of fleets) {
    f.limits.close();
    await f.closeAll();
  }
});

const until = (fn, ms = 10_000) =>
  new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const v = fn();
      if (v) return resolve(v);
      if (Date.now() - t0 > ms) return reject(new Error("timed out waiting"));
      setTimeout(tick, 20);
    };
    tick();
  });

async function task(permission = "edits") {
  const fleet = new Fleet({ record: false });
  fleets.push(fleet);
  const cwd = await mkdtemp(join(tmpdir(), "sochen-switch-"));
  const s = fleet.get(fleet.launch({ agent: "claude", cwd, name: "switch", verify: false, by: "person", permission }).id);
  const events = [];
  s.on("event", (e) => events.push(e));
  await until(() => s.status === "idle");
  return { fleet, s, cwd, events };
}

test("the same task goes on with another agent: one id, one folder, one thread, each turn labelled", async () => {
  const { fleet, s, cwd, events } = await task();
  s.prompt("write:notes.txt first");
  await until(() => s.status === "done");
  s.queue.push("reply: queued for whoever is next");

  const snap = await fleet.switchAgent(s.id, "codex", { permission: "edits", why: { kind: "limit", until: "2026-12-06T15:45:00Z", window: "five_hour" } });
  assert.equal(snap.id, s.id);
  assert.equal(snap.agent, "codex");
  assert.equal(snap.agentLabel, "Codex");
  assert.equal(snap.cwd, cwd);
  assert.equal(snap.switchedFrom.agent, "claude");
  assert.deepEqual(snap.switchedFrom.limit, { window: "five_hour", resetsAt: "2026-12-06T15:45:00Z" });
  assert.equal(s.status, "idle");
  // The folder is as the first agent left it.
  assert.match(await readFile(join(cwd, "notes.txt"), "utf8"), /.+/);

  s.prompt("second, for Codex");
  await until(() => s.status === "done" || s.queue.length === 0);
  await until(() => s.builder.cells.length >= 2 && s.builder.cells[1].parts.some((p) => p.kind === "text" && /thread-fake-1: second, for Codex/.test(p.text)));
  assert.deepEqual(s.builder.cells.map((c) => c.agent).slice(0, 2), ["Claude Code", "Codex"]);
  assert.equal(s.builder.cells[0].prompt, "write:notes.txt first");
  // The switch is an event for the journal, and the queue stayed with the task.
  const switched = events.find((e) => e.type === "switched");
  assert.deepEqual([switched.from, switched.to, switched.permission], ["claude", "codex", "edits"]);
  assert.equal(fleet.list().length, 1);
});

test("the old agent's exit is not the task's: it stays usable after the swap", async () => {
  const { fleet, s } = await task();
  s.prompt("reply: one");
  await until(() => s.status === "done");
  await fleet.switchAgent(s.id, "codex", { permission: "edits" });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(s.status, "idle");
  assert.equal(s.error, null);
});

test("and back again: a fresh Claude Code turn lands in the same timeline", async () => {
  const { fleet, s } = await task();
  s.prompt("reply: one");
  await until(() => s.status === "done");
  await fleet.switchAgent(s.id, "codex", { permission: "edits" });
  s.prompt("two");
  await until(() => s.status === "done");
  await fleet.switchAgent(s.id, "claude", { permission: "edits" });
  s.prompt("reply: three");
  await until(() => s.status === "done" && s.builder.cells.length === 3);
  assert.deepEqual(s.builder.cells.map((c) => c.agent), ["Claude Code", "Codex", "Claude Code"]);
  assert.equal(s.turns, 3);
});

test("never mid-turn, never the same agent, never looser", async () => {
  const { fleet, s } = await task("ask");
  s.prompt("slow");
  await until(() => s.status === "working");
  await assert.rejects(fleet.switchAgent(s.id, "codex", { permission: "read-only" }), /wait for Claude Code to finish or stop it first/);
  s.interrupt();
  await until(() => s.status === "done");
  await assert.rejects(fleet.switchAgent(s.id, "claude"), /already on Claude Code/);
  // The task asks before edits: moving it to a looser mode is refused whatever the target.
  await assert.rejects(fleet.switchAgent(s.id, "codex", { permission: "edits" }), /never makes it looser/);
  // The same mode or a stricter one goes.
  const snap = await fleet.switchAgent(s.id, "codex", { permission: "read-only" });
  assert.equal(snap.permission, "read-only");
});

test("an agent that is not set up or runs only when you drive it is refused like a launch", async () => {
  const { fleet, s } = await task();
  s.prompt("reply: one");
  await until(() => s.status === "done");
  await assert.rejects(fleet.switchAgent(s.id, "no-such-agent"), /./);
  assert.equal(s.agent, "claude");
});

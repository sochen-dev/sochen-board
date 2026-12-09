/**
 * Shared test set-up: a temporary git repo, a store, an orchestrator on a
 * manual clock, and a scripted runner that stands in for agents where a
 * test needs to say exactly when a turn ends. The end-to-end tests drive
 * the engine's fake Claude Code instead.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "@sochen/engine/worktree.mjs";
import { openStore } from "@sochen/store";
import { ManualClock } from "../src/clock.mjs";
import { Orchestrator } from "../src/orchestrator.mjs";
import { parseWorkflow } from "../src/schema.mjs";

/** The agents test workflows may name, as the engine's fleet knows them. */
export const AGENTS = { claude: "claude", codex: "codex-exec" };

const cleanups = [];
export async function cleanupAll() {
  while (cleanups.length) await cleanups.pop()().catch(() => {});
}

export async function tempDir(prefix = "sochen-orch-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

/** A repo with one commit and a passing `node --test` suite. */
export async function tempRepo() {
  const dir = await tempDir("sochen-orch-repo-");
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "Test"]);
  await git(dir, ["config", "user.email", "test@example.invalid"]);
  await git(dir, ["config", "core.autocrlf", "false"]);
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "t", private: true, type: "module", scripts: { test: "node --test" } }));
  await mkdir(join(dir, "tests"));
  await writeFile(join(dir, "tests", "a.test.mjs"), 'import { test } from "node:test";\ntest("a", () => {});\n');
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

/** Parse a workflow, failing the test loudly when it does not validate. */
export function workflow(yaml) {
  const { workflow: wf, errors } = parseWorkflow(yaml, { agents: AGENTS });
  if (!wf) throw new Error(errors.map((e) => `${e.line}:${e.col} ${e.message}`).join("\n"));
  return wf;
}

/**
 * Stands in for the fleet. Each start is recorded with its hooks, so a
 * test can play the agent: report activity, end the turn, exit.
 */
export class ScriptedRunner {
  constructor({ onStart = null } = {}) {
    this.starts = [];
    this.onStart = onStart;
  }

  start(spec, hooks) {
    const entry = { spec, hooks, nudges: [], stopped: false };
    this.starts.push(entry);
    this.onStart?.(entry);
    return {
      nudge: (text) => entry.nudges.push(text),
      stop: () => {
        entry.stopped = true;
      },
    };
  }

  /** The turn ends, as the agent reports it. */
  finish(entry, result = {}) {
    entry.hooks.turn({ stopReason: "end_turn", reply: `done: ${entry.spec.key}`, error: null, ...result });
  }
}

/** A store in a temp folder and an orchestrator over it, on a manual clock. */
export async function setup({ runner = new ScriptedRunner(), clock = new ManualClock(), path = null, ...options } = {}) {
  const dir = await tempDir();
  const file = path ?? join(dir, "board.db");
  const store = openStore(file, { now: () => clock.now() });
  const worktrees = options.worktrees ?? join(dir, "wt");
  const orch = new Orchestrator({ store, runner, clock, agents: AGENTS, worktrees, testTrust: { check: () => "approved" }, ...options });
  cleanups.push(async () => {
    orch.stop();
    store.close();
  });
  return { store, orch, clock, runner, file, worktrees, dir };
}

/** Another orchestrator on the same database file: the app after a restart. */
export function reopen({ file, clock, worktrees }, { runner = new ScriptedRunner(), ...options } = {}) {
  const store = openStore(file, { now: () => clock.now() });
  const orch = new Orchestrator({ store, runner, clock, agents: AGENTS, worktrees, testTrust: { check: () => "approved" }, ...options });
  cleanups.push(async () => {
    orch.stop();
    store.close();
  });
  return { store, orch, runner };
}

/** Poll until `fn` is truthy, in real time (for real processes and git). */
export function until(fn, ms = 20_000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      let value;
      try {
        value = fn();
      } catch (err) {
        return reject(err);
      }
      if (value) return resolve(value);
      if (Date.now() - t0 > ms) return reject(new Error("timed out waiting"));
      setTimeout(tick, 15);
    };
    tick();
  });
}

/** Settle the orchestrator, then wait for a condition the settling should make true. */
export async function settle(orch, fn = () => true, ms = 20_000) {
  const t0 = Date.now();
  for (;;) {
    await orch.idle();
    if (fn()) return;
    if (Date.now() - t0 > ms) throw new Error("timed out settling");
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const attempts = (store, runId) =>
  store.db.prepare("SELECT a.*, s.name AS step FROM attempts a JOIN steps s ON s.id = a.step_id WHERE a.run_id = ? ORDER BY a.id").all(runId);

export const stepRow = (store, runId, name) => store.db.prepare("SELECT * FROM steps WHERE run_id = ? AND name = ?").get(runId, name);

export const kinds = (store, runId) => store.events({ taskId: runId }).map((e) => e.kind);

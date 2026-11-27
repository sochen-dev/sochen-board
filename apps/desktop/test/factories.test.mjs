/**
 * Factories in the app: the issues live tasks are on (so a factory does
 * not start the same one), each repo's factory file loaded with its
 * mistakes kept for the window, and "Start a factory" writing a file that
 * reads back, only for a repo the person added.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "@sochen/engine/worktree.mjs";
import { ManualClock, Orchestrator } from "@sochen/orchestrator";
import { openStore } from "@sochen/store";
import { createFactoryHost, liveSources } from "../main/factories.mjs";

const cleanups = [];
after(async () => {
  for (const fn of cleanups.reverse()) await fn();
});

const AGENTS = { claude: "claude", codex: "codex-exec" };
const WORKFLOW = `name: build
inputs:
  task: {}
steps:
  - id: build
    prompt: "{{inputs.task}}"
  - id: approve
    needs: [build]
    person: "Merge it?"
  - id: merge
    needs: [approve]
    merge: {}
`;

async function repoWith(files) {
  const dir = await mkdtemp(join(tmpdir(), "sochen-desk-fac-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(dir, rel, ".."), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "Test"]);
  await git(dir, ["config", "user.email", "test@example.invalid"]);
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

async function host(repos) {
  const dir = await mkdtemp(join(tmpdir(), "sochen-desk-fac-db-"));
  const clock = new ManualClock();
  const store = openStore(join(dir, "board.db"), { now: () => clock.now() });
  const orchestrator = new Orchestrator({ store, clock, agents: AGENTS, worktrees: join(dir, "wt") });
  cleanups.push(async () => {
    orchestrator.stop();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  let changes = 0;
  const h = createFactoryHost({
    orchestrator,
    integrations: null,
    repos: () => repos,
    liveTaskIds: () => ["task-1"],
    onChange: () => changes++,
    timers: { setInterval: () => null, clearInterval: () => {} },
  });
  return { h, store, changes: () => changes };
}

test("the issues live tasks are working on, from their started events", async () => {
  const { store } = await host([]);
  store.appendEvent({ kind: "started", taskId: "task-1", payload: { name: "Fix", source: { service: "github", ref: "acme/web#3" } } });
  store.appendEvent({ kind: "started", taskId: "task-2", payload: { name: "Other", source: { service: "github", ref: "acme/web#4" } } });
  store.appendEvent({ kind: "started", taskId: "task-3", payload: { name: "No source" } });
  assert.deepEqual(liveSources(store, ["task-1", "task-3"]), [{ service: "github", ref: "acme/web#3" }]);
  assert.deepEqual(liveSources(store, []), []);
});

test("each repo's factory file is loaded; one with mistakes says where, and never hides the others", async () => {
  const good = await repoWith({ ".sochen/workflows/build.yaml": WORKFLOW, ".sochen/factory.yaml": "factories:\n  - name: line\n    stations:\n      - workflow: build\n" });
  const bad = await repoWith({ ".sochen/factory.yaml": "factories:\n  - name: line\n    stations:\n      - workflow: missing\n" });
  const none = await repoWith({ "README.md": "no factory here\n" });
  const { h } = await host([good, bad, none]);
  await h.start();
  const v = h.view();
  assert.deepEqual(v.factories.map((f) => [f.name, f.repo]), [["line", good]]);
  assert.deepEqual(Object.keys(v.errors), [bad]);
  assert.match(v.errors[bad][0], /factory\.yaml:4:19: there is no workflow "missing" in \.sochen\/workflows/);
  assert.equal(h.view(), v, "kept until something changes");
  h.factories.pause(v.factories[0].id);
  await new Promise((r) => setImmediate(r));
  assert.notEqual(h.view(), v);
  assert.equal(h.view().factories[0].paused.by, "person");
});

test("Start a factory writes the file for an added repo, and loads it", async () => {
  const repo = await repoWith({ ".sochen/workflows/build.yaml": WORKFLOW });
  const { h } = await host([repo]);
  await h.start();
  await assert.rejects(h.create("/somewhere/else", { name: "x", routing: { rest: "build" } }), /add the repo first/);
  await assert.rejects(h.create(repo, { name: "x", routing: { rest: "nope" } }), /there is no workflow "nope"/);
  assert.equal(existsSync(join(repo, ".sochen", "factory.yaml")), false);
  const { file } = await h.create(repo, { name: "small-fixes", routing: { rest: "build" }, limits: { concurrent: 1 } });
  assert.equal(file, join(repo, ".sochen", "factory.yaml"));
  const f = h.view().factories[0];
  assert.equal(f.name, "small-fixes");
  assert.equal(f.limits.concurrent, 1);
  assert.deepEqual(f.people, ["merge"]);
  assert.deepEqual(f.intake.map((i) => i.kind), ["manual"]);
});

/**
 * Factories and agents' usage limits: a station whose agent is at its
 * limit takes no new work until the reset, unless the person named a
 * fallback of another maker for it, which may run on its own.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { parseFactories } from "../src/factory-schema.mjs";
import { knownAgents } from "../src/schema.mjs";
import { FakeSources, factories, factoryRepo } from "./factory-helpers.mjs";
import { cleanupAll, setup } from "./helpers.mjs";

after(cleanupAll);

const WORK = `name: work
inputs:
  task: {}
steps:
  - id: do
    prompt: "{{inputs.task}}"
  - id: ask
    needs: [do]
    person: "Look at it"
`;

const LINE = (station) => `factories:
  - name: line
    intake:
      - github: { repo: acme/web, label: agent }
    limits: { concurrent: 3 }
    stations:
      - workflow: work
${station}`;

const ISSUES = { github: [{ ref: "acme/web#1", title: "Crash on save", labels: ["agent"] }, { ref: "acme/web#2", title: "Slow page", labels: ["agent"] }] };

/** Stands in for the engine's PlanLimits: `paused` maps an agent to its pause. */
class Limits {
  constructor() {
    this.paused = {};
  }

  pausedFor(agent) {
    return this.paused[agent] ?? null;
  }
}

const AT_LIMIT = (label) => ({ kind: "limit", until: "2026-11-01T14:00:00.000Z", reason: `${label} reached its 5-hour limit; it resets at 14:00` });

async function line(station, limits = new Limits()) {
  const repo = await factoryRepo(LINE(station), { work: WORK });
  const ctx = await setup({ planLimits: limits, agents: knownAgents() });
  const f = factories(ctx, { sources: new FakeSources(ISSUES) });
  const loaded = await f.load(repo);
  assert.deepEqual(loaded.errors, []);
  ctx.orch.start();
  return { ...ctx, f, limits, id: loaded.factories[0].id };
}

const items = (store) => store.sql("SELECT * FROM factory_items ORDER BY id").all();
const agentsOf = (orch, runId) => orch.steps(runId).filter((s) => s.kind === "agent").map((s) => s.spec.agent);

test("a station whose agent is at its limit takes no new work, says why, and starts once it resets", async () => {
  const ctx = await line("        agent: claude\n");
  ctx.limits.paused.claude = AT_LIMIT("Claude Code");
  await ctx.f.pass();
  assert.deepEqual(items(ctx.store).map((i) => [i.status, i.reason]), [
    ["queued", "waiting: Claude Code reached its 5-hour limit; it resets at 14:00"],
    ["queued", "waiting: Claude Code reached its 5-hour limit; it resets at 14:00"],
  ]);
  const station = ctx.f.get(ctx.id).stations[0];
  assert.deepEqual([station.paused.agent, station.paused.until, station.paused.toFallback], ["claude", "2026-11-01T14:00:00.000Z", false]);
  ctx.limits.paused = {};
  await ctx.f.pass();
  assert.deepEqual(items(ctx.store).map((i) => i.status), ["running", "running"]);
});

test("with a fallback of another maker, new work goes to it while the station's agent is at its limit", async () => {
  const ctx = await line("        agent: claude\n        fallback: codex\n");
  ctx.limits.paused.claude = AT_LIMIT("Claude Code");
  await ctx.f.pass();
  const [one] = items(ctx.store);
  assert.equal(one.status, "running");
  assert.deepEqual(agentsOf(ctx.orch, one.run_id), ["codex"]);
  assert.ok(ctx.store.events({}).some((e) => e.kind === "factory.fallback" && e.payload.agent === "codex"));
  assert.equal(ctx.f.get(ctx.id).stations[0].paused.toFallback, true);
  // Once its own agent is free again, new work goes back to it.
  ctx.limits.paused = {};
  await ctx.f.add(ctx.id, { title: "By hand", task: "do this" });
  await ctx.f.pass();
  const last = items(ctx.store).at(-1);
  assert.deepEqual(agentsOf(ctx.orch, last.run_id), ["claude"]);
});

test("when the fallback is at its limit too, the work waits and says both", async () => {
  const ctx = await line("        agent: claude\n        fallback: codex\n");
  ctx.limits.paused.claude = AT_LIMIT("Claude Code");
  ctx.limits.paused.codex = AT_LIMIT("Codex");
  await ctx.f.pass();
  const [one] = items(ctx.store);
  assert.equal(one.status, "queued");
  assert.match(one.reason, /Claude Code reached its 5-hour limit.*its fallback is waiting too: Codex reached/);
});

const parse = (station) => parseFactories(LINE(station), { file: "factory.yaml", agents: knownAgents(), workflows: [{ file: "work.yaml", text: WORK }] });
const errorsOf = (station) => parse(station).errors.map((e) => e.message);

test("a fallback is read with the station, and refused where it would break the rules", () => {
  const ok = parse("        agent: claude\n        fallback: codex\n");
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.factories[0].factory.stations[0].fallback, "codex");
  assert.deepEqual(ok.factories[0].fallbacks.work.steps.filter((s) => s.agent).map((s) => s.agent), ["codex"]);
  // Another account or sign-in of the same maker is never a fallback.
  assert.match(errorsOf("        agent: claude\n        fallback: claude-acp\n").join("\n"), /same vendor/);
  assert.match(errorsOf("        agent: codex\n        fallback: codex-acp\n").join("\n"), /same vendor/);
  assert.match(errorsOf("        agent: claude\n        fallback: claude\n").join("\n"), /different one/);
  // An agent that runs only when the person drives it cannot take a factory's work.
  assert.match(errorsOf("        agent: claude\n        fallback: qwen\n").join("\n"), /only when you drive it/);
  // A tool on the person's own keys could be the same vendor's account: the app cannot tell.
  assert.match(errorsOf("        agent: claude\n        fallback: opencode\n").join("\n"), /cannot tell/);
  assert.match(errorsOf("        agent: claude\n        fallback: nobody\n").join("\n"), /does not know/);
});

test("a fallback that would change no step is refused", () => {
  const own = `name: work
inputs:
  task: {}
steps:
  - id: do
    agent: claude
    prompt: "{{inputs.task}}"
  - id: ask
    needs: [do]
    person: "Look at it"
`;
  const { errors } = parseFactories(LINE("        fallback: codex\n"), { file: "factory.yaml", agents: knownAgents(), workflows: [{ file: "work.yaml", text: own }] });
  assert.match(errors.map((e) => e.message).join("\n"), /names its own agent/);
});

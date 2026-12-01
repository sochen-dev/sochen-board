/**
 * Which agents may run on their own. An interactive agent is started only
 * by the person, from New task, and every prompt it gets is one they
 * typed: no workflow, factory, schedule, queue, review, handoff, retry or
 * teammate may start or prompt it. These tests pin that the engine
 * refuses, not just that a page hides the choice.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS, resolveAgent } from "../src/acp.mjs";
import { acpEnv, agentEnv } from "../src/agent-bin.mjs";
import { AGENT_POLICY, AgentUseError, CUSTOM_POLICY, STARTED_BY, policyFor, runsOnItsOwn, useRefusal } from "../src/agent-policy.mjs";
import { AgentSession, FLEET_AGENTS, Fleet, fleetAgentCatalog } from "../src/fleet.mjs";

const AGENT = `node ${join(import.meta.dirname, "fake-acp-agent.mjs")}`;
const ONLY_YOU = { use: "interactive", billing: "Your own plan", why: "For you to use yourself." };
const fleets = [];
after(async () => {
  for (const f of fleets) await f.closeAll();
});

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

/** A fleet in which the fake agent counts as interactive. */
async function interactiveFleet() {
  const dir = await mkdtemp(join(tmpdir(), "sochen-policy-"));
  const fleet = new Fleet({ record: false, recordDir: dir, policy: (agent) => (agent === AGENT ? ONLY_YOU : policyFor(agent)) });
  fleets.push(fleet);
  return fleet;
}

test("every agent the app offers has its own row in the policy table", () => {
  for (const id of Object.keys(FLEET_AGENTS)) assert.ok(Object.hasOwn(AGENT_POLICY, id), `${id} has no policy row`);
  for (const [id, p] of Object.entries(AGENT_POLICY)) {
    assert.ok(["any", "interactive"].includes(p.use), id);
    assert.ok(p.why && p.billing, `${id} says why and how it is paid for`);
  }
});

test("the defaults: Claude Code and Codex may run on their own, Antigravity on a personal plan only when you drive it", () => {
  assert.equal(policyFor("claude").use, "any");
  assert.equal(policyFor("codex").use, "any");
  assert.equal(policyFor("claude").note, "For heavy automation, an API key is safer.");
  assert.equal(policyFor("antigravity").use, "interactive");
  assert.equal(policyFor("claude-acp").billing, "API key, pay per use");
  assert.equal(runsOnItsOwn("antigravity"), false);
  assert.equal(policyFor("opencode").billing, "Your own API keys");
});

test("signed in with an API key, or an enterprise account, Antigravity may run on its own, and only then gets its key", () => {
  const plan = policyFor("antigravity", { signIn: "plan" });
  assert.deepEqual([plan.use, plan.signIn, plan.passEnv], ["interactive", "plan", []]);
  const keyed = policyFor("antigravity", { signIn: "api-key" });
  assert.deepEqual([keyed.use, keyed.signIn, keyed.passEnv, keyed.billing], ["any", "api-key", ["GEMINI_API_KEY"], "Gemini API key, pay per use"]);
  const work = policyFor("antigravity", { signIn: "enterprise" });
  assert.deepEqual([work.use, work.passEnv], ["any", []]);
  assert.equal(plan.detected, true);
  assert.equal(plan.keyChoice, false, "Antigravity is detected, not ticked");
});

test("agents with unclear plan terms run only when you drive them, until you say you use an API key", () => {
  for (const id of ["qwen", "kimi", "vibe", "grok"]) {
    assert.equal(policyFor(id).use, "interactive", id);
    assert.equal(policyFor(id).keyChoice, true, id);
    assert.equal(policyFor(id, { signIn: "api-key" }).use, "any", id);
    assert.equal(policyFor(id, { signIn: "enterprise" }).use, "interactive", `${id}: only an API key counts`);
    assert.equal(policyFor(id, { signIn: "api-key" }).passEnv.includes("GEMINI_API_KEY"), false, `${id} never gets the held key`);
    assert.deepEqual(policyFor(id).passEnv, [], `${id} gets no API key on a plan login`);
  }
  // An API key changes nothing where the plan already may.
  assert.equal(policyFor("claude", { signIn: "api-key" }).use, "any");
  assert.deepEqual(policyFor("claude", { signIn: "api-key" }).passEnv, []);
});

test("the held key reaches no agent but Antigravity in API-key mode", () => {
  const base = { PATH: "x", GEMINI_API_KEY: "not-a-real-value", gemini_api_key: "also-not-real", OTHER: "1" };
  assert.equal(agentEnv(base).GEMINI_API_KEY, undefined);
  assert.equal(agentEnv(base).gemini_api_key, undefined);
  assert.deepEqual(acpEnv(base), { PATH: "x", OTHER: "1" });
  assert.equal(acpEnv(base, {}, policyFor("antigravity", { signIn: "api-key" }).passEnv).GEMINI_API_KEY, "not-a-real-value");
  assert.equal(acpEnv(base, {}, policyFor("qwen", { signIn: "api-key" }).passEnv).GEMINI_API_KEY, undefined);
});

test("a command the person named runs anywhere, labelled as theirs to answer for", () => {
  const p = policyFor("node my-own-agent.mjs");
  assert.equal(p, CUSTOM_POLICY);
  assert.equal(p.use, "any");
  assert.equal(p.custom, true);
  assert.match(p.why, /your responsibility/);
});

test("Gemini CLI is not offered", () => {
  assert.equal(Object.keys(AGENTS).some((k) => /gemini/i.test(k) || /gemini/i.test(AGENTS[k].label)), false);
  assert.equal(Object.keys(FLEET_AGENTS).some((k) => /gemini/i.test(k)), false);
});

test("Antigravity launches only Google's own ACP server, and no override swaps in an adapter", () => {
  assert.deepEqual([AGENTS.antigravity.command, AGENTS.antigravity.args], ["agy", ["acp"]]);
  assert.equal(Object.values(AGENTS).some((a) => a.args.some((x) => /agy-acp/.test(x))), false);
  const env = { PATH: "", SOCHEN_ACP_ANTIGRAVITY: "npx -y some-adapter" };
  const entry = fleetAgentCatalog(env).find((a) => a.id === "antigravity");
  assert.equal(entry.available, false);
  assert.equal(entry.reason, "missing command: agy");
  assert.equal(entry.use, "interactive");
  assert.match(entry.why, /not in automated runs/);
  const prev = process.env.SOCHEN_ACP_ANTIGRAVITY;
  process.env.SOCHEN_ACP_ANTIGRAVITY = "npx -y some-adapter";
  try {
    assert.deepEqual(resolveAgent("antigravity"), { label: "Antigravity", command: "agy", args: ["acp"], fixed: true });
  } finally {
    if (prev === undefined) delete process.env.SOCHEN_ACP_ANTIGRAVITY;
    else process.env.SOCHEN_ACP_ANTIGRAVITY = prev;
  }
});

test("the catalog carries each agent's use, why and billing note, as signed in", () => {
  for (const a of fleetAgentCatalog({ PATH: "" })) {
    assert.ok(a.use && a.why && a.billing && a.auth, a.id);
  }
  const keyed = fleetAgentCatalog({ PATH: "" }, (id) => policyFor(id, { signIn: id === "antigravity" ? "api-key" : "plan" }));
  assert.equal(keyed.find((a) => a.id === "antigravity").use, "any");
  assert.equal(keyed.find((a) => a.id === "antigravity").auth, "api-key");
  assert.equal(keyed.find((a) => a.id === "qwen").use, "interactive");
});

test("the new presets launch their makers' own ACP commands", () => {
  assert.deepEqual([AGENTS.cursor.command, AGENTS.cursor.args], ["agent", ["acp"]]);
  assert.deepEqual([AGENTS.cline.command, AGENTS.cline.args], ["cline", ["--acp"]]);
  assert.deepEqual([AGENTS.vibe.command, AGENTS.vibe.args], ["vibe-acp", []]);
});

test("the refusal names the agent, who tried, and why", () => {
  assert.equal(useRefusal("claude", "workflow"), null);
  assert.equal(useRefusal("antigravity", "person"), null);
  const why = useRefusal("antigravity", "teammate", { label: "Antigravity" });
  assert.match(why, /^Antigravity runs only when you drive it, so a teammate's request cannot/);
  assert.match(why, /not in automated runs/);
});

test("no automation may launch an interactive agent, and an unnamed caller counts as automation", () => {
  const fleet = new Fleet({ record: false });
  for (const by of [...Object.keys(STARTED_BY).filter((b) => b !== "person"), null, "something-new"]) {
    assert.throws(
      () => fleet.launch({ agent: "antigravity", cwd: process.cwd(), prompt: "go", by }),
      (err) => err instanceof AgentUseError && /runs only when you drive it/.test(err.message),
      `launch by ${by} should be refused`,
    );
  }
  // Past the policy, the person's own launch meets only the usual readiness check.
  const prev = process.env.PATH;
  process.env.PATH = "";
  try {
    assert.throws(() => fleet.launch({ agent: "antigravity", cwd: process.cwd(), prompt: "go", by: "person" }), (err) => !(err instanceof AgentUseError) && /not ready/.test(err.message));
  } finally {
    process.env.PATH = prev;
  }
  assert.equal(fleet.list().length, 0);
  // In API-key mode, automation is let through to the same readiness check.
  const keyed = new Fleet({ record: false, policy: (id) => policyFor(id, { signIn: "api-key" }) });
  assert.equal(keyed.refusal({ agent: "antigravity", by: "workflow" }), null);
  assert.match(new Fleet({ record: false }).refusal({ agent: "qwen", by: "factory" }), /^Qwen Code runs only when you drive it, so a factory station cannot/);
});

test("the held key reaches a launched agent only when its policy passes it", async () => {
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "not-a-real-value";
  try {
    for (const [passEnv, said] of [[[], "absent"], [["GEMINI_API_KEY"], "present"]]) {
      const fleet = new Fleet({ record: false, policy: () => ({ use: "any", why: "", passEnv }) });
      fleets.push(fleet);
      const s = fleet.get(fleet.launch({ agent: AGENT, cwd: process.cwd(), by: "person" }).id);
      await until(() => s.status === "idle");
      s.prompt("which held key");
      await until(() => s.status === "done");
      assert.match(JSON.stringify(s.doc().cells), new RegExp(`held key ${said}`));
      fleet.close(s.id);
    }
  } finally {
    if (prev === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prev;
  }
});

test("a task in its own worktree is refused before the worktree is made", async () => {
  const fleet = await interactiveFleet();
  await assert.rejects(fleet.launchTask({ agent: AGENT, cwd: process.cwd(), prompt: "go", worktree: true, by: "review" }), AgentUseError);
  assert.equal(fleet.list().length, 0);
});

test("started by the person, an interactive agent may not bring queued Then… steps or another agent's handoff", async () => {
  const fleet = await interactiveFleet();
  assert.throws(() => fleet.launch({ agent: AGENT, cwd: process.cwd(), prompt: "go", queue: ["then this"], by: "person" }), /a queued Then… step cannot/);
  assert.throws(() => fleet.launch({ agent: AGENT, cwd: process.cwd(), prompt: "go", handoff: "run-1-step-1", by: "person" }), /a handoff from another agent cannot/);
  assert.equal(fleet.list().length, 0);
});

test("the person drives an interactive agent: it starts, but takes nothing queued", async () => {
  const fleet = await interactiveFleet();
  const snap = fleet.launch({ agent: AGENT, cwd: process.cwd(), name: "mine", by: "person" });
  assert.equal(snap.use, "interactive");
  const s = fleet.get(snap.id);
  await until(() => s.status === "idle");
  assert.throws(() => s.enqueue("later, do this"), AgentUseError);
  assert.throws(() => s.prompt("from the queue", { by: "queue" }), AgentUseError);
  assert.deepEqual(s.queue, []);
});

/** A session whose driver records prompts and ends each turn at once. */
function sessionWith(policy) {
  const s = new AgentSession({ id: "p1", name: "p", agent: "opencode", cwd: ".", record: false, verify: true, policy });
  const sent = [];
  s.driver = { sessionId: null, start: async () => {}, prompt: async (text) => (sent.push(text), { stopReason: "end_turn" }), cancel: () => {}, close: () => {} };
  s.status = "idle";
  return { s, sent };
}

test("the test gate still runs for an interactive agent, but a green run never sends the next step", async () => {
  const { s, sent } = sessionWith(ONLY_YOU);
  assert.equal(s.verifyEnabled, true, "the gate still checks and shows results");
  // Even a queue that somehow holds a step does not move on its own.
  s.queue.push("then add a test");
  s.verified = { verdict: "green", reason: "3/3 passed" };
  assert.equal(s.gate().open, false);
  assert.match(s.gate().reason, /you drive this agent/);
  s.verifyEnabled = false; // no real repo to check here
  s.prompt("fix the bug");
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(sent, ["fix the bug"]);
  assert.match(s.held.reason, /you drive this agent/);
  // Sending the held step is still not the person typing it.
  assert.throws(() => s.sendNext(), AgentUseError);
});

test("an agent that may run on its own keeps its queue", async () => {
  const { s, sent } = sessionWith(policyFor("opencode"));
  s.verifyEnabled = false;
  s.enqueue("first");
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(sent, ["first"]);
});

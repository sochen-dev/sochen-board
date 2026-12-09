/**
 * The app starts an agent on its own word only when that agent may run
 * on its own: a teammate's request and a second-agent review pick only
 * from those, an interactive agent is offered "Continue" by hand instead
 * of being resumed, and every launch in the main process says who starts
 * it, so the fleet can refuse what is not the person's.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AgentUseError } from "@sochen/engine/agent-policy.mjs";
import { Fleet, fleetAgentCatalog } from "@sochen/engine/fleet.mjs";
import { continueWith, requestAgent, reviewRefusal } from "../main/agent-use.mjs";
import { requestView, teamItems } from "../main/team-board.mjs";

/** The real catalog's policies, with every agent marked installed. */
const installed = (ids) => fleetAgentCatalog({ PATH: "" }).map((a) => ({ ...a, available: ids.includes(a.id) }));

test("a teammate's request runs on the default agent when it may take others' work", () => {
  const { agent, reason } = requestAgent(installed(["claude", "codex"]), "claude");
  assert.equal(agent.id, "claude");
  assert.equal(reason, null);
});

test("a teammate's request never picks an interactive agent, even the person's default", () => {
  const catalog = installed(["antigravity", "codex"]).map((a) => (a.id === "antigravity" ? { ...a, available: true } : a));
  assert.equal(requestAgent(catalog, "antigravity").agent.id, "codex");
  const only = installed([]).map((a) => (a.id === "antigravity" ? { ...a, available: true } : a));
  const none = requestAgent(only, "antigravity");
  assert.equal(none.agent, null);
  assert.match(none.reason, /^Antigravity runs only when you drive it, so it cannot take a teammate's request/);
});

test("with no agent allowed, a teammate's request offers only Decline, and says why", () => {
  const req = { id: "r2", kind: "run", direction: "in", peer: "BOB", peerName: "Bob", title: "Add a CSV export", repo: "web", prompt: "Add it", state: "waiting", at: "2026-11-27T09:05:00.000Z", taskId: null };
  const [item] = teamItems([requestView(req)], { agentLabel: null, refusal: "Antigravity runs only when you drive it." });
  assert.deepEqual(item.actions.map((a) => a.id), ["teamDecline"]);
  assert.equal(item.note, "Antigravity runs only when you drive it.");
});

test("a second-agent review refuses an interactive agent, and the same agent twice", () => {
  const catalog = installed(["claude", "codex"]).map((a) => (a.id === "antigravity" ? { ...a, available: true } : a));
  assert.equal(reviewRefusal(catalog, "codex", "claude"), null);
  assert.match(reviewRefusal(catalog, "antigravity", "claude"), /runs only when you drive it, so it cannot review/);
  assert.match(reviewRefusal(catalog, "claude-acp", "claude"), /different agent/);
  assert.match(reviewRefusal(catalog, "kiro", "claude"), /not set up/);
});

test("an earlier task with an interactive agent is offered Continue, not resumed", () => {
  const catalog = fleetAgentCatalog({ PATH: "" });
  assert.equal(continueWith(catalog, "Antigravity"), "antigravity");
  assert.equal(continueWith(catalog, "Claude Code"), null);
  assert.equal(continueWith(catalog, null), null);
});

test("the fleet refuses a teammate's request or a review for an interactive agent, whatever the page sent", async () => {
  const ONLY_YOU = { use: "interactive", billing: "Your own plan", why: "For you to use yourself." };
  const fleet = new Fleet({ record: false, policy: (agent) => (agent === "node mine.mjs" ? ONLY_YOU : { use: "any" }) });
  await assert.rejects(fleet.launchTask({ agent: "node mine.mjs", cwd: process.cwd(), prompt: "theirs", worktree: true, by: "teammate" }), (err) => err instanceof AgentUseError && /a teammate's request cannot/.test(err.message));
  assert.throws(() => fleet.launch({ agent: "node mine.mjs", cwd: process.cwd(), prompt: "review it", by: "review" }), /a second-agent review cannot/);
  assert.equal(fleet.list().length, 0);
});

test("every launch in the main process says who starts it", () => {
  const source = readFileSync(new URL("../main/index.mjs", import.meta.url), "utf8");
  const calls = [...source.matchAll(/fleet\.launch(?:Task)?\(\{/g)];
  assert.ok(calls.length >= 3);
  for (const call of calls) {
    // The call's own object literal, up to its closing "})".
    const args = source.slice(call.index, source.indexOf("})", call.index));
    const by = /\bby: "([a-z]+)"/.exec(args)?.[1];
    assert.ok(by, `a launch without "by" at offset ${call.index}`);
  }
  assert.match(source, /by: "person"/);
  assert.match(source, /by: "teammate"/);
  assert.match(source, /by: "review"/);
  assert.match(source, /by: "helper"/);
});

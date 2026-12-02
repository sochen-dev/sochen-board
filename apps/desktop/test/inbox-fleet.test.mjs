/**
 * The inbox on a real fleet, with a stand-in Claude Code: a message sent
 * while a turn runs reaches the agent only after that turn ends, as its
 * own prompt; and an agent the person must drive takes no message from
 * another agent, whatever the person allows.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Fleet } from "@sochen/engine/fleet.mjs";
import { INTERACTIVE } from "@sochen/engine/agent-policy.mjs";
import { openStore } from "@sochen/store";
import { Inbox, fleetTasks } from "../main/inbox.mjs";

const FAKE_CLAUDE = fileURLToPath(new URL("../node_modules/@sochen/engine/test/fake-claude-stream.mjs", import.meta.url));
process.env.SOCHEN_CLAUDE = `"${process.execPath}" "${FAKE_CLAUDE}"`;

const fleets = [];
after(async () => {
  for (const f of fleets) await f.closeAll();
});

const until = async (what, check, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
};

async function setup({ policy } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "sochen-inbox-fleet-"));
  const fleet = new Fleet({ record: false, recordDir: dir, ...(policy ? { policy } : {}) });
  fleets.push(fleet);
  const inbox = new Inbox({ store: openStore(":memory:"), tasks: fleetTasks(fleet), team: { ready: () => false, nameOf: () => null, mates: () => [], shared: () => false, send: async () => {} }, person: () => "Riya" });
  inbox.follow(fleet);
  return { fleet, inbox };
}

test("a message sent mid-turn waits, and is the next prompt once the turn ends", async () => {
  const { fleet, inbox } = await setup();
  const snap = fleet.launch({ agent: "claude", cwd: process.cwd(), name: "busy", prompt: "slow work", verify: false, by: "person" });
  const s = fleet.get(snap.id);
  await until("the turn to start", () => s.status === "working");
  const m = await inbox.send({ from: { kind: "person" }, to: `task:${snap.id}`, text: "Also add a test." });
  assert.equal(m.state, "queued");
  assert.equal(s.builder.cells.length, 1, "nothing was sent mid-turn");
  await until("the message to be delivered", () => inbox.get(m.id).state === "delivered");
  assert.equal(s.builder.cells.length, 2);
  assert.match(s.builder.cells[1].prompt, /^A message from "Riya" \(the person you work for\)[\s\S]*Also add a test\.$/);
  await until("the second turn to end", () => s.status === "done");
});

test("an agent the person must drive gets their message, and never another agent's", async () => {
  const policy = (id) => ({ use: id === "claude" ? INTERACTIVE : "any", why: "Its terms allow only interactive use.", billing: "plan", passEnv: [] });
  const { fleet, inbox } = await setup({ policy });
  const driven = fleet.launch({ agent: "claude", cwd: process.cwd(), name: "driven", verify: false, by: "person" });
  const s = fleet.get(driven.id);
  await until("it to start", () => s.status === "idle");
  const other = fleet.launch({ agent: "claude", cwd: await mkdtemp(join(tmpdir(), "sochen-other-")), name: "other", verify: false, by: "person" });
  await until("the other to start", () => fleet.get(other.id).status === "idle");
  const fromAgent = await inbox.send({ from: { kind: "agent", taskId: other.id }, to: `task:${driven.id}`, text: "Refactor it." });
  assert.equal(fromAgent.state, "refused");
  assert.match(fromAgent.reason, /runs only when the person drives it/);
  assert.equal(s.builder.cells.length, 0);
  // Even a hand-made attempt to slip an agent's message through is refused by the session itself.
  assert.throws(() => s.prompt("x", { by: "message" }), /a message from another agent cannot start or prompt it/);
  const mine = await inbox.send({ from: { kind: "person" }, to: `task:${driven.id}`, text: "Refactor it." });
  assert.equal(mine.state, "delivered");
  await until("its turn to end", () => s.status === "done");
});

/**
 * Switch agent, end to end, with the engine's stand-in agents and a real
 * git worktree: a task on Claude Code hits a usage limit, the board offers
 * to continue with Codex, the person's switch moves the task into the same
 * worktree with a handoff written from facts, Codex's turn lands in the same
 * thread, and once the limit's reset passes "Switch back" is offered.
 *
 * Set SWITCH_E2E_OUT to a folder to keep the handoff text it built.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Fleet } from "@sochen/engine/fleet.mjs";
import { Journal } from "@sochen/engine/journal.mjs";
import { openStore } from "@sochen/store";
import { permissionsFor } from "../main/agents-info.mjs";
import { createSwitcher } from "../main/switch-task.mjs";

const engineTest = (name) => fileURLToPath(new URL(`../node_modules/@sochen/engine/test/${name}`, import.meta.url));
process.env.SOCHEN_CLAUDE = `"${process.execPath}" "${engineTest("fake-claude-stream.mjs")}"`;
process.env.SOCHEN_CODEX = `"${process.execPath}" "${engineTest("fake-codex-exec.mjs")}"`;

const fleets = [];
after(async () => {
  for (const f of fleets) {
    f.limits.close();
    await f.closeAll();
  }
});

const until = async (what, check, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 25));
  }
};
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });

test("limit hit → offer → switch to Codex in the same worktree → its turn in the same thread → reset → switch back", async () => {
  // A repo with an AGENTS.md and no CLAUDE.md.
  const repo = await mkdtemp(join(tmpdir(), "sochen-switch-e2e-"));
  git(repo, "init", "-q", "-b", "main");
  await mkdir(join(repo, "src"));
  await writeFile(join(repo, "src", "queue.ts"), "export const ack = (job) => job;\n");
  await writeFile(join(repo, "AGENTS.md"), "# Rules\nRun the tests.\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "start");

  const store = openStore(":memory:");
  const journal = await new Journal(store).load();
  const fleet = new Fleet({ record: false, limitTiming: { floorMs: 0, slackMs: 100 } });
  fleets.push(fleet);
  // As the app journals fleet events (index.mjs).
  fleet.on("event", (event) => {
    if (event.type === "turn") journal.add({ ...event, reply: fleet.get(event.id)?.snapshot().lastReply ?? undefined });
    else journal.add(event);
  });
  const catalog = () => fleet.agents().map((a) => ({ ...a, permissions: permissionsFor(a.id).modes }));
  const waiting = [{ title: "Run this test command for the repo?", detail: "Tests are not run until you answer." }];
  const switcher = createSwitcher({ fleet, journal, store, catalog, needsFor: () => waiting });

  // The person starts the task on Claude Code. The stand-in writes src/queue.ts and a new file.
  const started = await fleet.launchTask({ agent: "claude", cwd: repo, name: "Fix the queue", prompt: "write:src/queue.ts Fix the ack bug in `src/queue.ts` and keep the API", worktree: true, permission: "edits", verify: false, by: "person" });
  const id = started.id;
  journal.add({ type: "started", id, name: started.name, agent: "Claude Code", prompt: "write:src/queue.ts Fix the ack bug in `src/queue.ts` and keep the API" });
  const s = fleet.get(id);
  await until("the first turn", () => s.status === "done");

  // The person's second prompt hits the usage limit, which resets in 10 seconds (room for a slow runner to reach step 5 first).
  const P2 = "limit-hit:10 Now add a test for it: use `node --test`, and don't touch the API.";
  s.prompt(P2);
  journal.add({ type: "prompted", id, prompt: P2 });
  await until("the limit", () => s.status === "done" && fleet.limits.view().claude?.hit);

  // 1. The offer appears, on the task, to continue with the other agent.
  const offer = switcher.offerOf(s.snapshot());
  assert.equal(offer.kind, "out");
  assert.equal(offer.to, "codex");
  assert.match(offer.text, /^Claude Code is out until \d\d:\d\d · Continue with Codex$/);
  assert.equal(s.snapshot().switchOffer, undefined, "the offer rides on the app's session list, not on the engine's snapshot");
  assert.equal(switcher.withOffers([s.snapshot()])[0].switchOffer.kind, "out");

  // 2. The preview: the handoff, from facts.
  const preview = await switcher.preview(id, { to: "codex", note: "Mind the flaky test." });
  const text = preview.handoff.text;
  assert.ok(text.includes("Fix the ack bug in `src/queue.ts` and keep the API"), "the first prompt, verbatim");
  assert.ok(text.includes(P2), "the second prompt, verbatim");
  assert.ok(text.indexOf("Fix the ack bug") < text.indexOf("Now add a test"));
  assert.match(text, /- src\/queue\.ts {2}\+1 −1/);
  assert.match(text, /notes\.txt \(new, untracked\)|src\/queue\.ts/);
  assert.match(text, /Claude Code reached its 5-hour limit and resets at \d\d:\d\d/);
  assert.match(text, /Run this test command for the repo\?/);
  assert.match(text, /has not run this task's tests yet/);
  assert.match(text, /`AGENTS\.md` in its root/);
  assert.match(text, /A note from the person\nMind the flaky test\./);
  assert.match(text, /last reply from Claude Code, for context/);
  assert.equal(preview.mustStop, false);
  assert.equal(preview.permission, "edits");
  assert.equal(preview.steering.action, "create");
  assert.ok(text.length <= preview.handoff.cap);
  if (process.env.SWITCH_E2E_OUT) await writeFile(join(process.env.SWITCH_E2E_OUT, "handoff-e2e.txt"), text);

  // 3. The switch. A looser mode is refused; Codex's missing ask mode would need the person's say-so (covered in the engine's tests).
  await assert.rejects(switcher.switchTo(id, { to: "codex", permission: "edits", text: "" }), /handoff is empty/);
  const before = { cwd: s.cwd, branch: s.worktree.branch, status: git(s.cwd, "status", "--porcelain") };
  await switcher.switchTo(id, { to: "codex", permission: "edits", text });
  assert.equal(s.cwd, before.cwd);
  assert.equal(s.worktree.branch, before.branch);
  assert.equal(git(s.cwd, "status", "--porcelain"), before.status, "nothing was copied, reset or stashed");
  assert.equal(fleet.list().length, 1, "one task, not two");

  // 4. Codex received the handoff (the stand-in echoes its prompt) and its turn is in the same thread.
  await until("Codex's turn", () => s.status === "done" && s.builder.cells.length === 3);
  const reply = s.builder.cells[2].parts.filter((p) => p.kind === "text").map((p) => p.text).join("\n");
  assert.ok(reply.includes("Fix the ack bug in `src/queue.ts` and keep the API"), "Codex got the person's first prompt verbatim");
  assert.ok(reply.includes(P2));
  assert.match(reply, /src\/queue\.ts {2}\+1 −1/);
  assert.deepEqual(s.builder.cells.map((c) => c.agent), ["Claude Code", "Claude Code", "Codex"]);
  assert.equal(s.snapshot().agent, "codex");
  assert.equal(s.snapshot().switchedFrom.agent, "claude");
  // The store keeps the story under one task id, and the handoff is not counted as the person's words.
  const events = store.events({ taskId: id });
  assert.ok(events.some((e) => e.kind === "switched" && e.payload.to === "codex"));
  const prompted = events.filter((e) => e.kind === "prompted");
  assert.equal(prompted.at(-1).payload.from, "switch");

  // 5. Before the reset there is nothing to switch back to; after it, the quiet offer.
  assert.equal(switcher.offerOf(s.snapshot()), null);
  s.prompt("Also rename `ack` to `acknowledge`.");
  journal.add({ type: "prompted", id, prompt: "Also rename `ack` to `acknowledge`." });
  await until("the reset", () => switcher.offerOf(s.snapshot())?.kind === "back", 20_000);
  assert.equal(switcher.offerOf(s.snapshot()).text, "Claude Code is back · Switch back");
  await until("Codex done", () => s.status === "done");

  // 6. The handoff back includes what the person said to Codex, and says Codex worked in between.
  const back = await switcher.preview(id, { to: "claude" });
  assert.ok(back.handoff.text.includes("Also rename `ack` to `acknowledge`."));
  assert.ok(!back.handoff.text.includes("You are taking over a task called \"Fix the queue\" from Codex" + "\n"));
  assert.match(back.handoff.text, /took the task over while Claude Code was at its usage limit\. Claude Code is back/);
  assert.match(back.handoff.text, /Codex worked on it for 2 turns while Claude Code was out/);
  assert.match(back.handoff.text, /Codex's last reply/);
  if (process.env.SWITCH_E2E_OUT) await writeFile(join(process.env.SWITCH_E2E_OUT, "handoff-back-e2e.txt"), back.handoff.text);
  // The stand-in Claude Code reacts to its scenario words anywhere in a prompt, so the quoted one is edited out, as a person may.
  await switcher.switchTo(id, { to: "claude", permission: "edits", text: back.handoff.text.replaceAll("limit-hit:10", "[the limit scenario]") });
  await until("Claude Code's turn", () => s.status === "done" && s.builder.cells.length === 5);
  assert.deepEqual(s.builder.cells.map((c) => c.agent), ["Claude Code", "Claude Code", "Codex", "Codex", "Claude Code"]);
  assert.equal(switcher.offerOf(s.snapshot()), null, "the switch back is done; no further offer");

  // 7. The one-line instructions fix: written in the worktree only when asked, never committed.
  const head = git(s.cwd, "rev-parse", "HEAD");
  await switcher.applySteering(id);
  assert.equal(await readFile(join(s.cwd, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
  assert.equal(git(s.cwd, "rev-parse", "HEAD"), head);
  assert.match(git(s.cwd, "status", "--porcelain"), /\?\? CLAUDE\.md/);
  await assert.rejects(switcher.applySteering(id), /already reads AGENTS\.md/);
  assert.equal((await switcher.preview(id, { to: "codex" })).steering, null);
});

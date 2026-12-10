/**
 * The next-prompt queue: a queued prompt goes out on its own only after
 * a green turn, and is held, with the reason, otherwise.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentSession } from "../src/fleet.mjs";
import { attention } from "../src/attention.mjs";
import { digest } from "../src/journal.mjs";

/** A session whose driver records prompts and ends each turn at once. */
function sessionWith({ verified = null, stopReason = "end_turn", assistant = false } = {}) {
  const s = new AgentSession({ id: "q1", name: "q", agent: assistant ? "hermes" : "opencode", cwd: ".", record: false, verify: false });
  const sent = [];
  s.driver = {
    sessionId: null,
    start: async () => {},
    prompt: async (text) => {
      sent.push(text);
      return { stopReason };
    },
    cancel: () => {},
    close: () => {},
  };
  s.status = "idle";
  // Stand in for verifyRepo: the verdict this turn would get.
  s.verifyEnabled = verified !== null;
  s.afterTurnVerdict = verified;
  const original = s.afterTurn.bind(s);
  s.afterTurn = async () => {
    if (s.verifyEnabled) {
      s.verifyEnabled = false;
      s.verified = s.afterTurnVerdict;
    }
    await original();
    s.verifyEnabled = verified !== null;
  };
  return { s, sent };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

test("on green, the next queued prompt goes out by itself", async () => {
  const { s, sent } = sessionWith({ verified: { verdict: "green", reason: "3/3 passed", counts: { total: 3, passed: 3, failed: 0 } } });
  s.queue.push("then add a test");
  s.prompt("fix the bug");
  await settle();
  await settle();
  assert.deepEqual(sent, ["fix the bug", "then add a test"]);
  assert.equal(s.queue.length, 0);
  assert.equal(s.held, null);
});

test("on red, the queue holds and says why", async () => {
  const { s, sent } = sessionWith({ verified: { verdict: "red", reason: "1 of 3 failed", counts: { total: 3, passed: 2, failed: 1 } } });
  s.queue.push("then add a test");
  s.prompt("fix the bug");
  await settle();
  assert.deepEqual(sent, ["fix the bug"]);
  assert.match(s.held.reason, /tests red/);
  assert.equal(attention(s.snapshot()).tier, 0);
});

test("an assistant's queue always waits for the person", async () => {
  const { s, sent } = sessionWith({ assistant: true });
  s.queue.push("and book it");
  s.prompt("find a table for four");
  await settle();
  assert.deepEqual(sent, ["find a table for four"]);
  assert.match(s.held.reason, /read the reply/);
});

test("the person can override a hold", async () => {
  const { s, sent } = sessionWith({ verified: { verdict: "unknown", reason: "no tests ran", counts: null } });
  s.queue.push("ship it anyway");
  s.prompt("try the fix");
  await settle();
  assert.ok(s.held);
  s.sendNext();
  await settle();
  assert.deepEqual(sent, ["try the fix", "ship it anyway"]);
});

test("a queued prompt can be rewritten and moved, and an empty one is refused", () => {
  const { s } = sessionWith();
  s.status = "working";
  s.enqueue("one");
  s.enqueue("two");
  s.enqueue("three");
  s.editQueued(1, "  second  ");
  assert.deepEqual(s.queue, ["one", "second", "three"]);
  s.moveQueued(2, 0);
  assert.deepEqual(s.queue, ["three", "one", "second"]);
  assert.throws(() => s.editQueued(0, "  "), /a prompt is required/);
  assert.throws(() => s.editQueued(5, "x"), /no such queued prompt/);
  assert.throws(() => s.moveQueued(0, 3), /no such queued prompt/);
});

test("tests not run for want of the person's OK never count as green: the queue holds and says so", async () => {
  const unapproved = { verdict: "unapproved", reason: "tests not run: the test command needs your OK", counts: null };
  const { s, sent } = sessionWith({ verified: unapproved });
  s.queue.push("then add a test");
  s.prompt("fix the bug");
  await settle();
  assert.deepEqual(sent, ["fix the bug"]);
  assert.equal(s.queue.length, 1);
  assert.equal(s.held.reason, "tests not run: the test command needs your OK");
  assert.equal(attention(s.snapshot()).tier, 0);
});

test("without a queue, a turn whose tests were not run reads as 'not run', not as ready", async () => {
  const { s } = sessionWith({ verified: { verdict: "unapproved", reason: "tests not run: the test command needs your OK", counts: null } });
  s.prompt("fix the bug");
  await settle();
  const a = attention(s.snapshot());
  assert.equal(a.reason, "tests not run: the test command needs your OK");
  assert.doesNotMatch(a.reason, /ready|green/);
});

test("once the person approves the command, the held turn is checked again and the queue goes on if green", async () => {
  const { s, sent } = sessionWith({ verified: { verdict: "unapproved", reason: "tests not run: the test command needs your OK", counts: null } });
  s.queue.push("then add a test");
  s.prompt("fix the bug");
  await settle();
  assert.equal(sent.length, 1);
  s.runVerify = async () => ({ verdict: "green", reason: "1/1 passed", counts: { total: 1, passed: 1, failed: 0 } });
  assert.equal(await s.recheckTests(), true);
  await settle();
  assert.deepEqual(sent, ["fix the bug", "then add a test"]);
  assert.equal(s.held, null);
  // Nothing waits for an OK once the turn has a verdict of its own.
  s.status = "done";
  s.verified = { verdict: "green", reason: "1/1 passed", counts: { total: 1, passed: 1, failed: 0 } };
  assert.equal(await s.recheckTests(), false);
});

test("a turn that turns green on recheck is journaled once as green, and is not a second turn", async () => {
  const { s } = sessionWith({ verified: { verdict: "unapproved", reason: "tests not run: the test command needs your OK", counts: null } });
  const events = [];
  s.on("event", (e) => events.push(e));
  s.prompt("fix the bug");
  await settle();
  s.runVerify = async () => ({ verdict: "green", reason: "1/1 passed", counts: { total: 1, passed: 1, failed: 0 } });
  await s.recheckTests();
  await s.recheckTests(); // nothing waits any more: no second event
  const log = events.filter((e) => e.type === "turn" || e.type === "recheck");
  assert.deepEqual(log.map((e) => `${e.type}:${e.verdict}`), ["turn:unapproved", "recheck:green"]);
  const d = digest(log.map((e) => ({ at: "2026-01-01", ...e })));
  assert.equal(d.green, 1);
  assert.equal(log.filter((e) => e.type === "turn").length, 1);
});

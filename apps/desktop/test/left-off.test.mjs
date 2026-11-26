/**
 * The switcher's "Where you left off" card, from synthetic events only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore } from "@sochen/store";
import { describe, leftOff, nowLine } from "../main/left-off.mjs";

function storeWith(rows) {
  let t = Date.parse("2026-11-26T09:00:00Z");
  const store = openStore(":memory:", { now: () => (t += 60_000) });
  for (const [kind, payload] of rows) store.appendEvent({ kind, taskId: "t1", payload });
  return store;
}

test("you said, since then and now come from the events around your last visit", () => {
  const store = storeWith([
    ["started", { name: "Export button", prompt: "Add an export button to the invoices page", project: "/work/web" }],
    ["turn", { verdict: "green", counts: { passed: 17, total: 17 }, ms: 1000 }],
    ["prompted", { prompt: "Use the paged endpoint and keep the person's filters" }],
    ["seen", {}],
  ]);
  const visitedAt = store.events().at(-1).ts;
  store.appendEvent({ kind: "turn", taskId: "t1", payload: { verdict: "green", counts: { passed: 18, total: 18 } } });
  store.appendEvent({ kind: "queue-sent", taskId: "t1", payload: { reason: "tests green" } });
  store.appendEvent({ kind: "turn", taskId: "t1", payload: { verdict: "red", counts: { passed: 16, total: 18 } } });
  store.appendEvent({ kind: "held", taskId: "t1", payload: { reason: "tests red: 2 failed" } });
  const live = { attention: { tier: 0, reason: "next prompt held: tests red: 2 failed" } };
  const card = leftOff({ events: store.events({ taskId: "t1" }), visitedAt, live });
  assert.equal(card.youSaid.text, "Use the paged endpoint and keep the person's filters");
  assert.deepEqual(card.since.map((l) => l.text), [
    "A turn finished: tests green 18/18 · checked by Sochen Board",
    "Your next step went out after green tests",
    "A turn finished: tests red 16/18 · checked by Sochen Board",
    "Next step held: tests red: 2 failed",
  ]);
  assert.equal(card.more, 0);
  assert.deepEqual(card.now, { text: "Next prompt held: tests red: 2 failed", tone: "needs" });
});

test("never visited: everything after the last thing you said, at most four lines", () => {
  const store = storeWith([
    ["started", { name: "Docs", prompt: "Write the docs" }],
    ["permission", { title: "npm ci" }],
    ["answered", { from: "notification" }],
    ["turn", { stopReason: "error" }],
    ["prompted", { prompt: "Try again", comment: { path: "src/a.ts", line: 12, text: "use the helper" } }],
    ["turn", {}],
    ["turn", { stopReason: "cancelled" }],
    ["merged", { sha: "abc1234" }],
    ["notified", { key: "x" }],
  ]);
  const card = leftOff({ events: store.events({ taskId: "t1" }), task: { status: "merged" } });
  assert.equal(card.youSaid.text, "use the helper", "a diff comment is what you said");
  assert.deepEqual(card.since.map((l) => l.text), ["A turn finished, with no test run to check it", "A turn was stopped", "Merged as one commit, abc1234"]);
  assert.deepEqual(card.now, { text: "Merged", tone: "pass" });

  const first = leftOff({ events: store.events({ taskId: "t1" }).slice(0, 4) });
  assert.equal(first.youSaid.text, "Write the docs");
  assert.deepEqual(first.since.map((l) => l.text), ["Asked to: npm ci", "You answered from a notification", "A turn ended with an error"]);
  // Visited after the comment went out: the comment is what you said, nothing since.
  const events = store.events({ taskId: "t1" });
  const later = leftOff({ events: events.slice(0, 5), visitedAt: events[4].ts });
  assert.equal(later.youSaid.text, "use the helper");
  assert.deepEqual(later.since, []);
});

test("more than four lines keeps the latest four and says how many more", () => {
  const events = [{ ts: "2026-11-26T09:00:00Z", kind: "started", payload: { prompt: "go" } }];
  for (let i = 1; i <= 6; i++) events.push({ ts: `2026-11-26T09:0${i}:00Z`, kind: "turn", payload: { verdict: "green" } });
  const card = leftOff({ events });
  assert.equal(card.since.length, 4);
  assert.equal(card.more, 2);
  assert.equal(leftOff({ events: [] }).youSaid, null);
});

test("now reads the live attention tier, or the stored status", () => {
  assert.deepEqual(nowLine({ attention: { tier: 1, reason: "ready · 18/18 tests" } }), { text: "Ready for you: ready · 18/18 tests", tone: "needs" });
  assert.deepEqual(nowLine({ attention: { tier: 2, reason: "Edit src/a.ts" } }), { text: "Working: Edit src/a.ts", tone: "working" });
  assert.deepEqual(nowLine(null, { status: "open" }), { text: "Not running now", tone: "plain" });
  assert.equal(describe({ kind: "seen", payload: {} }), null);
});

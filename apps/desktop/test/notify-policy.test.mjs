/**
 * Notifications: only "your move" interrupts, the rest waits in the
 * digest, quiet hours and muted projects hold even that, and nothing is
 * ever told twice.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore } from "@sochen/store";
import { NotificationGate, failureLog, inQuietHours, isMuted, itemOf, notifyFailure, notifySendArgs, runItemOf } from "../main/notify-policy.mjs";

const session = (over = {}) => ({
  id: "t1",
  name: "Fix add",
  agentLabel: "Claude Code",
  cwd: "/work/web",
  status: "done",
  turns: 2,
  held: null,
  verified: null,
  evidence: { testsFailed: 0 },
  worktree: null,
  pendingPermission: null,
  ...over,
});

function gate(settings = {}, at = "2026-11-26T14:00:00") {
  const store = openStore(":memory:");
  const g = new NotificationGate({
    wasNotified: (key) => store.wasNotified(key),
    record: (key) => store.appendEvent({ kind: "notified", payload: { key } }),
    getSettings: () => ({ notify: true, quietHours: { on: false }, mutedProjects: [], ...settings }),
    now: () => new Date(at),
  });
  return { g, store };
}

test("each kind of change becomes the right item, and only your move interrupts", () => {
  const ask = itemOf(session({ status: "blocked", pendingPermission: { requestId: "r1", toolCall: { title: "npm ci" }, options: [] } }));
  assert.equal(ask.key, "ask:t1:r1");
  assert.equal(ask.yourMove, true);
  assert.equal(ask.body, "npm ci");
  assert.equal(itemOf(session({ status: "blocked", pendingPermission: { requestId: "r2", answer: "text", options: [] } })).kind, "question");
  assert.equal(itemOf(session({ held: { reason: "tests red: 2 failed" } })).kind, "held");
  assert.equal(itemOf(session({ verified: { verdict: "red", counts: { passed: 31, total: 33 } } })).body, "Tests red 31/33, checked by Sochen Board.");
  assert.equal(itemOf(session({ status: "error", error: "boom" })).kind, "stopped");
  const ready = itemOf(session({ worktree: { repo: "/work/web" }, verified: { verdict: "green", counts: { passed: 18, total: 18 } } }));
  assert.equal(ready.kind, "ready");
  assert.equal(ready.yourMove, false, "a green turn waits in the digest");
  assert.equal(itemOf(session()).kind, "finished");
  assert.equal(itemOf(session({ status: "working" })), null);
  const person = runItemOf({ id: "run1", title: "Cart total ignores quantity", workflow: "ship", repo: "/work/web" }, { step: "approve", ask: "Merge it?", attempt: 4 });
  assert.equal(person.key, "person:run1:approve:4");
  assert.equal(person.title, "Workflow · Cart total ignores quantity asks you", "named for the work, not the workflow or its id");
  assert.equal(person.yourMove, true);
});

test("the same item is never told twice, even after a restart", () => {
  const { g, store } = gate();
  const item = itemOf(session({ held: { reason: "tests red" } }));
  assert.equal(g.decide(item), "toast");
  assert.equal(g.decide(item), "skip");
  // A new gate on the same store: the app started again.
  const again = new NotificationGate({ wasNotified: (k) => store.wasNotified(k), record: () => {}, getSettings: () => ({ notify: true }) });
  assert.equal(again.decide(item), "skip");
  // The next turn is a new item.
  assert.equal(g.decide(itemOf(session({ turns: 3, held: { reason: "tests red" } }))), "toast");
});

test("finished work goes to the digest, newest first", () => {
  const { g } = gate();
  assert.equal(g.decide(itemOf(session())), "digest");
  assert.equal(g.decide(itemOf(session({ id: "t2", name: "Docs" }))), "digest");
  assert.deepEqual(g.digest.map((d) => d.taskId), ["t2", "t1"]);
  g.forget((d) => d.taskId === "t2");
  assert.deepEqual(g.digest.map((d) => d.taskId), ["t1"]);
});

test("quiet hours and muted projects hold even your move for the digest", () => {
  const night = gate({ quietHours: { on: true, from: "22:00", to: "07:30" } }, "2026-11-26T23:15:00");
  assert.equal(night.g.decide(itemOf(session({ held: { reason: "x" } }))), "digest");
  const muted = gate({ mutedProjects: ["/work/web/"] });
  assert.equal(muted.g.decide(itemOf(session({ cwd: "/work/web", held: { reason: "x" } }))), "digest");
  assert.equal(muted.g.decide(itemOf(session({ id: "t9", cwd: "/work/api", held: { reason: "x" } }))), "toast");
  const off = gate({ notify: false });
  assert.equal(off.g.decide(itemOf(session({ held: { reason: "x" } }))), "digest");
});

test("quiet hours cross midnight; a muted project covers folders inside it only", () => {
  const q = { on: true, from: "22:00", to: "07:30" };
  assert.equal(inQuietHours(q, new Date("2026-11-26T06:59:00")), true);
  assert.equal(inQuietHours(q, new Date("2026-11-26T07:30:00")), false);
  assert.equal(inQuietHours(q, new Date("2026-11-26T21:59:00")), false);
  assert.equal(inQuietHours({ on: true, from: "12:00", to: "13:00" }, new Date("2026-11-26T12:30:00")), true);
  assert.equal(inQuietHours({ on: false, from: "00:00", to: "23:59" }), false);
  assert.equal(inQuietHours({ on: true, from: "bad", to: "07:00" }), false);
  assert.equal(isMuted(["C:\\Work\\Web"], "c:\\work\\web\\packages\\a"), true);
  assert.equal(isMuted(["/work/web"], "/work/webhooks"), false);
  assert.equal(isMuted([], "/work/web"), false);
});

test("notify-send gets libnotify actions as an argument array", () => {
  assert.deepEqual(notifySendArgs({ title: "Claude Code · Fix add needs you", body: "npm test", actions: [{ key: "approve", label: "Approve" }, { key: "deny", label: "Deny" }], icon: "/opt/icon.png" }), [
    "--app-name=Sochen Board",
    "--icon=/opt/icon.png",
    "--urgency=normal",
    "--action=approve=Approve",
    "--action=deny=Deny",
    "--action=default=Open",
    "--wait",
    "--",
    "Claude Code · Fix add needs you",
    "npm test",
  ]);
});

test("a notification that cannot be shown logs why, once per reason, never an empty message", () => {
  assert.equal(notifyFailure(""), "no notification service is running");
  assert.equal(notifyFailure(undefined), "no notification service is running");
  assert.equal(notifyFailure("  org.freedesktop.Notifications was not provided\n by any .service files "), "org.freedesktop.Notifications was not provided by any .service files");
  assert.equal(notifyFailure(new Error("spawn notify-send ENOENT")), "spawn notify-send ENOENT");
  const lines = [];
  const failed = failureLog((l) => lines.push(l));
  failed("");
  failed("");
  failed(undefined);
  failed("Permission denied");
  assert.deepEqual(lines, [
    "notification not shown: no notification service is running; your move still waits in the tray and Needs you",
    "notification not shown: Permission denied; your move still waits in the tray and Needs you",
  ]);
  for (const line of lines) assert.doesNotMatch(line, /: ;|: $/);
});

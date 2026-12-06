/**
 * Slack threads in tasks, in the main process: only the ticked messages
 * reach the text an attach carries, the text belongs to one confirm and is
 * used once, the post back is the fixed line and goes to the attached
 * thread only, and posting on its own is refused for a channel another
 * organisation shares. A fake Slack reader and poster; never the real one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSlackThreads, statusOf, workUrl } from "../main/slack-threads.mjs";

const READ = {
  workspace: "Acme",
  teamId: "T1",
  channel: { id: "C0123ABCD", name: "support", shared: false },
  threadTs: "1700000100.000200",
  linkedTs: "1700000100.000200",
  permalink: "https://acme.slack.com/archives/C0123ABCD/p1700000100000200",
  truncated: false,
  messages: [
    { ts: "1700000100.000200", name: "ada", kind: "member", text: "login loops", files: [], tick: true },
    { ts: "1700000110.000100", name: "Sentry", kind: "bot", text: "quoted from a stranger", files: [], tick: false },
  ],
};

function setup({ read = READ } = {}) {
  const events = [];
  const posts = [];
  const journal = { add: (e) => events.push({ kind: e.type, taskId: e.id ?? null, payload: Object.fromEntries(Object.entries(e).filter(([k]) => k !== "type" && k !== "id")) }) };
  const store = { events: ({ taskId }) => events.filter((e) => e.taskId === taskId) };
  const threads = createSlackThreads({
    integrations: () => ({ read: async () => read, post: async (p) => (posts.push(p), { id: "1" }) }),
    journal,
    store,
  });
  return { threads, events, posts };
}
const DONE = { id: "t1", status: "done", stopReason: "end_turn", doneAt: "2026-01-01T00:00:00Z", verified: { verdict: "green", counts: { passed: 41, failed: 0, total: 41 } }, lastReply: "Fixed <the> loop & more" };

test("only the ticked messages are in the attached text, and it is used once, by one task", async () => {
  const { threads, events } = setup();
  const preview = await threads.preview("https://acme.slack.com/archives/C0123ABCD/p1700000100000200");
  assert.deepEqual(preview.messages.map((m) => [m.name, m.tick]), [["ada", true], ["Sentry", false]]);
  assert.throws(() => threads.confirm(preview.id, []), /tick at least one/);
  const { attachId, count } = threads.confirm(preview.id, ["1700000100.000200"]);
  assert.equal(count, 1);
  const text = threads.textFor(attachId);
  assert.match(text, /login loops/);
  assert.doesNotMatch(text, /quoted from a stranger/);
  assert.equal(threads.textFor("nope"), null);
  threads.bind("t1", attachId);
  assert.equal(threads.textFor(attachId), null);
  // What is kept about the task: where the thread is, never its words.
  assert.deepEqual(events.map((e) => e.kind), ["slack-attached"]);
  assert.doesNotMatch(JSON.stringify(events), /login loops/);
  assert.equal(threads.taskView("t1", null).attached, true);
  assert.equal(threads.taskView("t2", null).attached, false);
});

test("the post back is the fixed line, to the attached thread, on a click; the agent's words only from a previewed click", async () => {
  const { threads, posts } = setup();
  const { id } = await threads.preview("https://acme.slack.com/archives/C0123ABCD/p1700000100000200");
  threads.bind("t1", threads.confirm(id, ["1700000100.000200"]).attachId);
  const view = threads.taskView("t1", DONE);
  assert.equal(view.result.text, "Sochen Board: the task passed. Tests: 41 passed, 0 failed.");
  await assert.rejects(threads.postResult("t1", { ...DONE, status: "working" }), /wait for the task to finish/);
  await threads.postResult("t1", DONE);
  assert.deepEqual([posts[0].channel, posts[0].thread, posts[0].teamId, posts[0].text], ["C0123ABCD", "1700000100.000200", "T1", "Sochen Board: the task passed. Tests: 41 passed, 0 failed."]);
  await threads.postSummary("t1", "Fixed <the> loop & more");
  assert.match(posts[1].text, /^Sochen Board, the agent's summary:\nFixed &lt;the&gt; loop &amp; more$/);
  assert.equal(posts[1].thread, "1700000100.000200");
});

test("posting on its own needs a channel that was checked and is not shared; only a turn that ended in front of the app posts", async () => {
  const shared = setup({ read: { ...READ, channel: { ...READ.channel, shared: true } } });
  const a = await shared.threads.preview("https://acme.slack.com/archives/C0123ABCD/p1700000100000200");
  shared.threads.bind("t1", shared.threads.confirm(a.id, ["1700000100.000200"]).attachId);
  assert.throws(() => shared.threads.setAuto("t1", true), /shared with another organisation/);
  assert.equal(shared.threads.taskView("t1", DONE).autoAllowed, false);

  const own = setup();
  const b = await own.threads.preview("https://acme.slack.com/archives/C0123ABCD/p1700000100000200");
  own.threads.bind("t1", own.threads.confirm(b.id, ["1700000100.000200"]).attachId);
  own.threads.setAuto("t1", true);
  // A task already over when the app started (never seen at work) posts nothing.
  await own.threads.watch([DONE]);
  assert.equal(own.posts.length, 0);
  await own.threads.watch([{ ...DONE, status: "working" }]);
  await own.threads.watch([DONE]);
  await own.threads.watch([DONE]);
  assert.equal(own.posts.length, 1);
});

test("a task's status and address come from the board's own record: red is failed, a stop is stopped, only a real pull request or branch link is used", () => {
  assert.equal(statusOf({ status: "done", verified: { verdict: "red" } }), "failed");
  assert.equal(statusOf({ status: "done", stopReason: "cancelled", verified: { verdict: "green" } }), "stopped");
  assert.equal(statusOf({ status: "done", verified: null }), "finished");
  assert.equal(workUrl([{ kind: "pushed", payload: { provider: "github", slug: "acme/app", branch: "sochen/abc" } }]), "https://github.com/acme/app/tree/sochen/abc");
  assert.equal(workUrl([{ kind: "pushed", payload: { provider: "github", slug: "acme/app", branch: "x" } }, { kind: "pushed-pr", payload: { pr: { url: "https://github.com/acme/app/pull/7" } } }]), "https://github.com/acme/app/pull/7");
  assert.equal(workUrl([{ kind: "pushed-pr", payload: { pr: { url: "https://evil.example/pull/7" } } }]), null);
  assert.equal(workUrl([{ kind: "pushed", payload: { provider: "github", slug: "acme/app", branch: "a b<c>" } }]), null);
});

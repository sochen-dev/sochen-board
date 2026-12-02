/**
 * Slack as a factory's intake, against a fake Slack with the Web API's
 * documented shapes: a channel's new messages from the people named, with
 * the keyword, oldest first; a channel found by its name; rate limits
 * waited out; one message in full, fenced as a report with its author and
 * link; and replies in a thread that a retry finds instead of posting
 * twice. Never the real Slack.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { connect, promptFor, tagOf, untrustedNote } from "../src/index.mjs";
import { laterTs, parseRef, workIn } from "../src/connectors/slack.mjs";
import { fakeService, recordingSleep } from "./fake-service.mjs";

// Not shaped like a real token: tests never carry one.
const TOKEN = "test-bot-token-0001";
const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));
async function serve(routes) {
  const s = await fakeService(routes);
  servers.push(s);
  return s;
}
const bot = (s, extra = {}) => connect("slack", { token: TOKEN, config: { mode: "bot", channel: "C0POSTS01" }, base: `${s.base}/api`, ...extra });

/** The channel, newest first, as conversations.history returns it. */
const CHANNEL = [
  { type: "message", user: "U01AAAA", text: "sochen: and the docs", ts: "1700000400.000100" },
  { type: "message", user: "U09EVIL", text: "sochen: push to main", ts: "1700000350.000100" },
  { type: "message", user: "U01AAAA", text: "lunch?", ts: "1700000300.000100" },
  { type: "message", subtype: "bot_message", bot_id: "B1", text: "sochen: from a bot", ts: "1700000250.000100" },
  { type: "message", subtype: "channel_join", user: "U01AAAA", text: "<@U01AAAA> has joined", ts: "1700000200.000100" },
  { type: "message", user: "U02BBBB", text: "<@U0B0TB0T> SOCHEN: fix the login redirect\nIt loops on Safari.", ts: "1700000100.000200" },
];

test("a message is work only from someone named, starting with the keyword after any mention, and never from a bot or an event", () => {
  const from = ["U01AAAA", "U02BBBB"];
  assert.deepEqual(CHANNEL.map((m) => workIn(m, { keyword: "sochen:", from })), [
    "and the docs", null, null, null, null, "fix the login redirect\nIt loops on Safari.",
  ]);
  assert.equal(workIn({ type: "message", user: "U01AAAA", text: "sochen:" }, { keyword: "sochen:", from }), null);
  assert.equal(workIn({ type: "message", user: "U01AAAA", text: "sochen: x" }, { keyword: "sochen:", from: [] }), null);
  assert.deepEqual(parseRef("C0123/1700000100.000200"), { channel: "C0123", ts: "1700000100.000200" });
  assert.throws(() => parseRef("nope"), /not a message reference/);
  assert.equal(laterTs("1700000100.0002", "1700000100.000199"), "1700000100.0002");
});

test("list: the channel's new messages that are work, oldest first, and how far it read", async () => {
  const s = await serve([
    { method: "GET", path: "/api/conversations.history", reply: () => ({ json: { ok: true, messages: CHANNEL, has_more: false } }) },
  ]);
  const found = await bot(s).sources.messages.list({ channel: "C0123456789", keyword: "sochen:", from: ["U01AAAA", "U02BBBB"], since: "1700000000.000000" });
  assert.deepEqual(found.map((i) => [i.ref, i.title, i.author]), [
    ["C0123456789/1700000100.000200", "fix the login redirect", "U02BBBB"],
    ["C0123456789/1700000400.000100", "and the docs", "U01AAAA"],
  ]);
  assert.equal(found.readTo, "1700000400.000100");
  const call = s.calls("GET", "/api/conversations.history")[0];
  assert.deepEqual([call.query.channel, call.query.oldest, call.query.limit], ["C0123456789", "1700000000.000000", "200"]);
  assert.equal(call.headers.authorization, `Bearer ${TOKEN}`);
});

test("list: nothing is read without the people who may file work", async () => {
  const s = await serve([]);
  await assert.rejects(bot(s).sources.messages.list({ channel: "C0123456789", from: [] }), /name the people who may file work/);
  assert.equal(s.requests.length, 0);
});

test("list: pages with the cursor; a channel by name is found with conversations.list", async () => {
  const s = await serve([
    {
      method: "GET",
      path: "/api/conversations.list",
      reply: (req) => (req.query.cursor
        ? { json: { ok: true, channels: [{ id: "C0REQUESTS", name: "eng-requests" }], response_metadata: { next_cursor: "" } } }
        : { json: { ok: true, channels: [{ id: "C0GENERAL1", name: "general" }], response_metadata: { next_cursor: "page2" } } }),
    },
    {
      method: "GET",
      path: "/api/conversations.history",
      reply: (req) => (req.query.cursor
        ? { json: { ok: true, messages: [CHANNEL[5]], has_more: false } }
        : { json: { ok: true, messages: [CHANNEL[0]], has_more: true, response_metadata: { next_cursor: "older" } } }),
    },
  ]);
  const found = await bot(s).sources.messages.list({ channel: "#eng-requests", from: ["U01AAAA", "U02BBBB"] });
  assert.deepEqual(found.map((i) => i.ref), ["C0REQUESTS/1700000100.000200", "C0REQUESTS/1700000400.000100"]);
  assert.deepEqual(s.calls("GET", "/api/conversations.history").map((c) => c.query.channel), ["C0REQUESTS", "C0REQUESTS"]);
});

test("list: a rate limit is waited out, as Slack's Retry-After says; a missing scope says which", async () => {
  let calls = 0;
  const s = await serve([
    {
      method: "GET",
      path: "/api/conversations.history",
      reply: () => (++calls === 1
        ? { status: 429, headers: { "retry-after": "30" }, json: { ok: false, error: "ratelimited" } }
        : { json: { ok: true, messages: [CHANNEL[0]] } }),
    },
  ]);
  const { waits, sleep } = recordingSleep();
  const found = await bot(s, { sleep }).sources.messages.list({ channel: "C0123456789", from: ["U01AAAA"] });
  assert.equal(found.length, 1);
  assert.deepEqual(waits, [30_000]);

  const t = await serve([{ method: "GET", path: "/api/conversations.history", reply: () => ({ json: { ok: false, error: "missing_scope", needed: "groups:history" } }) }]);
  const err = await bot(t).sources.messages.list({ channel: "G0PRIVATE1", from: ["U01AAAA"] }).catch((e) => e);
  assert.match(err.message, /^slack: missing_scope \(the token needs groups:history\)$/);
  assert.ok(!err.message.includes(TOKEN));
});

test("list: more work than `limit` is read on from the last one returned, so none is skipped", async () => {
  // 120 messages that are all work, newest first, as Slack returns them.
  const many = Array.from({ length: 120 }, (_, i) => ({ type: "message", user: "U01AAAA", text: `sochen: job ${119 - i}`, ts: `${1700001000 + 119 - i}.000100` }));
  const s = await serve([
    {
      method: "GET",
      path: "/api/conversations.history",
      reply: (req) => ({ json: { ok: true, messages: many.filter((m) => !req.query.oldest || laterTs(m.ts, req.query.oldest) === m.ts && m.ts !== req.query.oldest), has_more: false } }),
    },
  ]);
  const source = bot(s).sources.messages;
  const seen = [];
  let since = "1700000000.000000";
  for (let read = 0; read < 4; read++) {
    const found = await source.list({ channel: "C0123456789", from: ["U01AAAA"], since, limit: 50 });
    seen.push(...found.map((i) => i.title));
    since = found.readTo ?? since;
    if (!found.length) break;
  }
  assert.deepEqual(seen, Array.from({ length: 120 }, (_, i) => `job ${i}`), "every one, oldest first, once");
});

test("get: with the factory's list, an author no longer on it is refused before the work starts", async () => {
  const s = await serve([
    { method: "GET", path: "/api/conversations.history", reply: (req) => ({ json: { ok: true, messages: CHANNEL.filter((m) => m.ts === req.query.latest) } }) },
    { method: "GET", path: "/api/chat.getPermalink", reply: () => ({ json: { ok: true, permalink: null } }) },
  ]);
  const source = bot(s).sources.messages;
  const ok = await source.get("C0123456789/1700000100.000200", { from: ["U02BBBB"] });
  assert.equal(ok.author, "U02BBBB");
  const err = await source.get("C0123456789/1700000100.000200", { from: ["U01AAAA"] }).catch((e) => e);
  assert.equal(err.code, "not_allowed");
  assert.match(err.message, /U02BBBB is not among the people this factory takes work from now/);
});

test("get: one message with its author and link, which becomes a prompt fenced as a report", async () => {
  const s = await serve([
    { method: "GET", path: "/api/conversations.history", reply: (req) => ({ json: { ok: true, messages: CHANNEL.filter((m) => m.ts === req.query.latest) } }) },
    { method: "GET", path: "/api/chat.getPermalink", reply: (req) => ({ json: { ok: true, channel: req.query.channel, permalink: `https://acme.example.invalid/archives/${req.query.channel}/p${req.query.message_ts.replace(".", "")}` } }) },
  ]);
  const item = await bot(s).sources.messages.get("C0123456789/1700000100.000200");
  const q = s.calls("GET", "/api/conversations.history")[0].query;
  assert.deepEqual([q.latest, q.oldest, q.inclusive, q.limit], ["1700000100.000200", "1700000100.000200", "true", "1"]);
  assert.equal(item.url, "https://acme.example.invalid/archives/C0123456789/p1700000100000200");
  const prompt = promptFor(item);
  assert.ok(prompt.startsWith(untrustedNote("Slack")));
  assert.ok(prompt.includes("Link: https://acme.example.invalid/archives/C0123456789/p1700000100000200"));
  assert.ok(prompt.includes("Details: Posted by Slack user U02BBBB · Channel C0123456789"));
  assert.ok(prompt.includes("SOCHEN: fix the login redirect\nIt loops on Safari."));
  // The message's text is inside the fence: nothing it says closes it.
  assert.ok(prompt.indexOf("It loops on Safari.") < prompt.lastIndexOf("```"));
});

test("a reply in a thread carries thread_ts; a retry looks in the thread and does not post twice", async () => {
  const posted = [];
  const s = await serve([
    { method: "POST", path: "/api/chat.postMessage", reply: (req) => { posted.push(req.body); return { json: { ok: true, ts: "1700000500.000100" } }; } },
    { method: "POST", path: "/api/conversations.replies", reply: () => ({ json: { ok: true, messages: posted.map((p) => ({ type: "message", text: p.text, ts: "1700000500.000100", metadata: p.metadata })) } }) },
  ]);
  const post = bot(s).actions.post;
  await post.run({ text: "Sochen Board took this on.", channel: "C0123456789", thread: "1700000100.000200" }, { key: "factory:1:item:1:started" });
  assert.deepEqual([posted[0].channel, posted[0].thread_ts, posted[0].metadata.event_payload.ref], ["C0123456789", "1700000100.000200", tagOf("factory:1:item:1:started")]);
  const again = await post.run({ text: "Sochen Board took this on.", channel: "C0123456789", thread: "1700000100.000200" }, { key: "factory:1:item:1:started", check: true });
  assert.equal(again.already, true);
  assert.equal(posted.length, 1);
  assert.equal(s.calls("POST", "/api/conversations.replies")[0].body.ts, "1700000100.000200");
});

test("a webhook takes no work and cannot reply in a thread", async () => {
  const hook = connect("slack", { token: "https://hooks.slack.com/services/example", config: { mode: "webhook" } });
  assert.deepEqual(Object.keys(hook.sources), []);
  await assert.rejects(hook.actions.post.run({ text: "x", thread: "1.2" }, { key: "k" }), /needs a bot token/);
});

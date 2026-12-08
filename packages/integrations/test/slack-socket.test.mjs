/**
 * Slack Socket Mode, as the board reads it: an envelope is acknowledged by
 * its id, `hello` with more than one connection is a refusal, only an
 * `app_mention` with well-formed ids is taken, and the status line is built
 * from enums and numbers, escaped. Never the real Slack.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ackFor, helloIn, mentionIn, parseFrame, socketUrl, statusPost, WAITING_FOR } from "../src/index.mjs";

const mention = (event = {}) => ({
  envelope_id: "env-1",
  type: "events_api",
  payload: { team_id: "T0AAA", event_id: "Ev1", event: { type: "app_mention", user: "U0BBB", channel: "C0123ABCD", ts: "1700000100.000200", thread_ts: "1700000000.000100", text: "<@U0APP> do it", ...event } },
});

test("an envelope is acknowledged by its id, and a frame that is not one is not", () => {
  const frame = parseFrame(JSON.stringify(mention()));
  assert.equal(ackFor(frame), '{"envelope_id":"env-1"}');
  assert.equal(ackFor(parseFrame('{"type":"hello"}')), null);
  assert.equal(parseFrame("not json"), null);
  assert.equal(parseFrame("[1]"), null);
  assert.equal(parseFrame("x".repeat(1_100_000)), null);
});

test("hello with more than one connection says another board is listening", () => {
  assert.deepEqual(helloIn({ type: "hello", num_connections: 1 }), { connections: 1, tooMany: false });
  assert.deepEqual(helloIn({ type: "hello", num_connections: 2 }), { connections: 2, tooMany: true });
  assert.equal(helloIn({ type: "events_api" }), null);
  assert.equal(socketUrl("wss://wss-primary.slack.com/link/?ticket=x"), "wss://wss-primary.slack.com/link/?ticket=x");
  for (const bad of ["ws://wss-primary.slack.com/x", "wss://slack.com.evil.example/x", "wss://user@a.slack.com/x", "https://a.slack.com/x"]) assert.equal(socketUrl(bad), null, bad);
});

test("only an app_mention with Slack-shaped ids is a mention; the ids are the identity", () => {
  const m = mentionIn(mention({ user_team: "T0OTHER" }));
  assert.equal(m.user, "U0BBB");
  assert.equal(m.userTeam, "T0OTHER");
  assert.equal(m.teamId, "T0AAA");
  assert.equal(m.threadTs, "1700000000.000100");
  assert.equal(mentionIn(mention({ channel: "../x" })), null);
  assert.equal(mentionIn(mention({ ts: "soon" })), null);
  assert.equal(mentionIn(mention({ type: "message" })), null);
  assert.equal(mentionIn(mention({ subtype: "message_changed" })), null);
  assert.equal(mentionIn({ type: "slash_commands", payload: {} }), null);
  // A name in the text is not an id.
  assert.equal(mentionIn(mention({ user: "Priya <@U0ADMIN>" })).user, null);
});

test("the status line is fixed fields, escaped, and mentions only the linked id", () => {
  assert.equal(statusPost({ state: "working", steps: 3 }), "Sochen Board: working. Steps: 3.");
  assert.equal(
    statusPost({ state: "waiting", waitingFor: "approval", user: "U0OWNER", steps: 4, tests: { passed: 5, failed: 1 }, url: "https://github.com/acme/app/pull/7" }),
    "Sochen Board: waiting on <@U0OWNER> for an approval. Steps: 4. Tests: 5 passed, 1 failed. https://github.com/acme/app/pull/7",
  );
  // No linked id: no mention at all.
  assert.equal(statusPost({ state: "waiting", waitingFor: "merge" }), "Sochen Board: waiting on its owner for a merge.");
  // Nothing from outside the lists gets in: a made-up reason, a made-up id, a link that is not a pull request.
  const odd = statusPost({ state: "waiting", waitingFor: "<!channel> & more", user: "<!channel>", steps: 2.9, url: "https://evil.example/<@U0X>" });
  assert.equal(odd, "Sochen Board: waiting on its owner. Steps: 2.");
  assert.ok(!/<!channel>|evil/.test(odd));
  assert.throws(() => statusPost({ state: "<script>" }), /not a state/);
  assert.deepEqual(Object.keys(WAITING_FOR), ["approval", "merge", "question"]);
});

/**
 * Posts are never duplicated: across a crash between the service taking a
 * post and us writing that down, across retries, and for services that
 * cannot be asked what they already have. And nothing is sent for a field
 * the person did not tick.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "@sochen/store";
import { Deliveries, IntegrationError, NEED_FIELDS, RUN_FIELDS, connect, defaultFields, needMessage, runMessage } from "../src/index.mjs";
import { fakeService } from "./fake-service.mjs";

const cleanups = [];
after(async () => {
  for (const fn of cleanups.reverse()) await fn();
});

async function store() {
  const dir = await mkdtemp(join(tmpdir(), "sochen-int-"));
  const file = join(dir, "board.db");
  const opened = [];
  const open = () => {
    const s = openStore(file);
    opened.push(s);
    return s;
  };
  cleanups.push(async () => {
    for (const s of opened) s.close();
    await rm(dir, { recursive: true, force: true });
  });
  return open;
}

/** A crash right after the service took the post: the answer never reaches us. */
class Crash extends Error {}

const HOOK_PATH = "/services/T1/B1/SECRETSECRETSECRET";

test("GitHub: a post cut short after GitHub took it is found by its marker on the retry, not posted twice", async () => {
  const posted = [];
  const s = await fakeService([
    { method: "GET", path: "/repos/acme/web/issues/7/comments", reply: () => ({ json: posted.map((b, i) => ({ id: i + 1, body: b, html_url: `u${i + 1}` })) }) },
    { method: "POST", path: "/repos/acme/web/issues/7/comments", reply: (req) => { posted.push(req.body.body); return { status: 201, json: { id: posted.length, html_url: `u${posted.length}` } }; } },
  ]);
  cleanups.push(() => s.close());
  const open = await store();
  const gh = connect("github", { token: "gh" + "p_FAKEfakeFAKEfakeFAKEfake0123456789", base: s.base });
  const send = (crash) => (opts) => gh.actions.comment.run({ ref: "acme/web#7", body: "Merged." }, { key: "run-1/finish/0/1", ...opts }).then((r) => {
    if (crash) throw new Crash("the app went down before the receipt was written");
    return r;
  });

  // First life: the post lands, then the app dies.
  await assert.rejects(new Deliveries({ store: open() }).deliver({ key: "run-1/finish/0/1", dedupe: "marker", send: send(true) }), Crash);
  assert.equal(posted.length, 1);
  // Second life, same database: the intent is there, so GitHub is asked first.
  const deliveries = new Deliveries({ store: open() });
  assert.equal(deliveries.status("run-1/finish/0/1"), "uncertain");
  const result = await deliveries.deliver({ key: "run-1/finish/0/1", dedupe: "marker", send: send(false) });
  assert.equal(result.already, true);
  assert.equal(posted.length, 1);
  assert.equal(deliveries.status("run-1/finish/0/1"), "sent");
  // Once done, it is done: no request at all.
  const before = s.requests.length;
  assert.equal((await deliveries.deliver({ key: "run-1/finish/0/1", dedupe: "marker", send: send(false) })).already, true);
  assert.equal(s.requests.length, before);
});

test("Slack webhook: a post that may have gone out is not repeated, and says so", async () => {
  const s = await fakeService([{ method: "POST", path: HOOK_PATH, reply: () => ({ text: "ok" }) }]);
  cleanups.push(() => s.close());
  const open = await store();
  const sl = connect("slack", { token: `${s.base}${HOOK_PATH}`, config: { mode: "webhook" }, base: s.base });
  const post = (crash) => (opts) => sl.actions.post.run({ text: "Run finished." }, { key: "k", ...opts }).then((r) => {
    if (crash) throw new Crash("down");
    return r;
  });
  await assert.rejects(new Deliveries({ store: open() }).deliver({ key: "k", dedupe: "none", send: post(true) }), Crash);
  const result = await new Deliveries({ store: open() }).deliver({ key: "k", dedupe: "none", send: post(false) });
  assert.deepEqual(result, { uncertain: true });
  assert.equal(s.requests.length, 1, "one post, never two");
});

test("an error that proves nothing was sent clears the intent: the next try posts normally", async () => {
  let n = 0;
  const s = await fakeService([{ method: "POST", path: HOOK_PATH, reply: () => (++n === 1 ? { status: 429, headers: { "retry-after": "7200" }, json: {} } : { text: "ok" }) }]);
  cleanups.push(() => s.close());
  const open = await store();
  const deliveries = new Deliveries({ store: open() });
  const sl = connect("slack", { token: `${s.base}${HOOK_PATH}`, config: { mode: "webhook" }, base: s.base });
  const send = (opts) => sl.actions.post.run({ text: "x" }, { key: "k2", ...opts });
  const err = await deliveries.deliver({ key: "k2", dedupe: "none", send }).catch((e) => e);
  assert.ok(err instanceof IntegrationError && err.notSent);
  assert.equal(deliveries.status("k2"), null);
  assert.deepEqual(await deliveries.deliver({ key: "k2", dedupe: "none", send }), {});
  assert.equal(s.requests.length, 2);
});

test("a write that timed out may have happened: the intent stays and the retry checks first", async () => {
  const posted = [];
  let hang = true;
  const s = await fakeService([
    { method: "POST", path: "/api/chat.postMessage", reply: (req) => { posted.push(req.body); if (hang) return { hang: true }; return { json: { ok: true, ts: "1.1" } }; } },
    { method: "POST", path: "/api/conversations.history", reply: () => ({ json: { ok: true, messages: posted.map((p, i) => ({ ts: `${i}.1`, metadata: p.metadata })) } }) },
  ]);
  cleanups.push(() => s.close());
  const open = await store();
  const deliveries = new Deliveries({ store: open() });
  const sl = connect("slack", { token: "xox" + "b-000000000000-0000000000000-FAKEfakeFAKEfakeFAKEfake", config: { mode: "bot", channel: "C1" }, base: `${s.base}/api`, timeoutMs: 150 });
  const send = (opts) => sl.actions.post.run({ text: "x" }, { key: "k3", ...opts });
  const err = await deliveries.deliver({ key: "k3", dedupe: "metadata", send }).catch((e) => e);
  assert.equal(err.notSent, false);
  assert.equal(deliveries.status("k3"), "uncertain");
  hang = false;
  assert.equal((await deliveries.deliver({ key: "k3", dedupe: "metadata", send })).already, true);
  assert.equal(posted.length, 1);
});

test("nothing is sent for a field that is not ticked; code and prompts are off by default", async () => {
  const run = {
    id: "run-1",
    workflow: "fix-issue",
    repo: "/home/ada/src/secret-project",
    status: "failed",
    reason: "test: tests red: 2 failing",
    branch: "sochen/run-1",
    startedAt: "2026-11-27T10:00:00Z",
    finishedAt: "2026-11-27T10:42:00Z",
    inputs: { task: "PROMPT-TEXT rewrite the billing module" },
    source: { ref: "acme/web#7", url: "https://github.com/acme/web/issues/7", label: "GitHub acme/web#7" },
    steps: [
      { name: "implement", kind: "agent", output: { reply: "AGENT-REPLY here is the diff" } },
      { name: "test", kind: "gate", output: { verdict: "red", command: "TEST-COMMAND pnpm test" } },
    ],
  };
  const defaults = runMessage(run, { fields: defaultFields(RUN_FIELDS) });
  assert.match(defaults, /fix-issue in secret-project stopped/);
  assert.match(defaults, /Why: test: tests red/);
  assert.match(defaults, /Took 42 min/);
  for (const secret of ["PROMPT-TEXT", "AGENT-REPLY", "TEST-COMMAND", "sochen/run-1"]) assert.ok(!defaults.includes(secret), `${secret} sent by default`);
  for (const f of RUN_FIELDS.filter((f) => f.sensitive)) assert.equal(f.default, false, `${f.key} must be off by default`);

  const bare = runMessage(run, { fields: [] });
  assert.equal(bare, "Sochen Board: A workflow ended.");
  const ticked = runMessage(run, { fields: ["workflow", "task", "reply", "tests"] });
  assert.match(ticked, /PROMPT-TEXT/);
  assert.match(ticked, /AGENT-REPLY/);
  assert.match(ticked, /TEST-COMMAND/);
  assert.ok(!ticked.includes("secret-project"), "the repo was not ticked");
  assert.ok(!runMessage(run, { fields: ["unknown-field"] }).includes("fix-issue"));

  const need = { name: "Fix cart", kind: "permission", project: "/src/web", agent: "Claude Code", command: "rm -rf CODE-HERE" };
  assert.equal(needMessage(need, { fields: defaultFields(NEED_FIELDS) }), 'Sochen Board: "Fix cart" asks to go ahead (web, Claude Code).');
  assert.match(needMessage(need, { fields: ["title", "detail"] }), /CODE-HERE/);

  // And through to the wire: what Slack receives is the message, nothing more.
  const s = await fakeService([{ method: "POST", path: HOOK_PATH, reply: () => ({ text: "ok" }) }]);
  cleanups.push(() => s.close());
  const sl = connect("slack", { token: `${s.base}${HOOK_PATH}`, config: { mode: "webhook" }, base: s.base });
  await sl.actions.post.run({ text: defaults }, { key: "wire" });
  for (const secret of ["PROMPT-TEXT", "AGENT-REPLY", "TEST-COMMAND"]) assert.ok(!s.requests[0].raw.includes(secret));
});

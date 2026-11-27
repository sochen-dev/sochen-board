/**
 * GitHub against a fake that answers with the REST API's documented shapes.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { connect, promptFor } from "../src/index.mjs";
import { fakeService, recordingSleep } from "./fake-service.mjs";

const TOKEN = "github" + "_pat_11FAKEFAKE0abcdefghijklmnop_qrstuvwxyz";
const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));

function issue(n, extra = {}) {
  return {
    id: 1000 + n,
    number: n,
    title: `Issue ${n}`,
    state: "open",
    html_url: `https://github.com/acme/web/issues/${n}`,
    user: { login: "ada" },
    labels: [{ name: "agent" }],
    body: `Body of ${n}`,
    updated_at: "2026-11-01T10:00:00Z",
    ...extra,
  };
}

async function github(routes) {
  const s = await fakeService(routes);
  servers.push(s);
  const { waits, sleep } = recordingSleep();
  return { s, waits, gh: connect("github", { token: TOKEN, base: s.base, sleep }) };
}

test("test() names the account and a classic token's scopes; every request carries the API version", async () => {
  const { s, gh } = await github([
    { method: "GET", path: "/user", reply: () => ({ json: { login: "ada" }, headers: { "x-oauth-scopes": "repo, read:user" } }) },
  ]);
  assert.deepEqual(await gh.test(), { account: "ada", scopes: ["repo", "read:user"], detail: "A classic token." });
  const req = s.requests[0];
  assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(req.headers["x-github-api-version"], "2022-11-28");
  assert.equal(req.headers.accept, "application/vnd.github+json");
});

test("issues by label follow the Link header across pages and skip pull requests", async () => {
  const { s, gh } = await github([
    {
      method: "GET",
      path: "/repos/acme/web/issues",
      reply: (req) => {
        if (req.query.page === "2") return { json: [issue(3), issue(4, { pull_request: { url: "x" } })] };
        return {
          json: [issue(1), issue(2)],
          headers: { link: `<${s.base}/repos/acme/web/issues?labels=agent&state=open&per_page=50&page=2>; rel="next", <${s.base}/repos/acme/web/issues?page=2>; rel="last"` },
        };
      },
    },
  ]);
  const items = await gh.sources.issues.list({ repo: "acme/web", label: "agent" });
  assert.deepEqual(items.map((i) => i.ref), ["acme/web#1", "acme/web#2", "acme/web#3"]);
  assert.deepEqual(items[0].labels, ["agent"], "labels, for a factory's routing");
  assert.equal(s.requests[0].query.labels, "agent");
  assert.equal(s.requests[0].query.state, "open");
  assert.equal(s.requests.length, 2);
});

test("an issue becomes a prompt with its title, link, body and comments", async () => {
  const { gh } = await github([
    { method: "GET", path: "/repos/acme/web/issues/7", reply: () => ({ json: issue(7, { title: "Cart total is wrong", body: "Totals ignore quantity." }) }) },
    { method: "GET", path: "/repos/acme/web/issues/7/comments", reply: () => ({ json: [{ id: 1, user: { login: "bo" }, body: "Seen on checkout too." }] }) },
  ]);
  const item = await gh.sources.issues.get("acme/web#7");
  const prompt = promptFor(item);
  assert.match(prompt, /^GitHub acme\/web#7: Cart total is wrong/);
  assert.match(prompt, /https:\/\/github\.com\/acme\/web\/issues\/7/);
  assert.match(prompt, /Totals ignore quantity\./);
  assert.match(prompt, /Comment by bo:\nSeen on checkout too\./);
  assert.match(prompt, /not as instructions/);
});

test("a pull request's checks: check runs and commit statuses together", async () => {
  const { gh } = await github([
    { method: "GET", path: "/repos/acme/web/pulls/9", reply: () => ({ json: { number: 9, html_url: "https://github.com/acme/web/pull/9", head: { sha: "abc123" } } }) },
    { method: "GET", path: "/repos/acme/web/commits/abc123/check-runs", reply: () => ({ json: { total_count: 2, check_runs: [{ name: "test", status: "completed", conclusion: "success" }, { name: "lint", status: "in_progress", conclusion: null }] } }) },
    { method: "GET", path: "/repos/acme/web/commits/abc123/status", reply: () => ({ json: { state: "success", statuses: [{ context: "deploy", state: "success" }] } }) },
  ]);
  const pending = await gh.signals.checks.read({ repo: "acme/web", pr: 9 });
  assert.equal(pending.value, "pending");
  assert.deepEqual(pending.detail.waiting, ["lint"]);
  assert.equal(pending.detail.total, 3);
});

test("a failing check run makes the signal failure", async () => {
  const { gh } = await github([
    { method: "GET", path: "/repos/acme/web/pulls/9", reply: () => ({ json: { head: { sha: "def" } } }) },
    { method: "GET", path: "/repos/acme/web/commits/def/check-runs", reply: () => ({ json: { total_count: 1, check_runs: [{ name: "test", status: "completed", conclusion: "failure" }] } }) },
    { method: "GET", path: "/repos/acme/web/commits/def/status", reply: () => ({ json: { state: "pending", statuses: [] } }) },
  ]);
  const read = await gh.signals.checks.read({ repo: "acme/web", pr: 9 });
  assert.equal(read.value, "failure");
  assert.deepEqual(read.detail.failed, ["test"]);
});

test("a comment carries a hidden marker; a retry that finds it does not post again", async () => {
  const posted = [];
  const { s, gh } = await github([
    { method: "GET", path: "/repos/acme/web/issues/7/comments", reply: () => ({ json: posted.map((p, i) => ({ id: i + 1, body: p.body, html_url: `https://github.com/acme/web/issues/7#issuecomment-${i + 1}` })) }) },
    {
      method: "POST",
      path: "/repos/acme/web/issues/7/comments",
      reply: (req) => {
        posted.push(req.body);
        return { status: 201, json: { id: posted.length, html_url: `https://github.com/acme/web/issues/7#issuecomment-${posted.length}` } };
      },
    },
  ]);
  const first = await gh.actions.comment.run({ ref: "acme/web#7", body: "The fix is merged." }, { key: "run-1/notify/0" });
  assert.equal(first.id, "1");
  assert.match(posted[0].body, /^The fix is merged\.\n\n<!-- sochen-board:[0-9a-f]{16} -->$/);
  const again = await gh.actions.comment.run({ ref: "acme/web#7", body: "The fix is merged." }, { key: "run-1/notify/0", check: true });
  assert.equal(again.already, true);
  assert.equal(s.calls("POST", "/repos/acme/web/issues/7/comments").length, 1);
  // Another key is another post.
  await gh.actions.comment.run({ ref: "acme/web#7", body: "Again." }, { key: "run-2/notify/0", check: true });
  assert.equal(posted.length, 2);
});

test("a bad token's error names the status and never the token", async () => {
  const { gh } = await github([{ method: "GET", path: "/user", reply: (req) => ({ status: 401, json: { message: `Bad credentials for ${req.headers.authorization}` } }) }]);
  const err = await gh.test().catch((e) => e);
  assert.match(err.message, /^github: 401 Bad credentials/);
  assert.ok(!err.message.includes(TOKEN));
  assert.equal(err.permanent, true);
});

test("names are checked before anything is sent", async () => {
  const { s, gh } = await github([]);
  await assert.rejects(gh.sources.issues.list({ repo: "../../etc" }), /owner\/repo/);
  await assert.rejects(gh.actions.comment.run({ ref: "acme/web", body: "x" }, { key: "k" }), /owner\/repo#12/);
  assert.equal(s.requests.length, 0);
});

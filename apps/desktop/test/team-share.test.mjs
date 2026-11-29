/**
 * What leaves this computer when a repo is shared: the named fields and
 * nothing else. Every private part of a session is planted with a marker,
 * and none of the markers may come out.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SHARED_FIELDS, UNTITLED, cleanShared, fitTasks, isShared, normalizeRemote, repoForRequest, repoTag, shareList, shareTask } from "../main/team-share.mjs";
import { AgentSession, nameFromPrompt } from "@sochen/engine/fleet.mjs";
import { overlaps } from "../main/conflicts.mjs";

import { SECRET, secretSession } from "./team-fixtures.mjs";

test("a shared task carries exactly the shared fields, and nothing private", () => {
  const shared = shareTask(secretSession({ named: true }), { owner: "Alice", tag: "TAG" });
  assert.deepEqual(Object.keys(shared).sort(), [...SHARED_FIELDS].sort());
  assert.ok(!JSON.stringify(shared).includes(SECRET), JSON.stringify(shared));
  assert.deepEqual(shared, {
    id: "task-1",
    title: "Retry with backoff",
    agent: "Claude Code",
    status: "working",
    owner: "Alice",
    paths: ["src/retry.mjs", "test/retry.test.mjs"],
    gate: { verdict: "green", passed: 12, total: 12 },
    branch: "sochen/retry-backoff",
    repo: "api",
    repoTag: "TAG",
    since: "2026-11-27T09:30:00.000Z",
  });
});

test("a name made from the prompt is never shared: the title is \"Untitled task\" unless the person named it", () => {
  // The fleet names an unnamed task from its prompt's first sentence; that is private text.
  const prompt = `Fix the ${SECRET} login bug. Then tidy up.`;
  const session = new AgentSession({ id: "t-1", name: nameFromPrompt(prompt), agent: "claude", cwd: "/work/api", record: false });
  const snap = session.snapshot();
  assert.match(snap.name, new RegExp(SECRET), "the local name does come from the prompt");
  assert.equal(snap.named, false);
  const shared = shareTask({ ...secretSession(), ...snap }, { owner: "Alice", tag: "T" });
  assert.equal(shared.title, UNTITLED);
  assert.ok(!JSON.stringify(shared).includes(SECRET), JSON.stringify(shared));
  // A task from an issue is named for the issue on this computer, and that stays home too.
  assert.equal(shareTask(secretSession({ name: `Issue: ${SECRET}` }), { owner: "A", tag: "T" }).title, UNTITLED);
  // A name the person typed is shared.
  const typed = new AgentSession({ id: "t-2", name: "Retry with backoff", named: true, agent: "claude", cwd: "/work/api", record: false }).snapshot();
  assert.equal(shareTask({ ...secretSession(), ...typed }, { owner: "Alice", tag: "T" }).title, "Retry with backoff");
});

test("sharing is per repo and off by default", () => {
  const s = secretSession();
  const other = secretSession({ id: "task-2", worktree: { branch: "b", repo: "/work/web" } });
  assert.deepEqual(shareList([s, other], { owner: "Alice", tagOf: () => "T" }), []);
  const list = shareList([s, other], { owner: "Alice", sharedRepos: [`/home/${SECRET}/work/api/`], tagOf: () => "T" });
  assert.deepEqual(list.map((t) => t.id), ["task-1"]);
  assert.equal(isShared(["C:\\Work\\API"], "c:\\work\\api"), true);
});

test("a teammate's task is kept only in the shared shape", () => {
  const got = cleanShared({ ...shareTask(secretSession(), { owner: "Bob", tag: "T" }), prompt: SECRET, extra: { nested: SECRET }, status: "hacked", paths: ["a", 7, { x: 1 }] });
  assert.ok(!JSON.stringify(got).includes(SECRET));
  assert.equal(got.status, "idle");
  assert.deepEqual(got.paths, ["a"]);
  assert.equal(cleanShared({ id: "x" }), null);
  assert.equal(cleanShared("nope"), null);
});

test("a big tasks message is trimmed by paths, never by fields", () => {
  const many = Array.from({ length: 50 }, (_, i) => shareTask(secretSession({ id: `t${i}`, changes: { paths: Array.from({ length: 200 }, (_, j) => `src/deep/folder/file-${j}.mjs`) } }), { owner: "A", tag: "T" }));
  const fit = fitTasks(many, 100_000);
  assert.ok(JSON.stringify(fit).length <= 100_000);
  assert.equal(fit.length, 50);
  assert.ok(fit.every((t) => t.title === UNTITLED));
});

test("the same remote gives the same tag, per team", () => {
  for (const url of ["git@github.com:Acme/API.git", "https://github.com/acme/api", "ssh://git@github.com:22/acme/api.git", "https://user:token@github.com/acme/api.git/"]) {
    assert.equal(normalizeRemote(url), "github.com/acme/api", url);
  }
  assert.equal(repoTag("team1", "github.com/acme/api"), repoTag("team1", "github.com/acme/api"));
  assert.notEqual(repoTag("team1", "github.com/acme/api"), repoTag("team2", "github.com/acme/api"));
  assert.ok(!repoTag("team1", "github.com/acme/api").includes("acme"));
});

test("the conflict radar flags two live tasks on the same files, on both sides", () => {
  const map = overlaps([
    { key: "mine", owner: "you", mine: true, title: "Retry with backoff", agent: "Claude Code", repo: "R", paths: ["src/retry.mjs", "README.md"], status: "working" },
    { key: "bob:1", owner: "Bob", mine: false, title: "Retry jitter", agent: "Codex", repo: "R", paths: ["src\\retry.mjs", "./test/x.mjs"], status: "waiting" },
    { key: "bob:2", owner: "Bob", mine: false, title: "Other repo", agent: "Codex", repo: "S", paths: ["src/retry.mjs"], status: "working" },
    { key: "old", owner: "you", mine: true, title: "Stopped", agent: "Codex", repo: "R", paths: ["src/retry.mjs"], status: "stopped" },
    { key: "mine2", owner: "you", mine: true, title: "Docs", agent: "Codex", repo: "R", paths: ["docs/a.md"], status: "working" },
  ]);
  assert.deepEqual(map.get("mine"), [{ key: "bob:1", owner: "Bob", mine: false, title: "Retry jitter", agent: "Codex", paths: ["src/retry.mjs"] }]);
  assert.deepEqual(map.get("bob:1").map((o) => [o.key, o.owner, o.paths]), [["mine", "you", ["src/retry.mjs"]]]);
  assert.equal(map.has("bob:2"), false, "another repo never conflicts");
  assert.equal(map.has("old"), false, "a stopped task never conflicts");
  assert.equal(map.has("mine2"), false);
});

test("a teammate's request works only in a repo you share, by tag or folder name", async () => {
  const repos = ["/work/api", "/work/secret-tools", "/work/web"];
  const tags = { "/work/api": "TAG-API", "/work/secret-tools": "TAG-SECRET", "/work/web": "TAG-WEB" };
  const tagOf = async (p) => tags[p];
  const sharedRepos = ["/work/api", "/work/web"];
  assert.equal(await repoForRequest({ repo: "web", repoTag: "TAG-WEB" }, repos, { sharedRepos, tagOf }), "/work/web");
  assert.equal(await repoForRequest({ repo: "anything", repoTag: "TAG-API" }, repos, { sharedRepos, tagOf }), "/work/api");
  // A repo you do not share is never a target, by tag or by name.
  assert.equal(await repoForRequest({ repo: "secret-tools", repoTag: "TAG-SECRET" }, repos, { sharedRepos, tagOf }), null);
  assert.equal(await repoForRequest({ repo: "secret-tools", repoTag: null }, repos, { sharedRepos, tagOf }), null);
  assert.equal(await repoForRequest({ repo: "API", repoTag: "other" }, repos, { sharedRepos, tagOf }), "/work/api");
  assert.equal(await repoForRequest({ repo: "", repoTag: null }, repos, { sharedRepos, tagOf }), null);
  assert.equal(await repoForRequest({ repo: "web", repoTag: "TAG-WEB" }, repos, { sharedRepos: [], tagOf }), null);
});

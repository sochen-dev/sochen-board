import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recorder, redactSecrets } from "../src/acp.mjs";

test("a recording keeps every frame in order, written in batches, and lands on flush", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-rec-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "s.jsonl");
  const r = new Recorder(file, { type: "sochen-acp", driver: "claude" }, { everyMs: 50, maxBytes: 4096 });
  for (let i = 0; i < 500; i++) r.frame(i % 2 ? "a2c" : "c2a", { n: i });
  // Nothing is written per frame: the batch waits for its time or its size.
  assert.ok(r.pending.length < 500);
  await r.queue;
  const lines = (await readFile(file, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "sochen-acp");
  assert.deepEqual(lines.slice(1).map((l) => l.msg.n), Array.from({ length: 500 }, (_, i) => i));
  // A few frames: written by the timer, without a flush.
  r.frame("a2c", { n: 500 });
  await new Promise((res) => setTimeout(res, 120));
  await r.chain;
  assert.equal((await readFile(file, "utf8")).trim().split("\n").length, 502);
});

test("closing a recording writes what is waiting before it returns, after any batch still being written", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-rec-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "s.jsonl");
  const r = new Recorder(file, { type: "sochen-acp" }, { everyMs: 10_000, maxBytes: 1 << 20 });
  await r.queue; // the header has landed
  r.frame("a2c", { n: 1 });
  r.frame("a2c", { n: 2 });
  r.close();
  // No await: a quit or crash right here keeps both frames.
  const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.slice(1).map((l) => l.msg.n), [1, 2]);

  // With a batch still in flight, the last one follows it, in order.
  const r2 = new Recorder(join(dir, "b.jsonl"), { type: "sochen-acp" }, { everyMs: 10_000, maxBytes: 1 << 20 });
  r2.frame("a2c", { n: 1 });
  r2.flush();
  r2.frame("a2c", { n: 2 });
  await r2.close();
  const order = readFileSync(join(dir, "b.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(order.slice(1).map((l) => l.msg.n), [1, 2]);
});

test("a recording is the owner's only, and holds no credential: header values and bearer strings are taken out", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-rec-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "s.jsonl");
  const r = new Recorder(file, { type: "sochen-acp", driver: "acp" });
  const newSession = { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/w", mcpServers: [{ type: "http", name: "sochen-inbox", url: "http://127.0.0.1:9/mcp", headers: [{ name: "Authorization", value: "Bearer the-task-secret" }, { name: "X-Trace", value: "kept" }] }] } };
  r.frame("c2a", newSession);
  r.frame("c2a", { type: "user", note: "Bearer another-secret" });
  r.frame("a2c", { headers: { authorization: "Bearer third-secret", "content-type": "text/plain" } });
  r.frame("a2c", { text: "plain words about authorization in general" });
  await r.queue;
  const text = await readFile(file, "utf8");
  for (const secret of ["the-task-secret", "another-secret", "third-secret"]) assert.ok(!text.includes(secret), secret);
  const lines = text.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines[1].msg.params.mcpServers[0].headers, [{ name: "Authorization", value: "[redacted]" }, { name: "X-Trace", value: "kept" }]);
  assert.equal(lines[1].msg.params.mcpServers[0].url, "http://127.0.0.1:9/mcp");
  assert.equal(lines[3].msg.headers["content-type"], "text/plain");
  assert.equal(lines[4].msg.text, "plain words about authorization in general");
  // The frame itself is not changed: the agent still gets the token.
  assert.equal(newSession.params.mcpServers[0].headers[0].value, "Bearer the-task-secret");
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("redactSecrets hands back the very frame when there is nothing to take out", () => {
  const msg = { jsonrpc: "2.0", method: "session/prompt", params: { prompt: [{ type: "text", text: "hello" }] } };
  assert.equal(redactSecrets(msg), msg);
});

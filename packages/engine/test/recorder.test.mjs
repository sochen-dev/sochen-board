import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recorder } from "../src/acp.mjs";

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

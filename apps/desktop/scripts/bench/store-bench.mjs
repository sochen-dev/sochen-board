/**
 * The local store's throughput, on the runtime the app ships with: run as
 * `ELECTRON_RUN_AS_NODE=1 electron store-bench.mjs <folder> [quick]`.
 * Prints one JSON object.
 *
 * Writes go through appendEvent, as the app's journal does (the schema's
 * triggers keep the task list, needs-you and the search index), one
 * statement per event and then in transactions of 100. Reads are the
 * calls the app makes on every state push and in Ctrl K.
 */
import { mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { Journal } from "@sochen/engine/journal.mjs";
import { openStore } from "@sochen/store";

const dir = process.argv[2];
const quick = process.argv[3] === "quick";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const path = join(dir, "board.db");
const store = openStore(path);

const N = quick ? 2_000 : 20_000;
const TASKS = 2_000;
const at = (i) => new Date(Date.now() - (N - i) * 60_000).toISOString();
const event = (i) => {
  const task = `t${i % TASKS}`;
  const k = i % 5;
  if (k === 0) return { kind: "started", taskId: task, ts: at(i), payload: { name: `cart total ${task}`, agent: "Claude Code", project: "/repos/web", prompt: `Fix the cart total rounding for coupon ${i}` } };
  if (k === 4) return { kind: "turn", taskId: task, ts: at(i), payload: { name: `cart total ${task}`, verdict: "green", counts: { passed: 3, total: 3 }, ms: 60_000, reply: `Done: rounding fixed for coupon ${i}; tests pass.` } };
  return { kind: k === 1 ? "permission" : k === 2 ? "prompted" : "answered", taskId: task, ts: at(i), payload: { prompt: k === 2 ? `And the refund path ${i}` : undefined } };
};

const rate = (count, ms) => Math.round(count / (ms / 1000));
const time = (fn) => {
  const t = performance.now();
  fn();
  return performance.now() - t;
};
const per = (fn, times = 50) => {
  fn();
  const t = performance.now();
  for (let i = 0; i < times; i++) fn();
  return Math.round(((performance.now() - t) / times) * 1000) / 1000;
};

const half = N / 2;
const single = time(() => {
  for (let i = 0; i < half; i++) store.appendEvent(event(i));
});
const batched = time(() => {
  for (let i = half; i < N; i += 100) store.transaction(() => {
    for (let j = i; j < Math.min(N, i + 100); j++) store.appendEvent(event(j));
  });
});

// A task renamed on every event: the title's search row is replaced, and FTS5 finds it by scanning.
const renames = 500;
const renamed = time(() => {
  for (let i = 0; i < renames; i++) store.appendEvent({ kind: "prompted", taskId: `t${i % TASKS}`, payload: { name: `renamed ${i}` } });
});

const result = {
  events: N,
  tasks: TASKS,
  write: { singlePerSecond: rate(half, single), batchedPerSecond: rate(N - half, batched), renamingPerSecond: rate(renames, renamed) },
  readMs: {
    listTasks60: per(() => store.listTasks({ limit: 60 })),
    listTasks500: per(() => store.listTasks({ limit: 500 })),
    needsYou: per(() => store.needsYou()),
    eventsOneTask: per(() => store.events({ taskId: "t7" })),
    eventsLastDay: per(() => store.events({ since: new Date(Date.now() - 86_400_000).toISOString() }), 10),
    search: per(() => store.search("cart total", { limit: 20 }), 20),
    searchPrefix: per(() => store.search("ref", { limit: 20 }), 20),
  },
};
const journal = new Journal(store);
result.journalLoadMs = Math.round(time(() => journal.load()));
result.journalEvents = journal.events.length;
store.close();
result.fileMB = Math.round(statSync(path).size / 1e5) / 10;
console.log(JSON.stringify(result));

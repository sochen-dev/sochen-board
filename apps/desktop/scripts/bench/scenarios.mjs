/**
 * The benchmark scenarios. Each prepares its own data folder, starts the
 * app on it, measures, and closes it. `o` carries the run's options:
 * { root, quick, cores, throttle, log }.
 */
import { join } from "node:path";
import { dropCaches, launch, prepare, until, whenShown } from "./launch.mjs";
import { cpuOver, mainLagReport, mainLagStart, median, pageMonitor, pageReport, stats, steadyMemory } from "./measure.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TIMELINE = ".timeline h1";
const secs = (o, full, quick) => (o.quick ? quick : full) * 1000;

function start(o, data, opts = {}) {
  return launch(data, { cores: o.cores, throttle: o.throttle, ...opts });
}

const go = (page, detail) => page.eval(`window.dispatchEvent(new CustomEvent("sochen:go", { detail: ${JSON.stringify(detail)} })), true`);

/** Start a task with the load generator; returns its id. */
async function startTask(page, repo, prompt) {
  const r = await page.eval(`window.sochen.start(${JSON.stringify({ agent: "claude", cwd: repo, prompt, worktree: true, permission: "edits" })})`);
  if (!r?.ok) throw new Error(`could not start a task: ${r?.error ?? "no answer"}`);
  return r.session.id;
}

/** Until no task is starting, working or checking. */
function settled(page, count) {
  return until(
    page,
    `window.sochen.state().then((s) => s.sessions.length >= ${count} && s.sessions.every((x) => !["starting", "working", "checking"].includes(x.status)))`,
    { timeout: 180_000, every: 250 },
  );
}

/** When the timeline first showed, and when the main process said it was ready, from the process start. */
async function startupTimes(app) {
  const shown = await whenShown(app.page, TIMELINE);
  return { timelineMs: Math.round(shown.at - app.spawnedAt), mainReadyMs: app.readyAt ? app.readyAt - app.spawnedAt : null };
}

// ── Startup ──────────────────────────────────────────────────────────

export async function startup(o) {
  const data = await prepare(join(o.root, "startup"));
  const runs = { firstRun: null, cold: null, warm: [] };
  // First run: a new profile (the app creates its store and Chromium its profile).
  let app = await start(o, data);
  runs.firstRun = await startupTimes(app);
  await sleep(1_500);
  await app.close();
  // Cold: the page cache dropped, so the app and its libraries come from disk.
  const dropped = dropCaches();
  app = await start(o, data);
  runs.cold = { ...(await startupTimes(app)), cacheDropped: dropped };
  await sleep(1_500);
  await app.close();
  for (let i = 0; i < (o.quick ? 2 : 4); i++) {
    app = await start(o, data);
    runs.warm.push(await startupTimes(app));
    await sleep(1_500);
    await app.close();
  }
  const pick = (k) => median(runs.warm.map((r) => r[k]));
  return { ...runs, warmMedian: { timelineMs: pick("timelineMs"), mainReadyMs: pick("mainReadyMs") } };
}

// ── Idle ─────────────────────────────────────────────────────────────

/**
 * The app left alone with the main window on the timeline: `history` past
 * tasks, and `live` tasks whose agent is running. `busy` live tasks keep
 * working (a tool call every 2 s); otherwise they have finished their turn
 * and wait for the next prompt.
 */
export async function idle(o, { history = 0, live = 0, busy = false } = {}) {
  const data = await prepare(join(o.root, `idle-${history}-${live}${busy ? "-busy" : ""}`), { history });
  // DevTools CPU throttling burns CPU of its own in the page's process, so idle CPU is
  // measured without it (the core limit still applies).
  const app = await start(o, data, { inspect: true, throttle: 1 });
  try {
    await whenShown(app.page, TIMELINE);
    for (let i = 0; i < live; i++) await startTask(app.page, data.repo, busy ? `Keep checking prices [bench:trickle every=2000] ${i}` : `Tidy the totals [bench:quick] ${i}`);
    if (live && !busy) await settled(app.page, live);
    await sleep(secs(o, 20, 6));
    const mem = await steadyMemory(app.pid);
    await mainLagStart(app.main);
    await pageMonitor(app.page, { frames: false });
    const cpu = await cpuOver(app.pid, secs(o, 60, 15));
    const page = await pageReport(app.page);
    const lag = await mainLagReport(app.main);
    return { history, live, busy, memory: mem, cpu, mainLoopLagMs: lag, page: { statePushes: page.statePushes, longTasks: page.longTasks, domMutations: page.domMutations, domNodes: page.domNodes, jsHeapMB: page.jsHeapMB } };
  } finally {
    await app.close();
  }
}

// ── Streaming ────────────────────────────────────────────────────────

/** Type a key into the focused field every `every` ms until `ms` is up. */
async function typeFor(page, ms, every = 250) {
  const end = Date.now() + ms;
  const rtt = [];
  while (Date.now() < end) {
    const t = Date.now();
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", text: "a", windowsVirtualKeyCode: 65 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
    rtt.push(Date.now() - t);
    await sleep(every);
  }
  return stats(rtt);
}

/**
 * One agent streaming `rate` messages a second for `seconds`, its
 * workspace open, a key typed into the reply box every 250 ms.
 */
export async function streaming(o, { rate = 200, seconds = 60 } = {}) {
  const secsRun = o.quick ? 15 : seconds;
  const data = await prepare(join(o.root, "stream"), { history: 50 });
  const app = await start(o, data, { inspect: true });
  try {
    await whenShown(app.page, TIMELINE);
    const id = await startTask(app.page, data.repo, `Stream it [bench:stream rate=${rate} secs=${secsRun}]`);
    await go(app.page, { route: "task", taskId: id });
    await whenShown(app.page, ".composer textarea");
    await app.page.eval(`document.querySelector(".composer textarea").focus(), true`);
    await mainLagStart(app.main);
    await pageMonitor(app.page);
    let keys = null;
    const cpu = await cpuOver(app.pid, secsRun * 1000, { during: async () => (keys = await typeFor(app.page, secsRun * 1000 - 500)) });
    const page = await pageReport(app.page);
    const lag = await mainLagReport(app.main);
    // How long after the stream ended the page showed its last message.
    const endedAt = Date.now();
    let catchUpMs = null;
    try {
      await until(app.page, `document.querySelector(".thread")?.innerText.includes("Streamed ")`, { timeout: 60_000, every: 50 });
      catchUpMs = Date.now() - endedAt;
    } catch {
      catchUpMs = "over 60000";
    }
    const mem = await steadyMemory(app.pid, { samples: 1 });
    return { rate, seconds: secsRun, messages: rate * secsRun, cpu, mainLoopLagMs: lag, page, keyDispatchMs: keys, catchUpMs, memoryAfter: mem };
  } finally {
    await app.close();
  }
}

// ── Lots of history ──────────────────────────────────────────────────

async function timeIt(page, expression, times = 10) {
  const r = await page.eval(`(async () => {
    const out = []; let bytes = 0;
    for (let i = 0; i < ${times}; i++) { const t = performance.now(); const v = await (${expression}); out.push(performance.now() - t); bytes = JSON.stringify(v ?? null).length; }
    return { out, bytes };
  })()`);
  return { ...stats(r.out), bytes: r.bytes };
}

/** The timeline, Threads and Ctrl K with `tasks` past tasks in the store. */
export async function history(o, { tasks = 2000 } = {}) {
  const data = await prepare(join(o.root, "history"), { history: tasks });
  const app = await start(o, data, { inspect: true });
  try {
    const first = await startupTimes(app);
    await sleep(3_000);
    const out = { tasks, startup: first };
    out.api = {
      stateMs: await timeIt(app.page, "window.sochen.state()"),
      timelineMs: await timeIt(app.page, `window.sochen.timeline("today")`),
      switcherMs: await timeIt(app.page, `window.sochen.switcher({ text: "", current: null })`),
      searchMs: await timeIt(app.page, `window.sochen.switcher({ text: "cart total", current: null })`),
    };
    await pageMonitor(app.page);
    // Ctrl K: from the key to the list drawn.
    let t = Date.now();
    await app.page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "k", code: "KeyK", modifiers: 2, windowsVirtualKeyCode: 75 });
    await app.page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "k", code: "KeyK", modifiers: 2, windowsVirtualKeyCode: 75 });
    await until(app.page, `document.querySelector(".switcher input") !== null`, { every: 5 });
    out.ctrlKOpenMs = Date.now() - t;
    // Typing a search: from the text going in to the matches drawn (the page waits 120 ms first).
    t = Date.now();
    await app.page.send("Input.insertText", { text: "cart total" });
    await until(app.page, `document.querySelector(".switch-list")?.innerText.includes("Matches")`, { every: 5 });
    out.ctrlKSearchMs = Date.now() - t;
    await app.page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await app.page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    // Threads: the list of earlier tasks.
    t = Date.now();
    await go(app.page, { route: "threads" });
    await until(app.page, `[...document.querySelectorAll("h1")].some((h) => /thread/i.test(h.textContent))`, { every: 5 });
    out.threadsMs = Date.now() - t;
    const page = await pageReport(app.page);
    out.page = { longTasks: page.longTasks, domNodes: page.domNodes, jsHeapMB: page.jsHeapMB };
    await mainLagStart(app.main);
    await sleep(1_000);
    out.mainHeapMB = (await mainLagReport(app.main)).heapMB;
    out.memory = await steadyMemory(app.pid, { samples: 1 });
    return out;
  } finally {
    await app.close();
  }
}

// ── A big workspace ──────────────────────────────────────────────────

/** Scroll the box that scrolls `selector` toward the bottom, `step` px a frame, and report the frames. */
async function scrollTest(page, selector, step = 200) {
  await pageMonitor(page);
  const moved = await page.eval(`new Promise((resolve) => {
    let el = document.querySelector(${JSON.stringify(selector)});
    while (el && !(el.scrollHeight > el.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
    if (!el) return resolve(-1);
    el.scrollTop = 0;
    let n = 0;
    const tick = () => {
      const before = el.scrollTop;
      el.scrollTop += ${step};
      n++;
      if (el.scrollTop === before || n > 600) return resolve(n);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  })`);
  const r = await pageReport(page);
  if (moved < 0) return { scrollable: false };
  return { scrollable: true, steps: moved, frames: r.frames, droppedFrames: r.droppedFrames, frameMs: r.frameMs, longTasks: r.longTasks };
}

/** A task with a reply `lines` long and a `diffLines`-line diff: opening its workspace, and scrolling it. */
export async function workspace(o, { lines = 20000, diffLines = 5000 } = {}) {
  const data = await prepare(join(o.root, "workspace"));
  const app = await start(o, data, { inspect: true });
  try {
    await whenShown(app.page, TIMELINE);
    const id = await startTask(app.page, data.repo, `Write it all out [bench:big lines=${lines} diff=${diffLines}]`);
    await settled(app.page, 1);
    await mainLagStart(app.main);
    await sleep(1_000);
    const mainHeapMB = (await mainLagReport(app.main)).heapMB;
    await pageMonitor(app.page);
    const t = Date.now();
    await go(app.page, { route: "task", taskId: id });
    // Shown: the reply's last line is on the page (older lines may be one "show earlier" away),
    // and the diff's rows are laid out (only those on screen exist once the diff is windowed).
    await until(app.page, `document.querySelector(".thread")?.textContent.includes("${lines}. ")`, { every: 10, timeout: 120_000 });
    const threadMs = Date.now() - t;
    await until(
      app.page,
      `Number(document.querySelector(".diff-list")?.getAttribute("aria-rowcount") ?? 0) >= ${diffLines} && document.querySelector(".diff-list .dl.add") !== null || document.querySelectorAll(".diff-lines .dl").length >= ${diffLines}`,
      { every: 10, timeout: 120_000 },
    );
    const diffMs = Date.now() - t;
    const open = await pageReport(app.page);
    const threadScroll = await scrollTest(app.page, ".thread");
    const diffScroll = await scrollTest(app.page, ".diff-list, .diff-lines");
    const mem = await steadyMemory(app.pid, { samples: 1 });
    return { lines, diffLines, mainHeapMB, openMs: { thread: threadMs, diff: diffMs }, open: { longTasks: open.longTasks, domNodes: open.domNodes, jsHeapMB: open.jsHeapMB }, threadScroll, diffScroll, memory: mem };
  } finally {
    await app.close();
  }
}

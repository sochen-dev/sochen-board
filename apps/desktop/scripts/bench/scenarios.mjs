/**
 * The benchmark scenarios. Each prepares its own data folder, starts the
 * app on it, measures, and closes it. `o` carries the run's options:
 * { root, quick, cores, throttle, log }.
 */
import { join } from "node:path";
import { dropCaches, launch, prepare, until, whenShown } from "./launch.mjs";
import { MEMORY } from "./procs.mjs";
import { startFixtures } from "./browser-fixtures.mjs";
import { cpuOver, mainLagReport, mainLagStart, mainThreadTime, median, pageMonitor, pageReport, stats, steadyMemory } from "./measure.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TIMELINE = ".timeline h1";
const secs = (o, full, quick) => (o.quick ? quick : full) * 1000;

function start(o, data, opts = {}) {
  return launch(data, { cores: o.cores, throttle: o.throttle, cgroups: o.cgroups ?? [], ...opts });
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

/**
 * The first moment the window takes a key: Ctrl K is sent, again and again,
 * until the switcher it opens is on the page (the app's own handler ran).
 * Each key waits for the check before it, so the switcher is never toggled shut.
 */
async function firstInput(app) {
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    try {
      await app.page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "k", code: "KeyK", modifiers: 2, windowsVirtualKeyCode: 75 });
      await app.page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "k", code: "KeyK", modifiers: 2, windowsVirtualKeyCode: 75 });
      if (await app.page.eval(`document.querySelector(".switcher input") !== null`)) {
        const at = Date.now();
        await app.page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await app.page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        return at;
      }
    } catch {
      // the first, blank document is being replaced
    }
    await sleep(10);
  }
  return null;
}

/**
 * From the process starting: the first contentful paint, the first key the
 * window takes, the timeline drawn ("settled": secondary), and the main
 * process's "ready"; and the window's size.
 */
async function startupTimes(app, { input = true } = {}) {
  const [shown, inputAt] = await Promise.all([whenShown(app.page, TIMELINE), input ? firstInput(app) : null]);
  const fcp = await until(app.page, `(() => { const e = performance.getEntriesByName("first-contentful-paint")[0]; return e ? performance.timeOrigin + e.startTime : null; })()`, { timeout: 10_000, every: 20 }).catch(() => null);
  const size = await app.page.eval(`[outerWidth, outerHeight]`).catch(() => null);
  return {
    fcpMs: fcp ? Math.round(fcp - app.spawnedAt) : null,
    inputMs: inputAt ? inputAt - app.spawnedAt : null,
    timelineMs: Math.round(shown.at - app.spawnedAt),
    mainReadyMs: app.readyAt ? app.readyAt - app.spawnedAt : null,
    window: size,
  };
}

/** Median and range of each figure over runs. */
function spread(runs, keys) {
  const out = {};
  for (const k of keys) {
    const v = runs.map((r) => r[k]).filter((x) => typeof x === "number");
    out[k] = v.length ? { median: median(v), min: Math.min(...v), max: Math.max(...v), n: v.length } : null;
  }
  return out;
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
  for (let i = 0; i < (o.runs ?? (o.quick ? 2 : 4)); i++) {
    app = await start(o, data);
    runs.warm.push(await startupTimes(app));
    await sleep(1_500);
    await app.close();
  }
  const keys = ["fcpMs", "inputMs", "timelineMs", "mainReadyMs"];
  const pick = (k) => median(runs.warm.map((r) => r[k]).filter((x) => typeof x === "number"));
  return { ...runs, warmMedian: Object.fromEntries(keys.map((k) => [k, pick(k)])), warmSpread: spread(runs.warm, keys) };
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
    await pageMonitor(app.page, { frames: false });
    // CPU first, on its own: the event-loop delay monitor wakes the main process every
    // 10 ms, about 1 % of a core, which at rest is more than the app itself.
    const cpu = await cpuOver(app.pid, secs(o, 60, 15));
    const page = await pageReport(app.page);
    await mainLagStart(app.main);
    await sleep(secs(o, 15, 5));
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
    const busy = await mainThreadTime(app.page);
    let keys = null;
    const cpu = await cpuOver(app.pid, secsRun * 1000, { during: async () => (keys = await typeFor(app.page, secsRun * 1000 - 500)) });
    const page = await pageReport(app.page);
    const mainThread = await busy();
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
    return { rate, seconds: secsRun, messages: rate * secsRun, cpu, mainLoopLagMs: lag, page, mainThread, keyDispatchMs: keys, catchUpMs, memoryAfter: mem };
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
    const first = await startupTimes(app, { input: false });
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

/**
 * Scroll the box that scrolls `selector` toward the bottom, `step` px a
 * frame, from script, and report the main-thread frames. 200 px a frame is
 * 12,000 px/s on the main thread, several times a hard flick: a stress
 * figure. wheelTest is the ordinary case.
 */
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

/**
 * A mouse wheel gesture over the diff, `speed` px/s for `distance` px from
 * the top, as a person scrolls: the scroll itself runs off the main thread,
 * so what matters is whether rows are there when the view gets to them.
 * Each main-thread frame looks at three points down the view; a sample is
 * blank when one of them, inside the list, has no row under it.
 */
async function wheelTest(page, { speed, distance = 20_000 }) {
  const box = await page.eval(`(() => {
    const el = document.querySelector(".diff-list")?.closest(".tab-body");
    if (!el) return null;
    el.scrollTop = 0;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  if (!box) return { scrollable: false };
  await sleep(500);
  await pageMonitor(page);
  await page.eval(`(() => {
    const w = (window.__wheel = { samples: 0, blank: 0, running: true });
    const el = document.querySelector(".diff-list").closest(".tab-body");
    const look = () => {
      if (!w.running) return;
      w.samples++;
      const r = el.getBoundingClientRect();
      const list = document.querySelector(".diff-list").getBoundingClientRect();
      let missing = 0;
      for (const f of [0.1, 0.5, 0.9]) {
        const y = r.top + r.height * f;
        if (y < list.top || y > list.bottom) continue;
        if (!document.elementFromPoint(list.left + 80, y)?.closest(".dr")) missing++;
      }
      if (missing) w.blank++;
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
    return true;
  })()`);
  const t = Date.now();
  await page.send("Input.synthesizeScrollGesture", { x: box.x, y: box.y, yDistance: -distance, speed, gestureSourceType: "mouse" });
  const ms = Date.now() - t;
  const seen = await page.eval(`(() => { const w = window.__wheel; w.running = false; return { samples: w.samples, blank: w.blank, scrolled: Math.round(document.querySelector(".diff-list").closest(".tab-body").scrollTop) }; })()`);
  const r = await pageReport(page);
  return { scrollable: true, speed, distance, ms, ...seen, frames: r.frames, droppedFrames: r.droppedFrames, frameMs: r.frameMs, longTasks: r.longTasks };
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
    const busy = await mainThreadTime(app.page);
    const diffScroll = await scrollTest(app.page, ".diff-list, .diff-lines");
    diffScroll.mainThread = await busy();
    const diffWheel = { slow: await wheelTest(app.page, { speed: 3000 }), fast: await wheelTest(app.page, { speed: 8000 }) };
    const mem = await steadyMemory(app.pid, { samples: 1 });
    return { lines, diffLines, mainHeapMB, openMs: { thread: threadMs, diff: diffMs }, open: { longTasks: open.longTasks, domNodes: open.domNodes, jsHeapMB: open.jsHeapMB }, threadScroll, diffScroll, diffWheel, memory: mem };
  } finally {
    await app.close();
  }
}

// ── Soak ─────────────────────────────────────────────────────────────

/** Least-squares slope of y over x. */
function slope(points) {
  const n = points.length;
  if (n < 2) return null;
  const mx = points.reduce((s, p) => s + p[0], 0) / n;
  const my = points.reduce((s, p) => s + p[1], 0) / n;
  const num = points.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0);
  const den = points.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
  return den ? num / den : null;
}

/**
 * Hours of ordinary work, to see whether memory keeps growing: one agent
 * streams slowly into its open workspace (5 messages a second, a turn
 * every few minutes), two more make a tool call every 2 s. Memory is
 * sampled every 30 s; after a warm-up, the slope of PSS (per process kind
 * too) and of the main heap, in MB per hour. Two hours by default.
 */
export async function soak(o, { minutes = 120, warmupMinutes = 2 } = {}) {
  const data = await prepare(join(o.root, "soak"), { history: 50 });
  const app = await start(o, data, { inspect: true, throttle: 1 });
  const samples = [];
  const P = MEMORY.primaryMB;
  try {
    await whenShown(app.page, TIMELINE);
    const turnSecs = 180;
    const id = await startTask(app.page, data.repo, `Long stream [bench:stream rate=5 secs=${turnSecs}]`);
    for (let i = 0; i < 2; i++) await startTask(app.page, data.repo, `Keep checking [bench:trickle every=2000] ${i}`);
    await go(app.page, { route: "task", taskId: id });
    await whenShown(app.page, ".composer textarea");
    const start = Date.now();
    const end = start + minutes * 60_000;
    let turns = 1;
    while (Date.now() < end) {
      await sleep(30_000);
      const mem = await steadyMemory(app.pid, { samples: 1 });
      await mainLagStart(app.main);
      const heap = (await mainLagReport(app.main)).heapMB;
      samples.push({ min: (Date.now() - start) / 60_000, [P]: mem[P], byKind: Object.fromEntries(Object.entries(mem.byKind).map(([k, v]) => [k, v[P]])), mainHeapMB: heap });
      // The streaming agent's turn ended: the next one, as a person would send it.
      const idle = await app.page.eval(`window.sochen.state().then((s) => ["idle", "done"].includes(s.sessions.find((x) => x.id === ${JSON.stringify(id)})?.status))`).catch(() => false);
      if (idle) {
        await app.page.eval(`window.sochen.prompt(${JSON.stringify(id)}, "Again [bench:stream rate=5 secs=${turnSecs}]")`);
        turns++;
      }
    }
    const after = samples.filter((s) => s.min >= Math.min(warmupMinutes, minutes / 2));
    const perHour = (pick) => {
      const k = slope(after.map((s) => [s.min / 60, pick(s)]));
      return k === null ? null : Math.round(k * 10) / 10;
    };
    const kinds = Object.keys(samples.at(-1)?.byKind ?? {});
    return {
      minutes,
      turns,
      [P]: { first: after[0]?.[P] ?? null, last: samples.at(-1)?.[P] ?? null, max: Math.max(...samples.map((s) => s[P])) },
      slopeMBPerHour: { [MEMORY.primary]: perHour((s) => s[P]), mainHeap: perHour((s) => s.mainHeapMB), byKind: Object.fromEntries(kinds.map((k) => [k, perHour((s) => s.byKind[k] ?? 0)])) },
      samples,
    };
  } finally {
    await app.close();
  }
}

// ── The in-app browser ───────────────────────────────────────────────

/**
 * What three tabs cost while nobody touches them: the app on the timeline
 * with the browser never opened (the baseline), then the browser open
 * with three tabs on local pages, one shown and two hidden (hidden tabs are
 * throttled, and discarded only after the sleep time, so they are live here).
 * The pages are served from this computer; nothing leaves it.
 */
export async function browserIdle(o, { tabs = 3 } = {}) {
  const fixtures = await startFixtures();
  const data = await prepare(join(o.root, "browser-idle"));
  const app = await start(o, data, { inspect: true, throttle: 1 });
  const act = (spec) => app.page.eval(`window.sochen.browserDo(${JSON.stringify(spec)})`);
  const view = async () => (await app.page.eval(`window.sochen.browserState()`)).view;
  try {
    await whenShown(app.page, TIMELINE);
    await sleep(secs(o, 20, 6));
    const baseline = { memory: await steadyMemory(app.pid), cpu: await cpuOver(app.pid, secs(o, 30, 10)) };
    // Open the browser (Ctrl B) and three tabs; the last one made is the one shown.
    await app.page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "b", code: "KeyB", modifiers: 2, windowsVirtualKeyCode: 66 });
    await app.page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "b", code: "KeyB", modifiers: 2, windowsVirtualKeyCode: 66 });
    await until(app.page, `document.querySelector(".browser-pane") !== null`, { timeout: 15_000 });
    for (let n = 1; n <= tabs; n++) {
      if (n > 1) await act({ action: "new" });
      await act({ action: "go", text: `${fixtures.origin}/page/${n}` });
      await act({ action: "httpAllow" });
      await until(app.page, `window.sochen.browserState().then((s) => s.view.tabs.some((t) => t.title.startsWith("Fixture ${n}")))`, { timeout: 20_000 });
    }
    const shown = await view();
    const hidden = shown.tabs.filter((t) => t.id !== shown.active && !t.discarded).length;
    await sleep(secs(o, 20, 6));
    const withTabs = { memory: await steadyMemory(app.pid), cpu: await cpuOver(app.pid, secs(o, 60, 15)) };
    await mainLagStart(app.main);
    await sleep(secs(o, 15, 5));
    const lag = await mainLagReport(app.main);
    const delta = (k) => Math.round((withTabs.memory[k] - baseline.memory[k]) * 10) / 10;
    return {
      tabs,
      hidden,
      baseline,
      withTabs,
      mainLoopLagMs: lag,
      addedMB: { [MEMORY.primaryMB]: delta(MEMORY.primaryMB), [MEMORY.secondaryMB]: delta(MEMORY.secondaryMB) },
      addedCpuPercent: Math.round((withTabs.cpu.percent - baseline.cpu.percent) * 100) / 100,
    };
  } finally {
    await app.close();
    await fixtures.close();
  }
}

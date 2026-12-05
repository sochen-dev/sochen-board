/**
 * What the benchmarks watch while a scenario runs: frames, long tasks,
 * input latency and state pushes in a page; event-loop delay in the main
 * process; memory and CPU of the whole app.
 */
import { MEMORY, cpuPercent, cpuTicks, memory } from "./procs.mjs";

export const AGENT_CLI = /fake-agent\.mjs/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function stats(values) {
  const v = [...values].filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return { n: 0 };
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
  const round = (x) => Math.round(x * 10) / 10;
  return { n: v.length, p50: round(q(0.5)), p95: round(q(0.95)), max: round(v.at(-1)), mean: round(v.reduce((s, x) => s + x, 0) / v.length) };
}

export const median = (values) => {
  const v = [...values].sort((a, b) => a - b);
  return v.length ? v[Math.floor((v.length - 1) / 2)] : null;
};

/**
 * Start watching a page. `window.__bench` collects until pageReport().
 * Counting frames needs a requestAnimationFrame loop, which itself keeps
 * the page drawing, so `frames: false` leaves it out where idle CPU is measured.
 */
export function pageMonitor(page, { frames = true } = {}) {
  return page.eval(`(() => {
    const b = { frames: [], long: [], lat: [], slowEvents: [], gaps: [], bytes: [], states: 0, mutations: 0, changedFrames: 0, changed: false };
    let last = performance.now();
    let lastState = performance.now();
    let running = true;
    // A frame "changed" when the DOM changed since the one before: for the thread, how often it was drawn again.
    const loop = (t) => { b.frames.push(t - last); last = t; if (b.changed) { b.changedFrames++; b.changed = false; } if (running) requestAnimationFrame(loop); };
    if (${frames}) requestAnimationFrame(loop);
    const lt = new PerformanceObserver((l) => { for (const e of l.getEntries()) b.long.push(e.duration); });
    lt.observe({ type: "longtask" });
    const ev = new PerformanceObserver((l) => { for (const e of l.getEntries()) b.slowEvents.push(e.duration); });
    try { ev.observe({ type: "event", durationThreshold: 16 }); } catch {}
    let n = 0;
    const off = window.sochen?.onState?.((s) => {
      const now = performance.now();
      b.gaps.push(now - lastState);
      lastState = now;
      b.states++;
      if (n++ % 10 === 0) b.bytes.push(JSON.stringify(s).length);
    });
    const onKey = (e) => { const t0 = e.timeStamp; requestAnimationFrame(() => b.lat.push(performance.now() - t0)); };
    addEventListener("keydown", onKey, true);
    const mo = new MutationObserver((list) => { b.mutations += list.length; b.changed = true; });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    b.startedAt = performance.now();
    b.stop = () => { running = false; off?.(); lt.disconnect(); ev.disconnect(); mo.disconnect(); removeEventListener("keydown", onKey, true); b.stoppedAt = performance.now(); };
    window.__bench = b;
    return true;
  })()`);
}

/**
 * Stop watching and summarise. Frame times are the gaps between
 * requestAnimationFrame callbacks: the page's main-thread frame rate, not
 * frames shown on screen (scrolling and drawing are partly done off the main
 * thread). A gap over 16.7 ms counts the frames it missed.
 */
export async function pageReport(page) {
  const raw = await page.eval(`(() => {
    const b = window.__bench; b.stop();
    const heap = performance.memory ? { used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize } : null;
    return { frames: b.frames, long: b.long, lat: b.lat, slowEvents: b.slowEvents, gaps: b.gaps, bytes: b.bytes, states: b.states, mutations: b.mutations, changedFrames: b.changedFrames, ms: b.stoppedAt - b.startedAt, heap, nodes: document.getElementsByTagName("*").length };
  })()`);
  const frame = 1000 / 60;
  const dropped = raw.frames.reduce((n, d) => n + Math.max(0, Math.round(d / frame) - 1), 0);
  const secs = raw.ms / 1000;
  if (!raw.frames.length) raw.frames = [];
  return {
    seconds: Math.round(secs * 10) / 10,
    frames: raw.frames.length,
    fps: Math.round((raw.frames.length / secs) * 10) / 10,
    droppedFrames: dropped,
    droppedPct: Math.round((dropped / Math.max(1, dropped + raw.frames.length)) * 1000) / 10,
    frameMs: stats(raw.frames),
    longTasks: { count: raw.long.length, totalMs: Math.round(raw.long.reduce((s, x) => s + x, 0)), ...stats(raw.long) },
    inputToFrameMs: stats(raw.lat),
    slowEvents: raw.slowEvents.length,
    statePushes: { count: raw.states, perSecond: Math.round((raw.states / secs) * 10) / 10, gapMs: stats(raw.gaps), bytes: stats(raw.bytes) },
    domMutations: raw.mutations,
    changedFramesPerSecond: Math.round((raw.changedFrames / secs) * 10) / 10,
    domNodes: raw.nodes,
    jsHeapMB: raw.heap ? Math.round(raw.heap.used / 1e5) / 10 : null,
  };
}

/** Start an event-loop delay histogram in the main process (needs the inspector). */
export function mainLagStart(main) {
  return main.eval(`(() => {
    const { monitorEventLoopDelay } = process.getBuiltinModule("node:perf_hooks");
    globalThis.__benchLag?.disable();
    globalThis.__benchLag = monitorEventLoopDelay({ resolution: 10 });
    globalThis.__benchLag.enable();
    globalThis.__benchCpu = process.cpuUsage();
    globalThis.__benchAt = performance.now();
    return true;
  })()`);
}

/** Event-loop delay (ms) since mainLagStart, and the main process's own CPU. */
export function mainLagReport(main) {
  return main.eval(`(() => {
    const h = globalThis.__benchLag; h.disable();
    const ms = (ns) => Math.round(ns / 1e4) / 100;
    const cpu = process.cpuUsage(globalThis.__benchCpu);
    const wall = performance.now() - globalThis.__benchAt;
    return { p50: ms(h.percentile(50)), p99: ms(h.percentile(99)), max: ms(h.max), mean: ms(h.mean), cpuPct: Math.round(((cpu.user + cpu.system) / 1000 / wall) * 1000) / 10, heapMB: Math.round(process.memoryUsage().heapUsed / 1e5) / 10 };
  })()`);
}

/**
 * Memory, sampled `samples` times `every` ms apart; the median of each figure. The figures
 * are named for the OS's own measure (MEMORY): pssMB and rssMB on Linux, privateWorkingSetMB
 * and workingSetMB on Windows, which has no PSS.
 */
export async function steadyMemory(pid, { samples = 3, every = 2_000 } = {}) {
  const seen = [];
  for (let i = 0; i < samples; i++) {
    if (i) await sleep(every);
    seen.push(memory(pid, { exclude: AGENT_CLI }));
  }
  const mb = (b) => Math.round(b / 1e5) / 10;
  const last = seen.at(-1);
  const keys = [MEMORY.primary, MEMORY.secondary];
  return {
    ...Object.fromEntries(keys.map((k) => [`${k}MB`, mb(median(seen.map((s) => s[k])))])),
    processes: last.processes,
    byKind: Object.fromEntries(Object.entries(last.byKind).map(([kind, v]) => [kind, { count: v.count, ...Object.fromEntries(keys.map((k) => [`${k}MB`, mb(v[k])])) }])),
    agentProcessesExcluded: last.excluded,
    ...(last.unmeasured ? { processesWithoutReading: last.unmeasured } : {}),
  };
}

/** CPU of the whole app over `ms`, as % of one core, with the peak memory seen. */
export async function cpuOver(pid, ms, { during = null } = {}) {
  const before = cpuTicks(pid, { exclude: AGENT_CLI });
  const start = Date.now();
  let peak = 0;
  const watch = (async () => {
    while (Date.now() - start < ms) {
      peak = Math.max(peak, memory(pid, { exclude: AGENT_CLI })[MEMORY.primary]);
      await sleep(1_000);
    }
  })();
  await Promise.all([watch, during?.()]);
  const after = cpuTicks(pid, { exclude: AGENT_CLI });
  return { ...cpuPercent(before, after, Date.now() - start), [`peak${MEMORY.primary[0].toUpperCase()}${MEMORY.primary.slice(1)}MB`]: Math.round(peak / 1e5) / 10 };
}

/**
 * The page's main-thread time (wall clock, so throttled stretches count):
 * call once to start, and the function it returns for the time since, in ms.
 */
export async function mainThreadTime(page) {
  await page.send("Performance.enable").catch(() => {});
  const read = async () => Object.fromEntries((await page.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
  const before = await read().catch(() => null);
  return async () => {
    const after = await read().catch(() => null);
    if (!before || !after) return null;
    const ms = (k) => Math.round((after[k] - before[k]) * 1000);
    return { taskMs: ms("TaskDuration"), scriptMs: ms("ScriptDuration"), layoutMs: ms("LayoutDuration"), styleMs: ms("RecalcStyleDuration"), layouts: after.LayoutCount - before.LayoutCount };
  };
}

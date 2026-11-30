/**
 * The run's results as Markdown: one table per area, the raw JSON beside it.
 */
const v = (x, unit = "") => (x === null || x === undefined ? "–" : typeof x === "number" ? `${x}${unit}` : String(x));
const row = (cells) => `| ${cells.join(" | ")} |`;
const table = (head, rows) => [row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");
const dist = (s, unit = " ms") => (s && s.n ? `p50 ${s.p50}${unit} · p95 ${s.p95}${unit} · max ${s.max}${unit}` : "–");

const scrolled = (x) => (x.scrollable === false ? "nothing scrolls (the content is clipped)" : `${x.droppedFrames} main-thread frames missed in ${x.frames}, ${dist(x.frameMs)}`);
const wheeled = (x) => (!x || x.scrollable === false ? "–" : `blank in ${x.blank} of ${x.samples} samples; ${x.scrolled} px in ${x.ms} ms; ${x.droppedFrames} main-thread frames missed in ${x.frames}`);
const busy = (m) => (m ? `${m.taskMs} ms (script ${m.scriptMs}, layout ${m.layoutMs} in ${m.layouts} layouts, style ${m.styleMs})` : "–");

export function markdown(r) {
  const out = [`# Benchmark: ${r.profile}`, "", `${r.startedAt} · ${r.machine.cpus} × ${r.machine.cpu} · ${r.machine.memGB} GB · ${r.machine.os} · Electron ${r.machine.electron}${r.quick ? " · **quick run** (shorter windows)" : ""}`, ""];
  if (r.options.cores || r.options.throttle > 1) out.push(`Throttled: ${r.options.cores ? `${r.options.cores} CPU core(s)` : "all cores"}, renderer CPU ${r.options.throttle}x slower (not in the idle runs, where the throttling's own CPU use would swamp the figure).`, "");
  const lim = r.options.limits;
  if (lim && Object.keys(lim).length) out.push(`Limits: ${[lim.memoryMB ? `memory ${lim.memoryMB} MB (page cache included)` : null, lim.swapMB ? `swap ${lim.swapMB} MB` : null, lim.readMBps ? `disk reads ${lim.readMBps} MB/s` : null, lim.readIops ? `${lim.readIops} reads/s` : null].filter(Boolean).join(", ")}.`, "");
  for (const note of r.options.limitNotes ?? []) out.push(`Not limited: ${note}.`, "");
  if (r.options.repeat > 1) out.push(`Each figure is the median of ${r.options.repeat} rounds, run in a rotating order; ranges are at the end.`, "");
  const s = r.results;

  if (s.startup && !s.startup.error) {
    const t = s.startup;
    const cols = (x) => [v(x.fcpMs, " ms"), v(x.inputMs, " ms"), v(x.timelineMs, " ms"), v(x.mainReadyMs, " ms")];
    const range = (k) => (t.warmSpread?.[k] ? ` (${t.warmSpread[k].min}–${t.warmSpread[k].max})` : "");
    out.push("## Start (from the process starting)", "", table(["", "first contentful paint", "first key taken", "timeline drawn", "main process ready"], [
      ["first run (new profile)", ...cols(t.firstRun)],
      [`cold (page cache ${t.cold.cacheDropped ? "dropped" : "NOT dropped"})`, ...cols(t.cold)],
      [`warm (median of ${t.warm.length}, min–max)`, ...["fcpMs", "inputMs", "timelineMs", "mainReadyMs"].map((k) => `${v(t.warmMedian[k], " ms")}${range(k)}`)],
    ]), "");
    if (t.warm[0]?.window) out.push(`Window: ${t.warm[0].window.join(" × ")} px.`, "");
  }

  const idles = ["idle0", "idle50x5", "busy5"].filter((k) => s[k] && !s[k].error);
  if (idles.length) {
    const label = { idle0: "0 tasks", idle50x5: "45 past + 5 live (waiting)", busy5: "5 live, working (a tool call / 2 s each)" };
    out.push("## Idle and steady state", "", table(["", "PSS sum", "RSS sum", "processes", "CPU (% of a core)", "main loop lag p99", "state pushes / s"], idles.map((k) => [
      label[k], v(s[k].memory.pssMB, " MB"), v(s[k].memory.rssMB, " MB"), v(s[k].memory.processes), v(s[k].cpu.percent, " %"), v(s[k].mainLoopLagMs.p99, " ms"), v(s[k].page.statePushes.perSecond),
    ])), "");
    const k = idles[0];
    out.push(`Memory by process kind (${label[k]}): ${Object.entries(s[k].memory.byKind).map(([n, x]) => `${n} ×${x.count} ${x.pssMB} MB`).join(", ")}.`, "");
    out.push(`CPU by process kind (${label[k]}): ${Object.entries(s[k].cpu.byKind).map(([n, x]) => `${n} ${x} %`).join(", ")}.`, "");
  }

  if (s.stream && !s.stream.error) {
    const x = s.stream;
    out.push(`## Streaming: ${x.rate} messages/s for ${x.seconds} s, workspace open, a key every 250 ms`, "", table(["", ""], [
      ["main-thread frames missed (requestAnimationFrame cadence, not frames shown)", `${v(x.page.droppedFrames)} (${v(x.page.droppedPct, " %")}), ${v(x.page.fps)} main-thread frames/s`],
      ["main-thread frame time", dist(x.page.frameMs)],
      ["main-thread time", busy(x.mainThread)],
      ["frames in which the page changed (the thread drawn)", v(x.page.changedFramesPerSecond, " /s")],
      ["long tasks", `${x.page.longTasks.count}, ${x.page.longTasks.totalMs} ms in all, ${dist(x.page.longTasks)}`],
      ["key to next frame", dist(x.page.inputToFrameMs)],
      ["state pushes", `${x.page.statePushes.count} (${x.page.statePushes.perSecond}/s), gap ${dist(x.page.statePushes.gapMs)}, size ${dist(x.page.statePushes.bytes, " B")}`],
      ["main event-loop delay", `p50 ${x.mainLoopLagMs.p50} ms · p99 ${x.mainLoopLagMs.p99} ms · max ${x.mainLoopLagMs.max} ms; main CPU ${x.mainLoopLagMs.cpuPct} %`],
      ["app CPU" + (r.options.throttle > 1 ? " (inflated: DevTools throttling spends CPU itself)" : ""), `${x.cpu.percent} % of a core (${Object.entries(x.cpu.byKind).map(([n, c]) => `${n} ${c}`).join(", ")})`],
      ["peak PSS", v(x.cpu.peakPssMB, " MB")],
      ["last message shown after the stream", v(x.catchUpMs, typeof x.catchUpMs === "number" ? " ms" : "")],
    ]), "");
  }

  if (s.history && !s.history.error) {
    const h = s.history;
    out.push(`## ${h.tasks} past tasks`, "", table(["", ""], [
      ["timeline shown (start)", v(h.startup.timelineMs, " ms")],
      ["Ctrl K open (key to list)", v(h.ctrlKOpenMs, " ms")],
      ["Ctrl K search (text to matches, incl. 120 ms wait)", v(h.ctrlKSearchMs, " ms")],
      ["Threads page", v(h.threadsMs, " ms")],
      ["state() round trip", `${dist(h.api.stateMs)}, ${h.api.stateMs.bytes} B`],
      ["timeline() round trip", `${dist(h.api.timelineMs)}, ${h.api.timelineMs.bytes} B`],
      ["switcher search round trip", dist(h.api.searchMs)],
      ["main heap", v(h.mainHeapMB, " MB")],
      ["PSS sum", v(h.memory.pssMB, " MB")],
    ]), "");
  }

  if (s.workspace && !s.workspace.error) {
    const w = s.workspace;
    out.push(`## Workspace: a ${w.lines}-line reply and a ${w.diffLines}-line diff`, "", table(["", ""], [
      ["thread shown", v(w.openMs.thread, " ms")],
      ["diff shown", v(w.openMs.diff, " ms")],
      ["long tasks while opening", `${w.open.longTasks.count}, max ${v(w.open.longTasks.max, " ms")}`],
      ["DOM nodes", v(w.open.domNodes)],
      ["page JS heap", v(w.open.jsHeapMB, " MB")],
      ["main heap", v(w.mainHeapMB, " MB")],
      ["scroll the thread, 200 px a frame from script", scrolled(w.threadScroll)],
      ["scroll the diff, 200 px a frame from script (stress: 12,000 px/s on the main thread)", scrolled(w.diffScroll)],
      ["… main-thread time", busy(w.diffScroll?.mainThread)],
      ["wheel the diff, 3,000 px/s", wheeled(w.diffWheel?.slow)],
      ["wheel the diff, 8,000 px/s", wheeled(w.diffWheel?.fast)],
      ["PSS sum", v(w.memory.pssMB, " MB")],
    ]), "");
  }

  if (s.store && !s.store.error) {
    const st = s.store;
    out.push(`## Store (${st.events} events, ${st.tasks} tasks)`, "", table(["", ""], [
      ["append, one at a time", `${st.write.singlePerSecond}/s`],
      ["append, 100 per transaction", `${st.write.batchedPerSecond}/s`],
      ["append, renaming the task each time", `${st.write.renamingPerSecond}/s`],
      ...Object.entries(st.readMs).map(([k, x]) => [k, `${x} ms`]),
      ["journal load (30 days)", `${st.journalLoadMs} ms, ${st.journalEvents} events`],
      ["file", `${st.fileMB} MB`],
    ]), "");
  }

  if (s.size) {
    const b = s.size.renderer;
    out.push("## Size", "");
    if (b && !b.error) {
      out.push(table(["renderer", "files", "raw", "gzip"], ["js", "css", "fonts", "other"].map((k) => [k, v(b[k].files), v(b[k].rawKB, " KB"), v(b[k].gzipKB, " KB")])), "");
      out.push(`Largest scripts: ${b.largestJs.map((x) => `${x.file} ${x.rawKB} KB (${x.gzipKB} KB gzip)`).join(", ")}.`, "");
      if (b.pages) out.push(`Loaded at start, per page: ${Object.entries(b.pages).map(([p, x]) => `${p} ${x.rawKB} KB in ${x.scripts} script(s) (${x.gzipKB} KB gzip)`).join("; ")}.`, "");
    }
    out.push(`Main-process code: ${s.size.main.files} files, ${s.size.main.rawKB} KB.`, "");
    const p = s.size.packaged;
    if (p) {
      if (p.error) out.push(`Packaging: ${p.error}`, "");
      else {
        out.push(`Installed (linux-unpacked): ${p.installedMB} MB; app.asar ${p.asarMB} MB; resources ${p.unpackedResourcesMB} MB.`, "");
        for (const t of ["deb", "AppImage"]) if (p[t]) out.push(`${t}: ${p[t].error ? `failed: ${p[t].error.split("\n").at(-1)}` : `${p[t].MB} MB (${p[t].file})`}`, "");
      }
    }
  }

  if (s.soak && !s.soak.error) {
    const k = s.soak;
    out.push(`## Soak: ${k.minutes} minutes of ordinary work`, "", table(["", ""], [
      ["PSS sum, after warm-up → end (max)", `${v(k.pssMB.first, " MB")} → ${v(k.pssMB.last, " MB")} (${v(k.pssMB.max, " MB")})`],
      ["PSS slope", v(k.slopeMBPerHour.pss, " MB/hour")],
      ["by process kind", Object.entries(k.slopeMBPerHour.byKind).map(([n, x]) => `${n} ${x} MB/h`).join(", ")],
      ["main heap slope", v(k.slopeMBPerHour.mainHeap, " MB/hour")],
      ["turns streamed", v(k.turns)],
    ]), "");
  }

  if (r.ranges) {
    const at = (path) => path.split(".").reduce((x, key) => x?.[key], r.ranges);
    const keys = [
      ["startup.warmMedian.timelineMs", "warm start, timeline drawn (ms)"], ["startup.warmMedian.fcpMs", "warm start, first paint (ms)"], ["startup.warmMedian.inputMs", "warm start, first key (ms)"],
      ["idle0.cpu.percent", "idle, 0 tasks: CPU %"], ["idle0.memory.pssMB", "idle, 0 tasks: PSS MB"], ["idle50x5.cpu.percent", "45 + 5 live: CPU %"], ["idle50x5.memory.pssMB", "45 + 5 live: PSS MB"],
      ["stream.page.droppedPct", "stream: main-thread frames missed %"], ["stream.page.inputToFrameMs.p95", "stream: key to frame p95 (ms)"], ["stream.page.longTasks.totalMs", "stream: long tasks total (ms)"],
      ["history.api.stateMs.p50", "2k tasks: state() p50 (ms)"], ["workspace.openMs.thread", "workspace: thread shown (ms)"], ["workspace.openMs.diff", "workspace: diff shown (ms)"],
      ["workspace.diffScroll.droppedFrames", "workspace: diff stress scroll, frames missed"], ["workspace.diffWheel.slow.blank", "workspace: diff wheel 3,000 px/s, blank samples"], ["workspace.diffWheel.fast.blank", "workspace: diff wheel 8,000 px/s, blank samples"],
    ].filter(([p]) => Array.isArray(at(p)));
    if (keys.length) out.push(`## Ranges over ${r.options.repeat} rounds (min–max)`, "", table(["", "min", "max"], keys.map(([p, label]) => [label, ...at(p)])), "");
  }

  const failed = Object.entries(s).filter(([, x]) => x?.error);
  if (failed.length) out.push("## Did not finish", "", ...failed.map(([k, x]) => `- ${k}: ${x.error}`), "");
  return out.join("\n");
}

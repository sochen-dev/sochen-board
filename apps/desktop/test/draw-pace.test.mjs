import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_GAP_MS, SLOW_MS, drawPacer, nextGap } from "../shared/draw-pace.mjs";

const HZ60 = 1000 / 60;

/**
 * A page in miniature: a clock that runs on while a callback works, frames
 * on 60 Hz boundaries once the page is free, and timers. Drawing costs
 * `cost` ms of the page's time.
 */
function page({ cost, vsync = HZ60 }) {
  let now = 0;
  let ids = 0;
  let hidden = false;
  const events = []; // { t, f, id }
  let frames = []; // { id, f }
  let tick = null;
  const at = (t, f) => {
    const e = { t, f, id: ++ids };
    events.push(e);
    events.sort((a, b) => a.t - b.t || a.id - b.id);
    return e;
  };
  const nextVsync = () => (Math.floor(now / vsync) + 1) * vsync;
  // A frame's time is its place on the display's beat, even when the page gets to it late.
  const runFrame = (time) => {
    tick = null;
    if (hidden) return;
    const due = frames;
    frames = [];
    for (const x of due) x.f(time);
    if (frames.length && !tick) tick = at(nextVsync(), runFrame);
  };
  const env = {
    now: () => now,
    frame(f) {
      const id = ++ids;
      frames.push({ id, f });
      if (!tick && !hidden) tick = at(nextVsync(), runFrame);
      return id;
    },
    cancelFrame(id) {
      frames = frames.filter((x) => x.id !== id);
    },
    later(f, ms) {
      return at(now + ms, f).id;
    },
    cancelLater(id) {
      const i = events.findIndex((e) => e.id === id);
      if (i >= 0) events.splice(i, 1);
    },
    hidden: () => hidden,
  };
  return {
    env,
    get now() {
      return now;
    },
    work: (ms) => (now += ms),
    cost,
    at,
    setHidden(h) {
      hidden = h;
      if (!h && frames.length && !tick) tick = at(nextVsync(), runFrame);
    },
    /** Run every event up to `until`. */
    run(until) {
      while (events.length && events[0].t <= until) {
        const e = events.shift();
        now = Math.max(now, e.t);
        e.f(e.t);
      }
      now = Math.max(now, until);
    },
    pending: () => events.length + frames.length,
  };
}

/** `rate` changes a second for `ms`, drawn through the pacer; what was drawn, and when. */
function stream(p, { rate = 200, ms = 3000 } = {}) {
  let current = 0;
  const drawn = [];
  const pacer = drawPacer(() => {
    drawn.push({ seq: current, at: p.now });
    p.work(p.cost);
  }, p.env);
  const every = 1000 / rate;
  for (let k = 1; k * every <= ms; k++)
    p.at(k * every, () => {
      current = k;
      pacer.changed();
    });
  return { pacer, drawn, last: () => current };
}

test("a gap is left only after slow draws, moves toward twice their time and is bounded", () => {
  assert.equal(nextGap(0, 33), 0);
  assert.equal(nextGap(0, SLOW_MS), 0);
  let g = 0;
  for (let i = 0; i < 50; i++) g = nextGap(g, 100);
  assert.ok(Math.abs(g - 200) < 1, `settles near twice the draw time: ${g}`);
  for (let i = 0; i < 50; i++) g = nextGap(g, 900);
  assert.ok(g <= MAX_GAP_MS && g > MAX_GAP_MS - 1, `capped: ${g}`);
  for (let i = 0; i < 20; i++) g = nextGap(g, 20);
  assert.equal(g, 0, "back to none once draws are quick");
  assert.equal(nextGap(50, 5000), 50, "a stall (the machine slept) is not counted");
  assert.equal(nextGap(50, Number.NaN), 50);
});

test("a machine that keeps up draws once a frame, with no gap, and draws the last change", () => {
  const p = page({ cost: 2 });
  const s = stream(p, { ms: 3000 });
  p.run(4000);
  assert.equal(s.pacer.gap, 0);
  assert.equal(s.drawn.at(-1).seq, s.last(), "the end of the stream is drawn");
  // 3 s at 60 Hz is 180 frames; the stream is drawn in nearly every one.
  assert.ok(s.drawn.length >= 170 && s.drawn.length <= 182, `${s.drawn.length} draws`);
  const intervals = s.drawn.slice(1).map((d, i) => d.at - s.drawn[i].at);
  assert.ok(Math.max(...intervals) < 2 * HZ60, "never more than a frame apart while it streams");
  for (let i = 1; i < s.drawn.length; i++) assert.ok(s.drawn[i].seq > s.drawn[i - 1].seq, "in order, never the same twice");
  assert.equal(p.pending(), 0, "nothing left waiting");
});

test("a slow machine draws less often, in order, within the bound, and still draws the last change", () => {
  const p = page({ cost: 70 });
  const s = stream(p, { ms: 5000 });
  let maxGap = 0;
  for (let t = 0; t <= 5000; t += 50) {
    p.run(t);
    maxGap = Math.max(maxGap, s.pacer.gap);
  }
  p.run(7000);
  assert.ok(maxGap > 100 && maxGap <= MAX_GAP_MS, `gap ${maxGap}`);
  assert.equal(s.drawn.at(-1).seq, s.last(), "the end of the stream is drawn");
  for (let i = 1; i < s.drawn.length; i++) assert.ok(s.drawn[i].seq > s.drawn[i - 1].seq, "in order");
  // Once a frame would be 5000 / (70 ms + a frame) ≈ 57 draws; with the gap it is far fewer.
  assert.ok(s.drawn.length < 40, `${s.drawn.length} draws`);
  const intervals = s.drawn.slice(1).map((d, i) => d.at - s.drawn[i].at);
  assert.ok(Math.max(...intervals) <= MAX_GAP_MS + p.cost + 3 * HZ60, `longest wait ${Math.max(...intervals)} ms`);
  assert.equal(p.pending(), 0);
});

test("hiding the page resets the gap; a change made while hidden is drawn when it shows", () => {
  const p = page({ cost: 70 });
  const s = stream(p, { ms: 2000 });
  p.run(2000);
  assert.ok(s.pacer.gap > 0);
  p.setHidden(true);
  s.pacer.visibility();
  assert.equal(s.pacer.gap, 0);
  p.cost = 2; // quick draws from here on
  const current = s.last();
  const before = s.drawn.length;
  p.at(p.now + 10, () => s.pacer.changed());
  p.run(p.now + 5000);
  assert.equal(s.drawn.length, before, "no frames while hidden");
  p.setHidden(false);
  s.pacer.visibility();
  p.run(p.now + 1000);
  assert.equal(s.drawn.length, before + 1, "drawn once it shows");
  assert.equal(s.drawn.at(-1).seq, current);
  assert.equal(s.pacer.gap, 0, "nothing measured across the hidden time");
});

test("stop cancels a pending draw", () => {
  const p = page({ cost: 2 });
  let n = 0;
  const pacer = drawPacer(() => n++, p.env);
  pacer.changed();
  pacer.stop();
  pacer.changed();
  p.run(1000);
  assert.equal(n, 0);
  assert.equal(p.pending(), 0);
});

test("a draw timed across the page being hidden is not counted as slow", () => {
  const p = page({ cost: 2 });
  let n = 0;
  const pacer = drawPacer(() => {
    n++;
    p.work(p.cost);
  }, p.env);
  pacer.changed();
  p.run(HZ60 + 1); // drawn; its timing waits for two more frames
  assert.equal(n, 1);
  p.setHidden(true);
  pacer.visibility();
  p.run(p.now + 300); // hidden for less than a stall, more than a slow draw
  p.setHidden(false);
  pacer.visibility();
  p.run(p.now + 200);
  assert.equal(pacer.gap, 0);
});

test("a machine that keeps up on a 48 Hz display still draws once a frame", () => {
  const p = page({ cost: 2, vsync: 1000 / 48 });
  const s = stream(p, { ms: 3000 });
  let maxGap = 0;
  for (let t = 0; t <= 3000; t += 20) {
    p.run(t);
    maxGap = Math.max(maxGap, s.pacer.gap);
  }
  p.run(4000);
  assert.equal(maxGap, 0);
  assert.ok(s.drawn.length >= 136 && s.drawn.length <= 146, `${s.drawn.length} draws in 3 s at 48 Hz`);
  assert.equal(s.drawn.at(-1).seq, s.last());
});

test("a slow machine on a 48 Hz display is still paced", () => {
  const p = page({ cost: 70, vsync: 1000 / 48 });
  const s = stream(p, { ms: 5000 });
  let maxGap = 0;
  for (let t = 0; t <= 5000; t += 50) {
    p.run(t);
    maxGap = Math.max(maxGap, s.pacer.gap);
  }
  p.run(7000);
  assert.ok(maxGap > 100 && maxGap <= MAX_GAP_MS, `gap ${maxGap}`);
  assert.equal(s.drawn.at(-1).seq, s.last());
});

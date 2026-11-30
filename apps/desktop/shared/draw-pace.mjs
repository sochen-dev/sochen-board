/**
 * When to draw a thread that changes faster than the page can draw it.
 *
 * A change asks for a draw on the next frame, and changes that come before
 * it share it: the page is drawn at most once a frame. Each draw is timed
 * to the second frame after it: two frames (33 ms at 60 Hz) on a machine
 * that keeps up. While draws take longer than that and SLOW_MS, a gap is
 * left between them that moves toward twice their time, never over
 * MAX_GAP_MS; it goes back to none as draws get quick again. A machine that
 * keeps up never waits more than a frame, whatever the display's rate: the
 * frame interval is measured on frames with nothing to draw.
 *
 * Every draw shows whatever is newest, and after a change one draw is always
 * pending (a frame, or a timer that asks for one), so nothing is lost or put
 * out of order and the last change is always drawn.
 */
export const SLOW_MS = 40;
export const MAX_GAP_MS = 250;
/** A frame this late was not the draw's doing (the machine slept, the window was covered): it is not counted. */
const STALL_MS = 1000;

/**
 * The gap after a draw that took `took` ms to the second frame after it,
 * given the gap before it; a draw is slow past `slow` ms (SLOW_MS at 60 Hz).
 */
export function nextGap(gap, took, slow = SLOW_MS) {
  if (!(took >= 0) || took > STALL_MS) return gap;
  const want = took <= slow ? 0 : Math.min(MAX_GAP_MS, took * 2);
  const next = gap * 0.7 + want * 0.3;
  return next < 8 ? 0 : next;
}

/**
 * `draw` is called for changes, paced as above. `env` is the page's clock and
 * timers: { now, frame, cancelFrame, later, cancelLater, hidden }, as
 * performance.now, requestAnimationFrame (its callback is given the frame's
 * time), setTimeout and document.hidden.
 */
export function drawPacer(draw, env) {
  let frame = 0;
  let timer = 0;
  let gap = 0;
  let last = -Infinity;
  let probing = false;
  let epoch = 0;
  let stopped = false;
  // The display's frame interval: the shortest seen between two frames. Frame times are on the
  // display's beat, so a pair with a busy frame between is a whole number of intervals; frames
  // with nothing to draw (while a gap is waited out) give the interval itself. Taken as no
  // longer than a 30 Hz display's, so a sample spoilt by busy frames cannot stop the pacing.
  let interval = Infinity;
  const seen = (a, b) => {
    if (b > a) interval = Math.min(interval, b - a);
  };
  let sampling = false;
  const sample = () => {
    if (sampling || stopped) return;
    sampling = true;
    env.frame((a) =>
      env.frame((b) => {
        sampling = false;
        seen(a, b);
      }),
    );
  };
  const slow = () => Math.max(SLOW_MS, 2 * (interval === Infinity ? 1000 / 60 : Math.min(interval, 1000 / 30)) + 8);

  const run = () => {
    frame = 0;
    if (stopped) return;
    last = env.now();
    draw();
    if (probing || env.hidden()) return;
    probing = true;
    const t0 = last;
    const e = epoch;
    env.frame((a) =>
      env.frame((b) => {
        if (e !== epoch || stopped) return;
        probing = false;
        seen(a, b);
        gap = nextGap(gap, env.now() - t0, slow());
      }),
    );
  };

  sample();
  return {
    /** Something to draw: on the next frame, or after the gap once the last draw is that far back. */
    changed() {
      if (stopped || frame || timer) return;
      const wait = gap ? last + gap - env.now() : 0;
      if (wait > 4) {
        sample(); // the frames while it waits have nothing to draw
        timer = env.later(() => {
          timer = 0;
          if (!stopped) frame = env.frame(run);
        }, wait);
      } else frame = env.frame(run);
    },
    /** The page was hidden or shown: frames stop meanwhile, so a draw timed across it measured nothing. */
    visibility() {
      epoch++;
      probing = false;
      gap = 0;
    },
    stop() {
      stopped = true;
      if (frame) env.cancelFrame(frame);
      if (timer) env.cancelLater(timer);
      frame = timer = 0;
    },
    get gap() {
      return gap;
    },
  };
}

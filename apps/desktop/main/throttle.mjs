/**
 * Run a function at most once per `wait` ms, first right away (on the next
 * turn of the event loop, so one burst of calls in the same tick is one
 * run) and then once more at the end of a burst: leading and trailing.
 * Under a steady stream of calls it runs every `wait` ms, never only in
 * the gaps (a plain debounce waits for a quiet moment that may never
 * come), and the last call is never lost.
 *
 * `timers` and `now` are parameters so tests can drive time themselves.
 */
export function throttle(fn, { wait, timers = globalThis, now = () => performance.now() } = {}) {
  let last = -Infinity; // when fn last ran
  let timer = null;

  const run = () => {
    timer = null;
    last = now();
    fn();
  };

  return {
    /** Ask for a run: at once if the last was `wait` ago or more, else at the end of the wait. */
    call() {
      if (timer) return;
      timer = timers.setTimeout(run, Math.max(0, last + wait - now()));
    },
    /** Run now if a run is waiting. */
    flush() {
      if (!timer) return;
      timers.clearTimeout(timer);
      run();
    },
    cancel() {
      if (timer) timers.clearTimeout(timer);
      timer = null;
    },
    get pending() {
      return timer !== null;
    },
  };
}

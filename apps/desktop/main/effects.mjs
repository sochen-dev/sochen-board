/**
 * What the app does outside its windows when the work changes: Slack posts
 * for Needs you and finished runs, the tray icon, and the list teammates
 * see. They run on their own change signal, never on the timer that sends
 * the windows their state, so how often a window is sent anything (or
 * whether any window is open at all) never changes what is posted, shown
 * or shared.
 *
 * `view()` is the whole picture these need, unbounded: a window may be
 * sent only the top of Needs you, but every item reaches the sinks. Each
 * sink keeps its own "only once" (Slack's deliveries in the store, the
 * team's last-sent list), so a run that repeats an item posts nothing new.
 */
import { throttle } from "./throttle.mjs";

/**
 * @param {object} o
 * @param {() => object} o.view          the picture the sinks need
 * @param {Record<string, (view: object) => unknown>} o.sinks  each may return a promise
 * @param {number} [o.wait]              at most one run per this many ms
 * @param {(line: string) => void} [o.log]
 */
export function createEffects({ view, sinks, wait = 250, log = () => {}, timers, now }) {
  const pending = new Set();
  const run = () => {
    let v;
    try {
      v = view();
    } catch (err) {
      log(`effects: ${err.message}`);
      return;
    }
    for (const [name, sink] of Object.entries(sinks)) {
      try {
        const out = sink(v);
        if (out && typeof out.then === "function") {
          const p = Promise.resolve(out).catch((err) => log(`${name}: ${err.message}`)).finally(() => pending.delete(p));
          pending.add(p);
        }
      } catch (err) {
        log(`${name}: ${err.message}`);
      }
    }
  };
  const t = throttle(run, { wait, timers, now });
  return {
    /** Something the sinks may care about changed. */
    changed: () => t.call(),
    /** Run now if a run is waiting, and wait for what the sinks started. */
    async flush() {
      t.flush();
      while (pending.size) await Promise.all([...pending]);
    },
    stop: () => t.cancel(),
  };
}

/**
 * Time, injectable. The orchestrator reads the time and sets timers only
 * through a clock, so tests can run hours of watchdogs, budgets, back-off
 * and staggered wake-ups in milliseconds, in a fixed order.
 */

/** The real clock. Its timers never keep the process alive on their own. */
export const systemClock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer),
};

/** A clock that moves only when told to. */
export class ManualClock {
  constructor(start = Date.parse("2026-11-01T09:00:00Z")) {
    this.t = start;
    this.timers = new Map();
    this.seq = 0;
  }

  now() {
    return this.t;
  }

  setTimeout(fn, ms) {
    const id = ++this.seq;
    this.timers.set(id, { at: this.t + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(id) {
    this.timers.delete(id);
  }

  /** Move time forward by `ms`, firing every timer that falls due, earliest first. */
  advance(ms) {
    const end = this.t + ms;
    for (;;) {
      let due = null;
      for (const [id, timer] of this.timers) {
        if (timer.at <= end && (!due || timer.at < due.timer.at)) due = { id, timer };
      }
      if (!due) break;
      this.timers.delete(due.id);
      this.t = Math.max(this.t, due.timer.at);
      due.timer.fn();
    }
    this.t = end;
  }
}

export const iso = (ms) => new Date(ms).toISOString();

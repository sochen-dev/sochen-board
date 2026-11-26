/**
 * Keep the computer from suspending while workflow runs are working, and
 * only then. A run waiting on you, or on a timer, holds nothing.
 *
 * Electron's powerSaveBlocker with 'prevent-app-suspension': the system
 * stays awake, the screen may still turn off. The blocker is taken once,
 * and let go after a minute with nothing working, so the moment between
 * one step and the next does not drop it and take it again.
 */
export function createKeepAwake(blocker, { graceMs = 60_000, timers = globalThis, log = () => {} } = {}) {
  let id = null;
  let releasing = null;
  const release = () => {
    releasing = null;
    if (id === null) return;
    if (blocker.isStarted(id)) blocker.stop(id);
    id = null;
    log("letting the computer sleep again");
  };
  return {
    /** Hold the blocker while `active`; let it go once inactive for the grace period. Returns whether it is held. */
    sync(active) {
      if (active) {
        if (releasing !== null) timers.clearTimeout(releasing);
        releasing = null;
        if (id === null || !blocker.isStarted(id)) {
          id = blocker.start("prevent-app-suspension");
          log("keeping the computer awake while workflow runs work");
        }
      } else if (id !== null && releasing === null) {
        releasing = timers.setTimeout(release, graceMs);
        releasing?.unref?.();
      }
      return id !== null;
    },
    /** Let go now (the app is quitting). */
    release() {
      if (releasing !== null) timers.clearTimeout(releasing);
      release();
    },
    get holding() {
      return id !== null;
    },
  };
}

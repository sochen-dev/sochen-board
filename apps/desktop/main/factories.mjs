/**
 * Factories in the app: the orchestrator's Factories over the person's
 * repos, read from each repo's `.sochen/factory.yaml`, fed by the
 * integrations they connected, and passed over on a timer.
 *
 * What the window shows is built here and kept until something changes,
 * so a busy board does not recompute every factory on every frame. The
 * factory's own logic, its intake, limits and measurements are in
 * @sochen/orchestrator; this module only wires them to the app.
 */
import { Factories, formatError, writeFactory } from "@sochen/orchestrator";

const PASS_MS = 30_000;
const RELOAD_MS = 5 * 60_000;

/**
 * The issues tasks are working on now, from the store: each live task's
 * "started" event names its source when it came from an issue.
 */
export function liveSources(store, liveIds) {
  const ids = [...liveIds];
  if (!ids.length) return [];
  return store.sql(
    `SELECT json_extract(payload, '$.source.service') AS service, json_extract(payload, '$.source.ref') AS ref FROM events
     WHERE kind = 'started' AND task_id IN (SELECT value FROM json_each(?)) AND json_extract(payload, '$.source.ref') IS NOT NULL`,
  ).all(JSON.stringify(ids)).map((r) => ({ service: r.service, ref: r.ref }));
}

/**
 * @param {object} o
 * @param {import("@sochen/orchestrator").Orchestrator} o.orchestrator
 * @param {{ factorySources(): object, factorySignals(): object } | null} o.integrations
 * @param {() => string[]} o.repos  the repos the person added
 * @param {() => string[]} o.liveTaskIds  ids of tasks running now, outside workflows
 * @param {() => void} [o.onChange]
 */
export function createFactoryHost({ orchestrator, integrations, repos, liveTaskIds, onChange = () => {}, log = () => {}, timers = { setInterval, clearInterval } }) {
  const factories = new Factories({
    orchestrator,
    sources: integrations?.factorySources() ?? null,
    signals: integrations?.factorySignals() ?? null,
    openTasks: () => liveSources(orchestrator.store, liveTaskIds()),
    log,
  });
  const errors = new Map(); // repo → its factory file's mistakes, formatted
  let view = null;
  let soon = null;
  const changed = () => {
    view = null;
    onChange();
  };
  factories.on("change", changed);

  async function loadAll() {
    for (const repo of repos()) {
      try {
        const loaded = await factories.load(repo);
        if (loaded.errors.length) errors.set(repo, loaded.errors.map(formatError));
        else errors.delete(repo);
      } catch (err) {
        errors.set(repo, [String(err?.message ?? err)]);
      }
    }
    changed();
  }

  const pass = (options) => factories.pass(options).catch((err) => log(`factories: ${err.message}`));
  let passTimer = null;
  let reloadTimer = null;

  return {
    factories,
    async start() {
      await loadAll();
      pass();
      passTimer = timers.setInterval(() => pass(), PASS_MS);
      reloadTimer = timers.setInterval(() => loadAll().then(() => pass()), RELOAD_MS);
      passTimer?.unref?.();
      reloadTimer?.unref?.();
    },
    stop() {
      timers.clearInterval(passTimer);
      timers.clearInterval(reloadTimer);
      clearTimeout(soon);
    },
    /** A run moved: look again shortly, so an item follows its run without waiting for the timer. */
    nudge() {
      view = null;
      if (soon) return;
      soon = setTimeout(() => {
        soon = null;
        pass();
      }, 1_500);
      soon.unref?.();
    },
    /** Every loaded factory as the window shows it, and each repo's file mistakes. */
    view() {
      if (!view) {
        let list = [];
        try {
          list = factories.list();
        } catch (err) {
          log(`factories: ${err.message}`);
        }
        view = { factories: list, errors: Object.fromEntries(errors) };
      }
      return view;
    },
    reload: loadAll,
    check: () => pass({ force: true }),
    async create(repo, spec) {
      if (!repos().includes(repo)) throw new Error("add the repo first");
      const { file } = await writeFactory(repo, spec, { agents: orchestrator.agents });
      await loadAll();
      pass();
      return { file };
    },
  };
}

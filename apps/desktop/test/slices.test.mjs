import { test } from "node:test";
import assert from "node:assert/strict";
import { SLICES, SliceHub, VIEWS, splitState, viewSlices } from "../main/slices.mjs";

const state = (over = {}) => ({
  sessions: [{ id: "a", status: "working", activity: { text: "reading" } }],
  needs: [], counts: { needs: 0, working: 1 }, digest: [],
  today: {}, usage: { turns: 0 }, away: null, sinceLeft: null,
  settings: { theme: "system" }, hooks: {}, context: null, updates: null, me: { name: "Ann" }, passkeys: 0, platform: "linux", appVersion: "0.1.0", loginItem: { supported: true, reason: null }, git: { installed: true, version: "2.47.1" }, agents: [], editors: [],
  runs: [], factories: { factories: [], errors: {} },
  history: [], repos: [],
  team: null, conflicts: {}, teamShare: { repos: [], preview: [] },
  inbox: null,
  ci: { tasks: {} },
  window: { maximized: false },
  limits: { agents: [], at: "2026-12-03T10:00:00.000Z", meter: [] },
  ...over,
});

test("every field of the state is in exactly one slice, and views name real slices", () => {
  const fields = Object.values(SLICES).flat();
  assert.equal(new Set(fields).size, fields.length);
  assert.deepEqual([...fields].sort(), Object.keys(state()).sort());
  for (const names of Object.values(VIEWS)) for (const n of names) assert.ok(SLICES[n], n);
  assert.deepEqual(viewSlices("nonsense"), VIEWS.full);
});

test("a window is sent all it draws once, then only the slices that changed", () => {
  const hub = new SliceHub();
  hub.subscribe(1, VIEWS.full);
  hub.update(splitState(state()));
  assert.deepEqual(Object.keys(hub.take(1)).sort(), Object.keys(state()).sort());
  // Nothing changed: nothing to send, however often it is asked.
  hub.update(splitState(state()));
  assert.equal(hub.take(1), null);
  // A streaming agent changes its session only.
  hub.update(splitState(state({ sessions: [{ id: "a", status: "working", activity: { text: "editing" } }] })));
  assert.deepEqual(Object.keys(hub.take(1)), ["sessions"]);
  // A setting changes: the settings slice, whole.
  hub.update(splitState(state({ sessions: [{ id: "a", status: "working", activity: { text: "editing" } }], settings: { theme: "dark" } })));
  assert.deepEqual(Object.keys(hub.take(1)).sort(), SLICES.settings.slice().sort());
});

test("the pill hears nothing of what it does not draw; a hidden window catches up in one message", () => {
  const hub = new SliceHub();
  hub.subscribe("full", VIEWS.full);
  hub.subscribe("pill", VIEWS.pill);
  assert.deepEqual(hub.wanted(["pill"]).sort(), VIEWS.pill.slice().sort());
  hub.update(splitState(state()));
  hub.take("full");
  hub.take("pill");
  hub.update(splitState(state({ history: [{ id: "old" }], repos: [{ path: "/r" }] })));
  assert.deepEqual(Object.keys(hub.take("full")).sort(), ["history", "repos"]);
  assert.equal(hub.take("pill"), null);
  // Several changes while the pill was not sent anything: one message with the latest.
  hub.update(splitState(state({ counts: { needs: 1, working: 1 } })));
  hub.update(splitState(state({ counts: { needs: 2, working: 0 } })));
  assert.deepEqual(hub.take("pill"), { needs: [], counts: { needs: 2, working: 0 }, digest: [] });
});

test("a window that subscribes again (a reload) is sent everything again; a forgotten one nothing", () => {
  const hub = new SliceHub();
  hub.subscribe(7, VIEWS.panel);
  hub.update(splitState(state()));
  assert.ok(hub.take(7));
  assert.equal(hub.take(7), null);
  hub.subscribe(7, VIEWS.panel);
  assert.deepEqual(Object.keys(hub.take(7)).sort(), VIEWS.panel.flatMap((n) => SLICES[n]).sort());
  hub.forget(7);
  assert.equal(hub.take(7), null);
  assert.equal(hub.subscribed(7), null);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { assess } from "../../../scripts/electron-watch.mjs";

const versions = ["43.9.0", "44.7.2", "44.8.0", "44.8.1-beta.1", "44.9.3", "45.1.0", "46.0.0", "47.0.0"];

test("a newer release in the same major line opens one 'is out' issue; newer majors do not", () => {
  const r = assess({ pinned: "44.7.2", versions });
  assert.equal(r.newest, "44.9.3");
  assert.deepEqual(r.issues.map((i) => i.title), ["Electron 44.9.3 is out", "Electron 44.x is no longer supported"]);
  assert.equal(r.supported, false, "47 is newest, so only 45 to 47 are supported");
});

test("pinned at the newest of a supported line: nothing to say", () => {
  const r = assess({ pinned: "46.0.0", versions });
  assert.equal(r.supported, true);
  assert.deepEqual(r.issues, []);
});

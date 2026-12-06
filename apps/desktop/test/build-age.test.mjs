import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAgeDays, builtAt } from "../main/build-age.mjs";
import { stamp } from "../scripts/before-pack.mjs";

const read = (at) => () => JSON.stringify({ builtAt: at });
const now = Date.parse("2026-12-06T12:00:00Z");

test("the build's age comes from its stamp, in whole days, with no network", () => {
  assert.equal(buildAgeDays({ now, read: read("2026-12-06T00:00:00Z") }), 0);
  assert.equal(buildAgeDays({ now, read: read("2026-10-07T00:00:00Z") }), 60);
  assert.equal(buildAgeDays({ now, read: read("2027-01-01T00:00:00Z") }), 0, "a clock set back is never negative");
});

test("no stamp, or a broken one, means no age (a run from source)", () => {
  assert.equal(buildAgeDays({ now, read: () => { throw new Error("ENOENT"); } }), null);
  assert.equal(buildAgeDays({ now, read: () => "not json" }), null);
  assert.equal(buildAgeDays({ now, read: read("yesterday-ish") }), null);
  assert.equal(builtAt(read("2026-12-01T00:00:00Z")), "2026-12-01T00:00:00.000Z");
});

test("the packaging stamp honours SOURCE_DATE_EPOCH", () => {
  assert.equal(stamp({ SOURCE_DATE_EPOCH: "1767225600" }, 0).builtAt, "2026-01-01T00:00:00.000Z");
  assert.equal(stamp({}, now).builtAt, "2026-12-06T12:00:00.000Z");
});

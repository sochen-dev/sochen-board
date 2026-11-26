/**
 * The icon files come from the mark's geometry: valid PNG and ICO, and
 * every tray state differs in shape, not only colour.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { renderMark } from "../main/mark.mjs";
import { trayPixels } from "../main/tray-icon.mjs";
import { encodeIco, encodePng } from "../scripts/icons.mjs";

test("a PNG carries its size, RGBA and the pixels it was given", () => {
  const rgba = renderMark("app", { size: 16 });
  const png = encodePng(rgba, 16);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.readUInt32BE(16), 16);
  assert.equal(png[25], 6, "RGBA");
  const idat = png.indexOf("IDAT");
  const rows = inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)));
  assert.equal(rows.length, 16 * (16 * 4 + 1));
  assert.deepEqual(rows.subarray(1 + 8 * 4, 1 + 9 * 4), rgba.subarray(8 * 4, 9 * 4));
});

test("an ICO lists every size, 256 as PNG", () => {
  const ico = encodeIco([16, 256].map((size) => ({ size, rgba: renderMark("app", { size }) })));
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 2);
  assert.equal(ico[6], 16);
  assert.equal(ico[22], 0, "256 is written as 0");
  const second = ico.readUInt32LE(22 + 12);
  assert.equal(ico.subarray(second + 1, second + 4).toString("ascii"), "PNG");
});

test("the app mark is opaque at its centre and clear at its corners", () => {
  const size = 64;
  const px = renderMark("app", { size });
  const alpha = (x, y) => px[(y * size + x) * 4 + 3];
  assert.equal(alpha(32, 32), 255);
  assert.equal(alpha(0, 0), 0);
});

test("each tray state has its own shape, and follows the taskbar's ink", () => {
  const shape = (state) => {
    const px = trayPixels(state, { size: 32, dark: true });
    return [...Array(32 * 32).keys()].map((i) => (px[i * 4 + 3] > 127 ? 1 : 0)).join("");
  };
  const shapes = ["quiet", "working", "needs", "red", "paused"].map(shape);
  assert.equal(new Set(shapes).size, 5);
  const dark = trayPixels("quiet", { size: 16, dark: true });
  const light = trayPixels("quiet", { size: 16, dark: false });
  const lit = (px) => [...Array(256).keys()].find((i) => px[i * 4 + 3] === 255);
  const i = lit(dark);
  assert.ok(dark[i * 4] > 200 && light[i * 4] < 60, "light ink on a dark taskbar, dark ink on a light one");
});

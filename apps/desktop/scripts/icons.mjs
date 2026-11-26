/**
 * Write the Sochen Board icon files from the mark's own geometry
 * (main/mark.mjs): no image library, no network.
 *
 *   build/icon.svg               the mark, scalable
 *   build/icon.png               512 px, for Linux packages
 *   build/icons/<n>x<n>.png      16 to 512 px, for Linux desktop entries
 *   build/icon.ico               16 to 256 px, for Windows and its installer
 *   assets/icon.png              256 px, the window and notification icon
 *
 * Run with `pnpm --filter desktop icons` after changing the mark, and
 * commit what it writes.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { deflateSync, crc32 } from "node:zlib";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { markSvg, renderMark } from "../main/mark.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** RGBA pixels as a PNG: one IDAT, filter 0 on every row. */
export function encodePng(rgba, size) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A 32-bit DIB for an ICO entry: bottom-up BGRA, then an empty AND mask. */
function dib(rgba, size) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8); // colour plus mask
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const from = ((size - 1 - y) * size + x) * 4;
      const to = (y * size + x) * 4;
      pixels[to] = rgba[from + 2];
      pixels[to + 1] = rgba[from + 1];
      pixels[to + 2] = rgba[from];
      pixels[to + 3] = rgba[from + 3];
    }
  }
  const mask = Buffer.alloc(Math.ceil(size / 32) * 4 * size);
  return Buffer.concat([header, pixels, mask]);
}

/** An ICO with one entry per size: DIBs below 256, PNG at 256. */
export function encodeIco(images) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  const datas = images.map(({ size, rgba }) => (size >= 256 ? encodePng(rgba, size) : dib(rgba, size)));
  let offset = 6 + 16 * images.length;
  const entries = images.map(({ size }, i) => {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size;
    e[1] = size >= 256 ? 0 : size;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(datas[i].length, 8);
    e.writeUInt32LE(offset, 12);
    offset += datas[i].length;
    return e;
  });
  return Buffer.concat([head, ...entries, ...datas]);
}

async function main() {
  const build = join(ROOT, "build");
  await mkdir(join(build, "icons"), { recursive: true });
  await mkdir(join(ROOT, "assets"), { recursive: true });
  const art = new Map();
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) art.set(size, renderMark("app", { size }));
  await writeFile(join(build, "icon.svg"), markSvg());
  await writeFile(join(build, "icon.png"), encodePng(art.get(512), 512));
  for (const [size, rgba] of art) await writeFile(join(build, "icons", `${size}x${size}.png`), encodePng(rgba, size));
  await writeFile(join(build, "icon.ico"), encodeIco([16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, rgba: art.get(size) }))));
  await writeFile(join(ROOT, "assets", "icon.png"), encodePng(art.get(256), 256));
  console.log("wrote build/icon.svg, build/icon.png, build/icons/, build/icon.ico and assets/icon.png");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();

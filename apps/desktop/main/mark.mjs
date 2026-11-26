/**
 * The Sochen Board mark: three lanes of work and the "now" line, the
 * timeline the app opens on, drawn on a 32-unit grid.
 *
 * One geometry serves every size. The installer and window icons put it
 * on a warm dark tile; the tray draws the bare glyph in the taskbar's own
 * ink, with one status mark sitting on top of the now line: a gold dot
 * when something needs you, a ring while agents work, a coral triangle
 * when tests are red, a slash when notifications are paused. Every state
 * differs in shape, not only colour.
 *
 * Shapes are signed-distance functions, so the pixels are anti-aliased
 * exactly at any size without a rasteriser library; scripts/icons.mjs
 * writes the SVG, PNG and ICO files from the same shapes.
 */

export const LANES = [
  { a: [3, 8], b: [17, 8] },
  { a: [9, 16], b: [23, 16] },
  { a: [3, 24], b: [13, 24] },
];
// Radii and centres land on whole pixels at 16 and 32 px, so the tray stays crisp.
export const LANE_R = 2;
export const NOW = { a: [28, 3], b: [28, 29], r: 2 };
export const BADGE = { c: [26.5, 6], r: 5.5 };

export const TILE = { radius: 7, glyphScale: 0.6 };
/** Small icons give the glyph more of the tile, so it still reads. */
export const glyphScaleFor = (size) => (size <= 32 ? 0.72 : TILE.glyphScale);
export const COLORS = {
  tile: "#1F1B17",
  tileEdge: "#3A342C",
  lane: "#CFC7BB",
  now: "#F2ECE2",
  signal: "#E8B04A",
  failed: "#EF6F5E",
  inkDark: "#F2ECE2", // on a dark taskbar
  inkLight: "#1F1B17", // on a light taskbar
  dimDark: "#A39A8D",
  dimLight: "#6B6258",
};

// ── Signed distances, in grid units ──────────────────────────────────

export function capsule(px, py, [ax, ay], [bx, by], r) {
  const dx = bx - ax;
  const dy = by - ay;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy)) - r;
}

export function circle(px, py, [cx, cy], r) {
  return Math.hypot(px - cx, py - cy) - r;
}

export function roundRect(px, py, [x0, y0, x1, y1], r) {
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const qx = Math.abs(px - cx) - ((x1 - x0) / 2 - r);
  const qy = Math.abs(py - cy) - ((y1 - y0) / 2 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/** An upward triangle with corners `pts`, as a signed distance (negative inside). */
export function triangle(px, py, pts) {
  let d = Infinity;
  let inside = true;
  for (let i = 0; i < 3; i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[(i + 1) % 3];
    d = Math.min(d, capsule(px, py, [ax, ay], [bx, by], 0));
    if ((bx - ax) * (py - ay) - (by - ay) * (px - ax) < 0) inside = false;
  }
  return inside ? -d : d;
}

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

/**
 * Layers to paint, back to front: `{ color, dist(px, py) }` in grid units.
 * @param {"app" | "tray"} kind
 * @param {{ state?: "quiet" | "working" | "needs" | "red" | "paused", dark?: boolean }} opts
 */
export function layers(kind, { state = "quiet", dark = true, size = 256 } = {}) {
  if (kind === "app") {
    const s = glyphScaleFor(size);
    const o = 16 - 16 * s; // centre the 32-unit glyph on the tile
    const g = (p) => [o + p[0] * s, o + p[1] * s];
    return [
      { color: COLORS.tileEdge, dist: (x, y) => roundRect(x, y, [0.5, 0.5, 31.5, 31.5], TILE.radius) },
      { color: COLORS.tile, dist: (x, y) => roundRect(x, y, [1.25, 1.25, 30.75, 30.75], TILE.radius - 0.75) },
      ...LANES.map((l) => ({ color: COLORS.lane, dist: (x, y) => capsule(x, y, g(l.a), g(l.b), LANE_R * s) })),
      { color: COLORS.now, dist: (x, y) => capsule(x, y, g(NOW.a), g(NOW.b), NOW.r * s) },
    ];
  }
  const ink = dark ? COLORS.inkDark : COLORS.inkLight;
  const dim = dark ? COLORS.dimDark : COLORS.dimLight;
  const badge = state === "needs" || state === "red" || state === "working";
  // A clear ring around the badge, so it reads at 16 px against the glyph.
  const clear = (d) => (x, y) => (badge && circle(x, y, BADGE.c, BADGE.r + 1.6) < 0 ? Infinity : d(x, y));
  const glyph = state === "paused" ? dim : ink;
  const out = [
    ...LANES.map((l) => ({ color: glyph, dist: clear((x, y) => capsule(x, y, l.a, l.b, LANE_R)) })),
    { color: glyph, dist: clear((x, y) => capsule(x, y, NOW.a, NOW.b, NOW.r)) },
  ];
  if (state === "needs") out.push({ color: COLORS.signal, dist: (x, y) => circle(x, y, BADGE.c, BADGE.r) });
  if (state === "working") out.push({ color: ink, dist: (x, y) => Math.abs(circle(x, y, BADGE.c, BADGE.r - 1.1)) - 1.1 });
  if (state === "red") out.push({ color: COLORS.failed, dist: (x, y) => triangle(x, y, [[26.5, 0.4], [31.6, 10.4], [21.4, 10.4]]) });
  if (state === "paused") out.push({ color: ink, dist: (x, y) => capsule(x, y, [3, 30], [30, 3], 1.5) });
  return out;
}

/**
 * Raw pixels, `size` px square, straight (not premultiplied) alpha.
 * @param {"rgba" | "bgra"} order  BGRA for Electron's nativeImage
 */
export function renderMark(kind, { size = 32, order = "rgba", ...opts } = {}) {
  const buf = Buffer.alloc(size * size * 4);
  const unit = size / 32;
  const list = layers(kind, { ...opts, size }).map((l) => ({ ...l, rgb: hex(l.color) }));
  // 4×4 samples per pixel on top of the distance ramp keep thin parts even.
  const SUB = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SUB; sy++) {
        for (let sx = 0; sx < SUB; sx++) {
          const px = (x + (sx + 0.5) / SUB) / unit;
          const py = (y + (sy + 0.5) / SUB) / unit;
          let cr = 0;
          let cg = 0;
          let cb = 0;
          let ca = 0;
          for (const layer of list) {
            const d = layer.dist(px, py) * unit; // in pixels
            const cover = Math.max(0, Math.min(1, 0.5 - d * SUB));
            if (!cover) continue;
            cr = layer.rgb[0] * cover + cr * (1 - cover);
            cg = layer.rgb[1] * cover + cg * (1 - cover);
            cb = layer.rgb[2] * cover + cb * (1 - cover);
            ca = cover + ca * (1 - cover);
          }
          r += cr;
          g += cg;
          b += cb;
          a += ca;
        }
      }
      const n = SUB * SUB;
      const i = (y * size + x) * 4;
      const alpha = a / n;
      // Store straight (not premultiplied) colour.
      const un = (v) => (alpha ? Math.round(Math.min(255, v / n / alpha)) : 0);
      const [R, G, B] = [un(r), un(g), un(b)];
      if (order === "bgra") {
        buf[i] = B;
        buf[i + 1] = G;
        buf[i + 2] = R;
      } else {
        buf[i] = R;
        buf[i + 1] = G;
        buf[i + 2] = B;
      }
      buf[i + 3] = Math.round(alpha * 255);
    }
  }
  return buf;
}

/** The app mark as SVG, for the installer, the README and anything that scales. */
export function markSvg({ size = 256 } = {}) {
  const s = TILE.glyphScale;
  const o = 16 - 16 * s;
  const at = (p) => p.map((v) => +(o + v * s).toFixed(3));
  const line = (a, b, width, color) => {
    const [x1, y1] = at(a);
    const [x2, y2] = at(b);
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="${+(width * s).toFixed(3)}" stroke-linecap="round"/>`;
  };
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 32 32">`,
    `<title>Sochen Board</title>`,
    `<rect x="0.5" y="0.5" width="31" height="31" rx="${TILE.radius}" fill="${COLORS.tileEdge}"/>`,
    `<rect x="1.25" y="1.25" width="29.5" height="29.5" rx="${TILE.radius - 0.75}" fill="${COLORS.tile}"/>`,
    ...LANES.map((l) => line(l.a, l.b, 2 * LANE_R, COLORS.lane)),
    line(NOW.a, NOW.b, 2 * NOW.r, COLORS.now),
    `</svg>`,
    "",
  ].join("\n");
}

/**
 * The tour: a video that ships with the app, played from the pages' own
 * origin only when the person opens it, never on its own, and closed
 * with Escape back to where they were.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TOUR, TOUR_CHAPTERS, clock, dialogKey, wrapFocus } from "../shared/tour.mjs";

const url = (path) => new URL(`../${path}`, import.meta.url);
const read = (path) => readFileSync(url(path), "utf8");
/** A public file's place in the source tree, from the path the page uses. */
const shipped = (pagePath) => `renderer/public/${pagePath.replace(/^\.\//, "")}`;

/** The directives of a page's Content-Security-Policy, as name → sources. */
function policy(html) {
  const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)?.[1] ?? "";
  return Object.fromEntries(
    csp
      .split(";")
      .map((d) => d.trim().split(/\s+/))
      .filter((d) => d[0])
      .map(([name, ...sources]) => [name, sources]),
  );
}

test("the video and its poster ship with the app, small, and the video can start before it has all arrived", () => {
  assert.match(TOUR.video, /^\.\/tour\/[\w-]+\.mp4$/, "a path on the pages' own origin");
  assert.match(TOUR.poster, /^\.\/tour\/[\w-]+\.webp$/);
  const video = readFileSync(url(shipped(TOUR.video)));
  assert.ok(video.length < 4.5 * 1024 * 1024, `the video is ${video.length} bytes`);
  assert.equal(video.subarray(4, 8).toString("latin1"), "ftyp");
  // The index (moov) before the frames (mdat), so the player reads the length and can seek at once.
  const moov = video.indexOf("moov", 0, "latin1");
  const mdat = video.indexOf("mdat", 0, "latin1");
  assert.ok(moov > 0 && moov < mdat, "faststart: moov before mdat");
  const poster = readFileSync(url(shipped(TOUR.poster)));
  assert.equal(poster.subarray(0, 4).toString("latin1"), "RIFF");
  assert.equal(poster.subarray(8, 12).toString("latin1"), "WEBP");
  assert.ok(poster.length < 100 * 1024, `the poster is ${poster.length} bytes`);
});

test("the page's policy plays media from the app itself and nothing external", () => {
  for (const page of ["index.html", "tray.html"]) {
    const p = policy(read(`renderer/${page}`));
    const media = p["media-src"] ?? p["default-src"];
    assert.deepEqual(media, ["'self'"], `${page}: media only from the pages' origin`);
    assert.deepEqual(p["img-src"], ["'self'", "data:"], `${page}: the poster from the app itself`);
    for (const [name, sources] of Object.entries(p)) {
      if (name === "frame-src" || name === "connect-src") continue; // a task's own preview on loopback, and the dev server
      for (const s of sources) assert.doesNotMatch(s, /^(https?:|\*|wss?:)/, `${page}: ${name} names ${s}`);
    }
  }
});

test("the video is a file the build copies, not something bundled into the pages' scripts", () => {
  const sources = ["renderer/src/Tour.tsx", "renderer/src/Setup.tsx", "renderer/src/pages/Accounts.tsx"].map(read).join("\n");
  assert.doesNotMatch(sources, /import[^;]*\.(mp4|webp)/, "never imported, so never inlined or hashed into a chunk");
  assert.match(read("renderer/vite.config.ts"), /assetsInlineLimit: 0/);
  // The packaged app takes the whole built renderer folder, public files included.
  const pkg = JSON.parse(read("package.json"));
  assert.ok(pkg.build.files.includes("dist/renderer/**"));
  assert.ok(!pkg.build.files.some((f) => /mp4|webp|tour/.test(f)), "nothing leaves the tour out of the installer");
});

test("the player loads the video only when it opens, never plays on its own, and stops when closed", () => {
  const tour = read("renderer/src/Tour.tsx");
  const video = tour.slice(tour.indexOf("<video"), tour.indexOf("/>", tour.indexOf("<video")));
  assert.match(video, /src=\{TOUR\.video\}/);
  assert.match(video, /\bcontrols\b/);
  assert.match(video, /preload="metadata"/);
  assert.doesNotMatch(video, /autoPlay|autoplay/);
  // Mounted only while open.
  assert.match(tour, /\{open && createPortal\(<TourPlayer/);
  // Closing pauses it, and leaving lets go of the file.
  assert.match(tour, /const close = useCallback\(\(\) => \{\s*video\.current\?\.pause\(\);/);
  assert.match(tour, /v\.pause\(\);\s*v\.removeAttribute\("src"\);\s*v\.load\(\);/);
  // A dialog that keeps the keyboard and gives focus back to the button that opened it.
  assert.match(tour, /role="dialog" aria-modal="true"/);
  assert.match(tour, /dialogKey\(e\) !== "close"/);
  assert.match(tour, /opener\.current\?\.focus\(\)/);
  assert.match(tour, /className="tour-guard" tabIndex=\{0\} onFocus=\{guard\("start"\)\}/);
  assert.match(tour, /className="tour-guard" tabIndex=\{0\} onFocus=\{guard\("end"\)\}/);
  // The text alternative is on the page with it.
  assert.match(tour, /aria-describedby="tour-chapters"/);
  assert.match(tour, /<ol [^>]*id="tour-chapters"/);
  // No motion it did not ask for.
  assert.match(read("renderer/src/styles.css"), /prefers-reduced-motion: reduce\) \{ \.tour-scrim \{ animation: none; \} \}/);
});

test("setup's first step and Settings, next to the version, open the tour", () => {
  const setup = read("renderer/src/Setup.tsx");
  const agentsStep = setup.slice(setup.indexOf("function Agents()"), setup.indexOf("function Repo("));
  assert.match(agentsStep, /<TourButton[^>]*label="Watch the 90-second tour"/);
  const settings = read("renderer/src/pages/Accounts.tsx");
  const version = settings.indexOf('<Row label="Version"');
  const tourRow = settings.indexOf('<Row label="Tour"');
  assert.ok(version > 0 && tourRow > version && tourRow - version < 800, "the Tour row follows the Version row");
  assert.match(settings.slice(tourRow, settings.indexOf("</Row>", tourRow)), /<TourButton label="Watch the tour"/);
});

test("Escape closes the player; Tab goes round its controls", () => {
  assert.equal(dialogKey({ key: "Escape" }), "close");
  assert.equal(dialogKey({ key: "Escape", isComposing: true }), null, "Escape that ends typing in an input method is the input's");
  for (const key of [" ", "ArrowLeft", "ArrowRight", "Enter", "Tab", "k"]) assert.equal(dialogKey({ key }), null, `${key} stays the video's`);
  assert.equal(wrapFocus("end", 5), 0, "past the last control, back to the first");
  assert.equal(wrapFocus("start", 5), 4, "before the first, round to the last");
  assert.equal(wrapFocus("end", 0), -1);
});

test("the chapters say what the video shows, in order, inside its length", () => {
  const titles = TOUR_CHAPTERS.map((c) => c.title.toLowerCase()).join(" | ");
  for (const beat of ["timeline", "new task with claude code", "tests checked by sochen board", "codex side by side", "needs you", "ctrl k", "merge as one commit", "factory", "workflows", "teams", "agents"]) {
    assert.ok(titles.includes(beat), `a chapter for ${beat}`);
  }
  for (let i = 1; i < TOUR_CHAPTERS.length; i++) assert.ok(TOUR_CHAPTERS[i].at > TOUR_CHAPTERS[i - 1].at);
  assert.ok(TOUR_CHAPTERS.every((c) => c.at >= 0 && c.at < TOUR.seconds && c.text.length > 0));
  assert.equal(clock(0), "0:00");
  assert.equal(clock(64.7), "1:04");
  assert.equal(clock(88), "1:28");
});

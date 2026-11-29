/**
 * The renderer is two pages: the desktop window, and the tray popup and
 * pill, which load none of the app's pages. Both must carry the same
 * Content-Security-Policy, and the fonts must stay a few Latin woff2 files.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../renderer/${path}`, import.meta.url), "utf8");
const csp = (html) => /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)?.[1];

test("the tray page has the window's CSP and its own small entry", () => {
  const index = read("index.html");
  const tray = read("tray.html");
  assert.ok(csp(index));
  assert.equal(csp(tray), csp(index));
  assert.match(index, /src="\.\/src\/main\.tsx"/);
  assert.match(tray, /src="\.\/src\/tray-main\.tsx"/);
  assert.match(read("vite.config.ts"), /tray: fileURLToPath\(new URL\("tray\.html"/);
  // The tray's entry draws the popup and the pill only.
  const trayApp = read("src/TrayApp.tsx");
  assert.doesNotMatch(trayApp, /Shell|pages\//);
});

test("fonts are Latin woff2 files only", () => {
  const css = read("src/fonts.css");
  const urls = [...css.matchAll(/url\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.ok(urls.length > 0 && urls.length <= 6);
  for (const u of urls) assert.match(u, /-latin-\d00-normal\.woff2$/);
  assert.doesNotMatch(read("src/main.tsx"), /@fontsource/);
});

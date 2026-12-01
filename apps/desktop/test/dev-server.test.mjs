/**
 * The dev server is a development convenience only: a packaged app never
 * loads its windows from VITE_DEV_SERVER_URL, and a built page's CSP does
 * not allow the dev server's websocket.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { devServerUrl } from "../main/serve.mjs";
import { productionCsp } from "../renderer/csp.mjs";

const DESKTOP = join(dirname(fileURLToPath(import.meta.url)), "..");
const cspOf = (html) => html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]*)"/)[1];

test("VITE_DEV_SERVER_URL is used from source and ignored in a packaged app", () => {
  const env = { VITE_DEV_SERVER_URL: "http://localhost:5199/" };
  assert.equal(devServerUrl({ packaged: false, env }), "http://localhost:5199/");
  assert.equal(devServerUrl({ packaged: true, env }), null);
  assert.equal(devServerUrl({ packaged: false, env: {} }), null);
  assert.equal(devServerUrl({ packaged: false, env: { VITE_DEV_SERVER_URL: "" } }), null);
  const main = readFileSync(join(DESKTOP, "main", "index.mjs"), "utf8");
  assert.match(main, /const DEV_URL = devServerUrl\(\{ packaged: app\.isPackaged, env: process\.env \}\);/);
  assert.doesNotMatch(main.replace(/^.*devServerUrl.*$/m, ""), /VITE_DEV_SERVER_URL/);
});

test("a built page's CSP allows no websocket to the dev server, and keeps everything else", () => {
  for (const page of ["index.html", "tray.html"]) {
    const source = readFileSync(join(DESKTOP, "renderer", page), "utf8");
    assert.match(cspOf(source), /ws:\/\/localhost:5199/, `${page} from source still reloads in pnpm dev`);
    const built = productionCsp(source);
    const csp = cspOf(built);
    assert.doesNotMatch(csp, /ws:/, page);
    assert.match(csp, /(^|; )connect-src 'self';/);
    assert.equal(csp, cspOf(source).replace(" ws://localhost:5199", ""));
    assert.equal(built.replace(csp, ""), source.replace(cspOf(source), ""), "nothing else in the page changes");
  }
  assert.equal(cspOf(productionCsp(`<meta http-equiv="Content-Security-Policy" content="connect-src 'self' ws://127.0.0.1:1234 https://x.test; img-src 'self'">`)), "connect-src 'self' https://x.test; img-src 'self'");
  const config = readFileSync(join(DESKTOP, "renderer", "vite.config.ts"), "utf8");
  assert.match(config, /apply: "build", transformIndexHtml: \(html\) => productionCsp\(html\)/);
});

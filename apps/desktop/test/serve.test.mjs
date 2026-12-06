/**
 * The pages' loopback server: 127.0.0.1 only, this run's token on every
 * request, and never a file outside the renderer's folder.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOKEN_HEADER, byteRange, fileFor, navigationAllowed, onOrigin, servePages } from "../main/serve.mjs";

const get = (port, path, headers = {}) =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body, type: res.headers["content-type"], csp: res.headers["content-security-policy"] }));
    });
    req.on("error", reject);
    req.end();
  });

test("pages are served only with the token, and only from their own folder", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-serve-"));
  const root = join(dir, "renderer");
  await mkdir(join(root, "assets"), { recursive: true });
  await writeFile(join(root, "index.html"), "<!doctype html><p>board</p>");
  await writeFile(join(root, "assets", "app.js"), "export {}");
  await writeFile(join(dir, "secret.txt"), "not for pages");
  const server = await servePages({ root, token: "t0k3n", csp: "default-src 'self'" });
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  assert.match(server.origin, /^http:\/\/localhost:\d+$/);
  const ok = { [TOKEN_HEADER]: "t0k3n" };
  assert.equal((await get(server.port, "/?view=full")).status, 403, "no token, no page");
  assert.equal((await get(server.port, "/", { [TOKEN_HEADER]: "wrong" })).status, 403);
  const page = await get(server.port, "/?view=full", ok);
  assert.equal(page.status, 200);
  assert.match(page.type, /text\/html/);
  assert.equal(page.csp, "default-src 'self'");
  assert.match((await get(server.port, "/assets/app.js", ok)).type, /javascript/);
  assert.equal((await get(server.port, "/../secret.txt", ok)).status, 404);
  assert.equal((await get(server.port, "/%2e%2e/secret.txt", ok)).status, 404);
  assert.equal((await get(server.port, "/missing.js", ok)).status, 404);
  // Even with the token: another site's Origin and a rebinding Host are refused; the app's own Origin is not.
  assert.equal((await get(server.port, "/", { ...ok, origin: "https://evil.example" })).status, 403);
  assert.equal((await get(server.port, "/", { ...ok, host: `evil.example:${server.port}` })).status, 403);
  assert.equal((await get(server.port, "/assets/app.js", { ...ok, origin: server.origin, host: `localhost:${server.port}` })).status, 200);
});

test("a page may navigate only to its own origin; a preview frame may also reach loopback", () => {
  const origin = "http://localhost:4000";
  assert.equal(navigationAllowed("http://localhost:4000/x", { origin }), true);
  assert.equal(navigationAllowed("https://example.com/", { origin }), false);
  assert.equal(navigationAllowed("http://localhost:3000/", { origin, isMainFrame: true }), false);
  assert.equal(navigationAllowed("http://localhost:3000/", { origin, isMainFrame: false }), true);
  assert.equal(navigationAllowed("https://example.com/", { origin, isMainFrame: false }), false);
  assert.equal(navigationAllowed("devtools://devtools/bundled/x.html", { origin, packaged: false }), true);
  assert.equal(navigationAllowed("devtools://devtools/bundled/x.html", { origin, packaged: true }), false);
});

test("fileFor never leaves the root", () => {
  const root = join(tmpdir(), "r");
  assert.equal(fileFor(root, "/"), join(root, "index.html"));
  assert.equal(fileFor(root, "/a/../b.js"), join(root, "b.js"));
  assert.equal(fileFor(root, "/..%2f..%2fetc/passwd"), join(root, "etc", "passwd"), "climbing out of / stays at the root");
  assert.equal(fileFor(root, "/%00"), null);
  assert.equal(fileFor(root, "/%E0%A4%A"), null);
});

test("a URL is on the pages' origin only when its parsed origin is exactly that", () => {
  const own = "http://localhost:4000";
  assert.equal(onOrigin("http://localhost:4000/?view=full", own), true);
  assert.equal(onOrigin("http://localhost:4000", own), true);
  assert.equal(onOrigin("http://localhost:4000@elsewhere.example/", own), false);
  assert.equal(onOrigin("http://localhost:40001/", own), false);
  assert.equal(onOrigin("http://localhost:4000.elsewhere.example/", own), false);
  assert.equal(onOrigin("https://localhost:4000/", own), false);
  assert.equal(onOrigin("not a url", own), false);
  assert.equal(onOrigin("http://localhost:4000/", ""), false);
});

/** A request that keeps the body's bytes and every header. */
const fetchRaw = (port, path, headers = {}, method = "GET") =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers, method }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });

test("media is served with its type and byte ranges, so the tour's video can seek", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-serve-media-"));
  const root = join(dir, "renderer");
  await mkdir(join(root, "tour"), { recursive: true });
  const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
  await writeFile(join(root, "tour", "tour.mp4"), bytes);
  await writeFile(join(root, "tour", "poster.webp"), Buffer.from("RIFF\0\0\0\0WEBPVP8 "));
  await writeFile(join(dir, "secret.mp4"), "not for pages");
  const server = await servePages({ root, token: "t0k3n", csp: "default-src 'self'" });
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const ok = { [TOKEN_HEADER]: "t0k3n" };

  const whole = await fetchRaw(server.port, "/tour/tour.mp4", ok);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers["content-type"], "video/mp4");
  assert.equal(whole.headers["accept-ranges"], "bytes");
  assert.equal(whole.headers["content-length"], "1000");
  assert.deepEqual(whole.body, bytes);
  assert.equal((await fetchRaw(server.port, "/tour/poster.webp", ok)).headers["content-type"], "image/webp");

  const part = await fetchRaw(server.port, "/tour/tour.mp4", { ...ok, range: "bytes=100-199" });
  assert.equal(part.status, 206);
  assert.equal(part.headers["content-type"], "video/mp4");
  assert.equal(part.headers["content-range"], "bytes 100-199/1000");
  assert.equal(part.headers["content-length"], "100");
  assert.equal(part.headers["x-content-type-options"], "nosniff");
  assert.equal(part.headers["content-security-policy"], "default-src 'self'");
  assert.deepEqual(part.body, bytes.subarray(100, 200));

  const rest = await fetchRaw(server.port, "/tour/tour.mp4", { ...ok, range: "bytes=900-" });
  assert.equal(rest.headers["content-range"], "bytes 900-999/1000");
  assert.deepEqual(rest.body, bytes.subarray(900));
  const tail = await fetchRaw(server.port, "/tour/tour.mp4", { ...ok, range: "bytes=-10" });
  assert.equal(tail.headers["content-range"], "bytes 990-999/1000");
  assert.deepEqual(tail.body, bytes.subarray(990));

  const past = await fetchRaw(server.port, "/tour/tour.mp4", { ...ok, range: "bytes=1000-" });
  assert.equal(past.status, 416);
  assert.equal(past.headers["content-range"], "bytes */1000");
  assert.equal(past.body.length, 0);

  const head = await fetchRaw(server.port, "/tour/tour.mp4", { ...ok, range: "bytes=0-1" }, "HEAD");
  assert.equal(head.status, 206);
  assert.equal(head.headers["content-range"], "bytes 0-1/1000");
  assert.equal(head.body.length, 0);

  // The token and the folder come first: a range changes neither.
  assert.equal((await fetchRaw(server.port, "/tour/tour.mp4", { range: "bytes=0-1" })).status, 403);
  assert.equal((await fetchRaw(server.port, "/../secret.mp4", { ...ok, range: "bytes=0-1" })).status, 404);
});

test("byteRange reads one range of bytes; anything else is the whole file", () => {
  assert.deepEqual(byteRange("bytes=0-0", 10), { start: 0, end: 0 });
  assert.deepEqual(byteRange("bytes=2-", 10), { start: 2, end: 9 });
  assert.deepEqual(byteRange("bytes=5-500", 10), { start: 5, end: 9 }, "an end past the file stops at its last byte");
  assert.deepEqual(byteRange("bytes=-3", 10), { start: 7, end: 9 });
  assert.deepEqual(byteRange("bytes=-30", 10), { start: 0, end: 9 });
  assert.equal(byteRange("bytes=10-", 10), "unsatisfiable");
  assert.equal(byteRange("bytes=-0", 10), "unsatisfiable");
  assert.equal(byteRange(undefined, 10), null);
  assert.equal(byteRange("bytes=5-2", 10), null, "an end before the start is ignored");
  assert.equal(byteRange("bytes=0-1,4-5", 10), null, "several ranges get the whole file");
  assert.equal(byteRange("items=0-1", 10), null);
  assert.equal(byteRange("bytes=-", 10), null);
});

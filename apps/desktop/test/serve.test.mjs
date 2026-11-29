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
import { TOKEN_HEADER, fileFor, onOrigin, servePages } from "../main/serve.mjs";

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

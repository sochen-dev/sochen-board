import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { bundledCandidates, findBinary } from "../src/binary.mjs";

const only = (...paths) => (p) => paths.includes(p);

test("a path from settings is used as given", () => {
  const path = posix.join("/opt", "ctx", "server");
  assert.deepEqual(findBinary({ path, exists: only(path), platform: "linux", env: {} }), { command: path, via: "settings" });
});

test("a missing path from settings is not found, even when PATH has one", () => {
  const onPath = posix.join("/usr/bin", "pagefault-server");
  const r = findBinary({ path: "/nowhere/server", exists: only(onPath), platform: "linux", env: { PATH: "/usr/bin" } });
  assert.equal(r.command, null);
  assert.match(r.reason, /nowhere/);
});

test("PATH is searched in order, preferring pagefault-server", () => {
  const env = { PATH: ["/a", "/b"].join(posix.delimiter) };
  const both = only(posix.join("/a", "pagefault"), posix.join("/b", "pagefault-server"));
  assert.deepEqual(findBinary({ env, platform: "linux", exists: both }), { command: posix.join("/b", "pagefault-server"), via: "path" });
  const one = only(posix.join("/a", "pagefault"));
  assert.equal(findBinary({ env, platform: "linux", exists: one }).command, posix.join("/a", "pagefault"));
});

test("on Windows it looks for .exe and reads Path in any case", () => {
  const dir = "C:\\Tools\\ctx";
  const exe = win32.join(dir, "pagefault-server.exe");
  const r = findBinary({ env: { Path: `C:\\Windows;${dir}` }, platform: "win32", exists: only(exe) });
  assert.deepEqual(r, { command: exe, via: "path" });
});

test("nothing installed gives a reason, not a throw", () => {
  const r = findBinary({ env: { PATH: "/usr/bin" }, platform: "linux", exists: () => false });
  assert.equal(r.command, null);
  assert.match(r.reason, /not? .*PATH|on PATH/);
});

test("the app's own copy comes before PATH, and a settings path before both", () => {
  const resources = posix.join("/opt", "Sochen Board", "resources");
  const shipped = posix.join(resources, "pagefault", "pagefault-server");
  const onPath = posix.join("/usr/bin", "pagefault-server");
  const bundled = bundledCandidates({ platform: "linux", resourcesPath: resources, repoRoot: null });
  const env = { PATH: "/usr/bin" };
  assert.deepEqual(findBinary({ env, platform: "linux", bundled, exists: only(shipped, onPath) }), { command: shipped, via: "bundled" });
  const chosen = posix.join("/home", "me", "pagefault-server");
  assert.deepEqual(findBinary({ path: chosen, env, platform: "linux", bundled, exists: only(chosen, shipped) }), { command: chosen, via: "settings" });
  assert.deepEqual(findBinary({ env, platform: "linux", bundled, exists: only(onPath) }), { command: onPath, via: "path" });
});

test("from source, cargo's release build comes before its debug build", () => {
  const root = posix.join("/src", "checkout");
  const release = posix.join(root, "target", "release", "pagefault-server");
  const debug = posix.join(root, "target", "debug", "pagefault-server");
  const bundled = bundledCandidates({ platform: "linux", resourcesPath: undefined, repoRoot: root });
  assert.deepEqual(bundled.map((c) => c.path), [release, debug]);
  assert.deepEqual(findBinary({ env: {}, platform: "linux", bundled, exists: only(release, debug) }), { command: release, via: "build" });
  assert.deepEqual(findBinary({ env: {}, platform: "linux", bundled, exists: only(debug) }), { command: debug, via: "build" });
});

test("on Windows the shipped copy is pagefault-server.exe under the app's resources", () => {
  const resources = "C:\\Users\\me\\AppData\\Local\\Programs\\Sochen Board\\resources";
  const [first] = bundledCandidates({ platform: "win32", resourcesPath: resources, repoRoot: null });
  assert.deepEqual(first, { path: win32.join(resources, "pagefault", "pagefault-server.exe"), via: "bundled" });
});

test("by default it looks in this checkout's cargo target folder", () => {
  const candidates = bundledCandidates({ platform: process.platform, resourcesPath: undefined });
  const want = join(fileURLToPath(new URL("../../../", import.meta.url)), "target", "release");
  assert.equal(dirname(candidates[0].path), want);
});

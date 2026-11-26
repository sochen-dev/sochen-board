import { test } from "node:test";
import assert from "node:assert/strict";
import { posix, win32 } from "node:path";
import { findBinary } from "../src/binary.mjs";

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

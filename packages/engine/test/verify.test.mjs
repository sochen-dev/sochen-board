import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { posix, win32 } from "node:path";
import { pythonFor, testCommandFor } from "../src/verify.mjs";

const repo = (files) => ({
  exists: (p) => Object.keys(files).some((f) => join("/repo", f) === p),
  read: async (p) => {
    const hit = Object.keys(files).find((f) => join("/repo", f) === p);
    if (hit === undefined) throw new Error("ENOENT");
    return files[hit];
  },
});

test("a package.json test script runs through the lockfile's package manager", async () => {
  const pkg = JSON.stringify({ scripts: { test: "vitest run" } });
  assert.deepEqual(await testCommandFor("/repo", repo({ "package.json": pkg })), { line: "npm test", source: "package.json", script: "test: vitest run" });
  assert.equal((await testCommandFor("/repo", repo({ "package.json": pkg, "pnpm-lock.yaml": "" }))).line, "pnpm test");
  assert.equal((await testCommandFor("/repo", repo({ "package.json": pkg, "yarn.lock": "" }))).line, "yarn test");
  assert.equal((await testCommandFor("/repo", repo({ "package.json": pkg, "bun.lock": "" }))).line, "bun run test");
});

test("npm's placeholder test script is not a test command", async () => {
  const pkg = JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } });
  assert.equal(await testCommandFor("/repo", repo({ "package.json": pkg })), null);
});

test(".sochen.json wins over detection", async () => {
  const found = await testCommandFor("/repo", repo({ ".sochen.json": '{"test":"make check"}', "Cargo.toml": "" }));
  assert.deepEqual(found, { line: "make check", source: ".sochen.json" });
});

test("cargo, go and python projects are recognised; an empty folder has none", async () => {
  assert.equal((await testCommandFor("/repo", repo({ "Cargo.toml": "" }))).line, "cargo test");
  assert.equal((await testCommandFor("/repo", repo({ "go.mod": "" }))).line, "go test ./...");
  assert.equal((await testCommandFor("/repo", { ...repo({ "pyproject.toml": "" }), env: { PATH: "" }, platform: "linux" })).line, "python3 -m pytest -q");
  assert.equal(await testCommandFor("/repo", repo({})), null);
});

test("pytest runs with python3 before python, and with py on Windows when neither is there", () => {
  const on = (platform, files) => {
    const { join: j } = platform === "win32" ? win32 : posix;
    return (p) => files.some((f) => j(f) === p);
  };
  const linux = (files, PATH = "/usr/local/bin:/usr/bin") => pythonFor({ env: { PATH }, platform: "linux", exists: on("linux", files) });
  assert.equal(linux(["/usr/bin/python3", "/usr/bin/python"]), "python3");
  assert.equal(linux(["/usr/bin/python3"]), "python3", "Debian and Ubuntu: python3 only");
  assert.equal(linux(["/usr/local/bin/python"]), "python", "only python on PATH");
  assert.equal(linux([]), "python3", "none found: the usual name, so the gate says why it is unclear");

  const win = (files, Path) => pythonFor({ env: { Path }, platform: "win32", exists: on("win32", files) });
  const store = "C:\\Users\\Ana Lú\\AppData\\Local\\Microsoft\\WindowsApps";
  const real = "C:\\Program Files\\Python312";
  assert.equal(win([`${real}\\python.exe`, `${store}\\python3.exe`], `${store};${real}`), "python", "the Store's stub is not Python");
  assert.equal(win([`${real}\\python3.exe`, `${real}\\python.exe`], real), "python3");
  assert.equal(win(["C:\\Windows\\py.exe", `${store}\\python.exe`], `${store};C:\\Windows`), "py");
  assert.equal(win([], ""), "python");
});

test("a Python repo's detected command names the Python found on PATH", async () => {
  const files = repo({ "pytest.ini": "" });
  const exists = (p) => files.exists(p) || p === posix.join("/opt/py/bin", "python");
  assert.equal((await testCommandFor("/repo", { ...files, exists, env: { PATH: "/opt/py/bin" }, platform: "linux" })).line, "python -m pytest -q");
});

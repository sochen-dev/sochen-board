import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptLoginPath, loginShellPath, mergePath, pathFromOutput, printPathCommand } from "../src/login-path.mjs";

const posix = process.platform !== "win32";

/** A stand-in login shell: a script that runs the command it is given with sh, after `body`. */
async function fakeShell(body) {
  const dir = await mkdtemp(join(tmpdir(), "sochen-shell-"));
  const file = join(dir, "fakesh");
  await writeFile(file, `#!/bin/sh\n${body}\nshift\nexec /bin/sh -c "$1"\n`);
  await chmod(file, 0o755);
  return file;
}

test("the PATH is read between markers, whatever the startup files print around it", () => {
  assert.equal(pathFromOutput("Welcome!\n__SOCHEN_LOGIN_PATH__/a:/b__SOCHEN_LOGIN_PATH__\nbye"), "/a:/b");
  assert.equal(pathFromOutput("no markers"), null);
  assert.equal(pathFromOutput("__SOCHEN_LOGIN_PATH____SOCHEN_LOGIN_PATH__"), null);
  assert.match(printPathCommand("/usr/bin/fish"), /string join : \$PATH/);
  assert.match(printPathCommand("/bin/bash"), /"\$PATH"/);
});

test("merging puts the login shell's folders first and keeps the rest once", () => {
  assert.equal(mergePath("/home/a/.nvm/versions/node/v22/bin:/usr/bin", "/usr/bin:/bin", ":"), "/home/a/.nvm/versions/node/v22/bin:/usr/bin:/bin");
  assert.equal(mergePath("", "/usr/bin", ":"), "/usr/bin");
  assert.equal(mergePath("/x::/y", "", ":"), "/x:/y");
});

test("a login shell's PATH is merged into the PATH agents are found and launched with", { skip: !posix && "Windows is left alone" }, async () => {
  const shell = await fakeShell(`echo "motd: hello"\nPATH="$HOME/.nvm/versions/node/v22/bin:$HOME/.volta/bin:$HOME/.local/bin:/usr/bin"; export PATH`);
  const env = { SHELL: shell, HOME: "/home/ada", PATH: "/usr/bin:/bin" };
  const { added } = await adoptLoginPath({ env, platform: "linux" });
  assert.equal(env.PATH, "/home/ada/.nvm/versions/node/v22/bin:/home/ada/.volta/bin:/home/ada/.local/bin:/usr/bin:/bin");
  assert.deepEqual(added, ["/home/ada/.nvm/versions/node/v22/bin", "/home/ada/.volta/bin", "/home/ada/.local/bin"]);
});

test("the shell gets -ilc and no input", { skip: !posix && "POSIX shells only" }, async () => {
  const shell = await fakeShell(`[ "$1" = "-ilc" ] || exit 9\nif read line; then PATH="/stdin-was-open:$PATH"; fi`);
  assert.equal(await loginShellPath({ env: { SHELL: shell, PATH: "/usr/bin:/bin" }, platform: "linux" }), "/usr/bin:/bin");
});

test("any failure leaves the PATH as it was: no SHELL, a missing shell, a failing one, one that hangs", { skip: !posix && "POSIX shells only" }, async () => {
  for (const SHELL of [undefined, "", "fakesh", "/nonexistent/shell"]) {
    const env = { SHELL, PATH: "/usr/bin" };
    assert.deepEqual(await adoptLoginPath({ env, platform: "linux" }), { added: [] });
    assert.equal(env.PATH, "/usr/bin");
  }
  const failing = await fakeShell("exit 3");
  const env = { SHELL: failing, PATH: "/usr/bin" };
  assert.deepEqual(await adoptLoginPath({ env, platform: "linux" }), { added: [] });
  assert.equal(env.PATH, "/usr/bin");

  const hanging = await fakeShell("sleep 30");
  const started = Date.now();
  const slow = { SHELL: hanging, PATH: "/usr/bin" };
  assert.deepEqual(await adoptLoginPath({ env: slow, platform: "linux", timeoutMs: 300 }), { added: [] });
  assert.ok(Date.now() - started < 5_000, "the timeout ends the wait");
  assert.equal(slow.PATH, "/usr/bin");
});

test("Windows is left alone", async () => {
  let ran = false;
  const env = { SHELL: "/bin/bash", PATH: "C:\\Windows" };
  assert.deepEqual(await adoptLoginPath({ env, platform: "win32", run: () => (ran = true) }), { added: [] });
  assert.equal(ran, false);
  assert.equal(env.PATH, "C:\\Windows");
});

test("relative folders from the login shell are left out", () => {
  assert.equal(mergePath(".:node_modules/.bin:/home/a/.nvm/bin", "/usr/bin", ":"), "/home/a/.nvm/bin:/usr/bin");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hookHandler, hookLaunch, install, installed, plan, refresh, removeInstalled, uninstall, withOurs, withoutOurs, SCRIPT_NAME } from "../main/claude-hooks.mjs";

const launch = { runner: "/opt/Sochen Board/sochen-board", script: `/opt/Sochen Board/resources/app.asar.unpacked/main/${SCRIPT_NAME}` };
const theirs = {
  theme: "dark",
  hooks: {
    Stop: [{ hooks: [{ type: "command", command: "notify-send done" }] }],
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }],
  },
};
const posix = process.platform !== "win32";

test("adding keeps every existing setting and hook", () => {
  const next = withOurs(theirs, launch, "linux");
  assert.equal(next.theme, "dark");
  assert.equal(next.hooks.Stop.length, 2);
  assert.deepEqual(next.hooks.PreToolUse, theirs.hooks.PreToolUse);
  assert.equal(next.hooks.PermissionRequest[0].matcher, "*");
  assert.equal(next.hooks.PermissionRequest[0].hooks[0].type, "command");
});

test("the hooks are commands that name no port and hold no secret", () => {
  const { adds } = plan(launch, "settings.json", "linux");
  const handlers = Object.values(adds.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks));
  assert.equal(handlers.length, 5);
  for (const h of handlers) {
    assert.equal(h.type, "command");
    assert.equal(h.url, undefined);
    assert.doesNotMatch(h.command, /127\.0\.0\.1|localhost|\?t=|:\d{2,5}\b/);
    assert.ok(h.command.includes(SCRIPT_NAME));
  }
  // Paths with spaces and quotes stay one argument in each shell.
  assert.equal(
    hookHandler({ runner: "/a b/it's", script: "/s.mjs", platform: "linux", timeout: 5 }).command,
    `if [ -x '/a b/it'\\''s' ] && [ -f '/s.mjs' ]; then ELECTRON_RUN_AS_NODE=1 '/a b/it'\\''s' '/s.mjs'; fi`,
  );
  const win = hookHandler({ runner: "C:\\Program Files\\it's.exe", script: "C:\\s.mjs", platform: "win32", timeout: 5 });
  assert.equal(win.shell, "powershell");
  assert.equal(
    win.command,
    `if ((Test-Path -LiteralPath 'C:\\Program Files\\it''s.exe') -and (Test-Path -LiteralPath 'C:\\s.mjs')) { $env:ELECTRON_RUN_AS_NODE='1'; & 'C:\\Program Files\\it''s.exe' 'C:\\s.mjs' }`,
  );
});

test("a Windows path with a typographic quote stays one literal argument in PowerShell", () => {
  // PowerShell closes a single-quoted string at U+2018, U+2019, U+201A and U+201B too.
  for (const q of ["\u2018", "\u2019", "\u201A", "\u201B"]) {
    const win = hookHandler({ runner: `C:\\Users\\O${q}Brien; calc\\app.exe`, script: `C:\\s${q}.mjs`, platform: "win32", timeout: 5 });
    assert.match(win.command, new RegExp(`& 'C:\\\\Users\\\\O${q}${q}Brien; calc\\\\app\\.exe' 'C:\\\\s${q}${q}\\.mjs' \\}$`));
    assert.ok(win.command.startsWith(`if ((Test-Path -LiteralPath 'C:\\Users\\O${q}${q}Brien; calc\\app.exe') -and`));
  }
  const mixed = hookHandler({ runner: "C:\\a'\u2019b", script: "C:\\s.mjs", platform: "win32", timeout: 5 });
  assert.ok(mixed.command.endsWith("& 'C:\\a''\u2019\u2019b' 'C:\\s.mjs' }"));
});

test("an AppImage runs the script from a copy in ~/.sochen, with the AppImage itself", () => {
  const plain = hookLaunch({ execPath: "/opt/app/sochen-board", appImage: "", script: "/opt/app/s.mjs", home: "/home/ada" });
  assert.deepEqual(plain, { runner: "/opt/app/sochen-board", script: "/opt/app/s.mjs" });
  const image = hookLaunch({ execPath: "/tmp/.mount_x/sochen-board", appImage: "/home/ada/Apps/Sochen.AppImage", script: "/tmp/.mount_x/s.mjs", home: "/home/ada" });
  assert.equal(image.runner, "/home/ada/Apps/Sochen.AppImage");
  assert.equal(image.script, join("/home/ada", ".sochen", SCRIPT_NAME));
});

test("adding twice does not duplicate, and removing restores the original", () => {
  const twice = withOurs(withOurs(theirs, launch, "linux"), { ...launch, runner: "/elsewhere/sochen-board" }, "linux");
  assert.equal(twice.hooks.Stop.length, 2);
  assert.deepEqual(withoutOurs(twice), theirs);
});

test("the http hooks older versions wrote are taken out, and someone else's http hook is kept", () => {
  const old = { type: "http", url: "http://127.0.0.1:47821/hooks/claude?t=abc", timeout: 5 };
  const other = { type: "http", url: "https://hooks.example.com/hooks/claude", timeout: 5 };
  const before = { hooks: { Stop: [{ hooks: [old] }, { hooks: [other] }], SessionStart: [{ hooks: [old] }] } };
  const after = withOurs(before, launch, "linux");
  const urls = JSON.stringify(after);
  assert.doesNotMatch(urls, /47821/);
  assert.match(urls, /hooks\.example\.com/);
  assert.deepEqual(withoutOurs(before), { hooks: { Stop: [{ hooks: [other] }] } });
});

test("a hook whose program or script is gone (uninstalled, a deleted AppImage) does nothing and succeeds", { skip: !posix && "the POSIX shell form" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen hook gone '-"));
  const script = join(dir, "hook.mjs");
  await writeFile(script, "process.stdout.write('ran ' + process.env.ELECTRON_RUN_AS_NODE)");
  const run = (h) => spawnSync("sh", ["-c", h.command], { encoding: "utf8", input: "{}" });

  const present = run(hookHandler({ runner: process.execPath, script, platform: "linux", timeout: 5 }));
  assert.deepEqual([present.status, present.stdout], [0, "ran 1"]);

  const noProgram = run(hookHandler({ runner: join(dir, "Sochen Board", "sochen-board"), script, platform: "linux", timeout: 5 }));
  assert.deepEqual([noProgram.status, noProgram.stdout, noProgram.stderr], [0, "", ""]);

  const noScript = run(hookHandler({ runner: process.execPath, script: join(dir, "missing.mjs"), platform: "linux", timeout: 5 }));
  assert.deepEqual([noScript.status, noScript.stdout, noScript.stderr], [0, "", ""]);
});

test("the uninstaller's removal takes out only Sochen Board's hooks, and leaves a file without them untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-claude-"));
  const file = join(dir, "settings.json");
  await writeFile(file, JSON.stringify(withOurs(theirs, launch, "linux")));
  assert.equal(await removeInstalled(file), true);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), theirs);
  assert.ok(existsSync(`${file}.sochen-backup`), "backed up before the change");

  const plain = join(dir, "plain.json");
  await writeFile(plain, JSON.stringify(theirs));
  assert.equal(await removeInstalled(plain), false);
  assert.equal(existsSync(`${plain}.sochen-backup`), false);
  assert.equal(await removeInstalled(join(dir, "missing.json")), false);
  assert.equal(existsSync(join(dir, "missing.json")), false, "no settings file is made");
  await writeFile(join(dir, "bad.json"), "{ not json");
  await assert.rejects(removeInstalled(join(dir, "bad.json")), /not valid JSON/);
});

test("install backs the file up; uninstall takes only Sochen Board's hooks out", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-claude-"));
  const file = join(dir, "settings.json");
  await writeFile(file, JSON.stringify(theirs));
  await install(launch, file);
  assert.equal(await installed(file), true);
  assert.deepEqual(JSON.parse(await readFile(`${file}.sochen-backup`, "utf8")), theirs);
  await uninstall(file);
  assert.equal(await installed(file), false);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), theirs);
});

test("the settings file keeps its mode, and a new one is owner-only", { skip: !posix && "file modes are POSIX" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-claude-"));
  const file = join(dir, "settings.json");
  await writeFile(file, JSON.stringify(theirs));
  await chmod(file, 0o600);
  await install(launch, file);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(`${file}.sochen-backup`)).mode & 0o777, 0o600);
  await chmod(file, 0o640);
  await uninstall(file);
  assert.equal((await stat(file)).mode & 0o777, 0o640);
  const fresh = join(dir, "new", "settings.json");
  await install(launch, fresh);
  assert.equal((await stat(fresh)).mode & 0o777, 0o600);
});

test("on start, old entries are brought up to date, and hooks the person removed stay removed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-claude-"));
  const file = join(dir, "settings.json");
  const old = { type: "http", url: "http://127.0.0.1:47821/hooks/claude?t=abc", timeout: 5 };
  await writeFile(file, JSON.stringify({ ...theirs, hooks: { ...theirs.hooks, SessionEnd: [{ hooks: [old] }] } }));
  assert.equal(await refresh(launch, file, "linux"), true);
  const now = JSON.parse(await readFile(file, "utf8"));
  assert.doesNotMatch(JSON.stringify(now), /47821/);
  assert.deepEqual(withoutOurs(now), theirs);
  assert.equal(now.hooks.PermissionRequest[0].hooks[0].type, "command");
  // Already current: nothing is written.
  assert.equal(await refresh(launch, file, "linux"), false);
  // Taken out by hand: not put back.
  await writeFile(file, JSON.stringify(theirs));
  assert.equal(await refresh(launch, file, "linux"), false);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), theirs);
});

test("a settings file that is not JSON is never overwritten", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-claude-"));
  const file = join(dir, "settings.json");
  await writeFile(file, "{ broken");
  await assert.rejects(() => install(launch, file), /not valid JSON/);
  assert.equal(await readFile(file, "utf8"), "{ broken");
});

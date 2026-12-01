import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTOSTART_FILE, applyLoginItem, autostartDir, autostartExec, desktopEntry, execArg, loginItemSupport, setXdgAutostart } from "../main/autostart.mjs";
import { DEFAULTS } from "../main/settings.mjs";

const lineOf = (text, key) => text.split("\n").find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1);

test("start at login is off for a new install", () => {
  assert.equal(DEFAULTS.openAtLogin, false);
});

test("Linux uses an XDG autostart entry; the Windows installer a login item; never the portable zip or a copy run from source", () => {
  assert.equal(loginItemSupport({ packaged: true, platform: "linux" }).kind, "xdg");
  assert.equal(loginItemSupport({ packaged: true, platform: "win32", support: { kind: "nsis" } }).kind, "electron");
  const portable = loginItemSupport({ packaged: true, platform: "win32", support: { kind: null } });
  assert.equal(portable.kind, null);
  assert.match(portable.reason, /portable/);
  assert.equal(loginItemSupport({ packaged: false, platform: "linux" }).kind, null);
  assert.equal(loginItemSupport({ packaged: false, platform: "win32", support: { kind: "nsis" } }).kind, null);
});

test("the autostart folder follows XDG_CONFIG_HOME, and ignores a relative one", () => {
  const home = join(tmpdir(), "home");
  assert.equal(autostartDir({ env: {}, home }), join(home, ".config", "autostart"));
  const config = join(tmpdir(), "cfg");
  assert.equal(autostartDir({ env: { XDG_CONFIG_HOME: config }, home }), join(config, "autostart"));
  assert.equal(autostartDir({ env: { XDG_CONFIG_HOME: "relative/cfg" }, home }), join(home, ".config", "autostart"));
});

test("the entry starts the AppImage file when there is one, else the installed program", () => {
  assert.equal(autostartExec({ env: { APPIMAGE: "/home/a/Apps/sochen-board.AppImage", APPDIR: "/tmp/.mount_x" }, execPath: "/tmp/.mount_x/sochen-board" }), "/home/a/Apps/sochen-board.AppImage");
  assert.equal(autostartExec({ env: {}, execPath: "/opt/Sochen Board/sochen-board" }), "/opt/Sochen Board/sochen-board");
});

test("the Exec line quotes and escapes per the Desktop Entry spec", () => {
  assert.equal(execArg("/usr/bin/sochen-board"), "/usr/bin/sochen-board");
  assert.equal(execArg("--hidden"), "--hidden");
  assert.equal(execArg("/opt/Sochen Board/sochen-board"), '"/opt/Sochen Board/sochen-board"');
  assert.equal(execArg('/home/a/odd "$x"/b`c\\d'), '"/home/a/odd \\"\\$x\\"/b\\`c\\\\d"');
  assert.equal(execArg("/home/a/100%/app"), "/home/a/100%%/app");

  const text = desktopEntry({ exec: "/opt/Sochen Board/sochen-board" });
  assert.match(text, /^\[Desktop Entry\]\n/);
  assert.equal(lineOf(text, "Type"), "Application");
  assert.equal(lineOf(text, "Name"), "Sochen Board");
  assert.equal(lineOf(text, "Exec"), '"/opt/Sochen Board/sochen-board" --hidden');
  assert.equal(lineOf(text, "Terminal"), "false");
  assert.equal(lineOf(text, "X-GNOME-Autostart-enabled"), "true");
  // A backslash escaped for the Exec rules is escaped again as a string value.
  assert.equal(lineOf(desktopEntry({ exec: "/a\\b c" }), "Exec"), '"/a\\\\\\\\b c" --hidden');
});

test("turning it on writes the entry; off removes it; off again is fine", async () => {
  const home = await mkdtemp(join(tmpdir(), "sochen autostart é-"));
  // XDG autostart is Linux only: the program paths are Linux paths on every test system.
  const env = { APPIMAGE: "/home/ada/Apps/sochen board é/sochen-board-0.1.0-x86_64.AppImage", APPDIR: "/tmp/.mount_t" };
  const file = join(home, ".config", "autostart", AUTOSTART_FILE);

  assert.equal(await setXdgAutostart(true, { env, home, execPath: "/tmp/.mount_t/sochen-board" }), file);
  const text = readFileSync(file, "utf8");
  assert.equal(lineOf(text, "Exec"), `"${env.APPIMAGE}" --hidden`);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o644);
  assert.equal(existsSync(`${file}.tmp`), false);

  await setXdgAutostart(false, { env, home });
  assert.equal(existsSync(file), false);
  await setXdgAutostart(false, { env, home });
  assert.equal(existsSync(file), false);
});

test("applying the setting goes to the right place per platform, and a failure is only logged", async () => {
  const home = await mkdtemp(join(tmpdir(), "sochen-autostart-"));
  const calls = [];
  const electronLogin = (o) => calls.push(o);

  await applyLoginItem(true, { support: { kind: "xdg" }, electronLogin, env: {}, home, execPath: "/usr/bin/sochen-board" });
  assert.ok(existsSync(join(home, ".config", "autostart", AUTOSTART_FILE)));
  assert.deepEqual(calls, [], "Linux never calls Electron's login item, which does nothing there");

  await applyLoginItem(true, { support: { kind: "electron" }, electronLogin });
  await applyLoginItem(false, { support: { kind: "electron" }, electronLogin });
  assert.deepEqual(calls, [{ openAtLogin: true, args: ["--hidden"] }, { openAtLogin: false, args: ["--hidden"] }]);

  await applyLoginItem(true, { support: { kind: null }, electronLogin });
  assert.equal(calls.length, 2, "the portable copy registers nothing");

  const logged = [];
  await applyLoginItem(true, { support: { kind: "electron" }, electronLogin: () => { throw new Error("denied"); }, log: (l) => logged.push(l) });
  assert.deepEqual(logged, ["start at login: denied"]);
});

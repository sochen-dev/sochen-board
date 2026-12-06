/**
 * Starts the real app on a throwaway data folder, opens the browser, and
 * checks what the unit tests cannot: that a tab loads, a hidden tab sleeps,
 * a blocked address is refused, a request to one of the board's own ports is
 * cancelled, a popup becomes a tab, a download waits for a yes, and the
 * app's own window still works. Local fixture pages only; no network.
 *
 *   node scripts/browser-check.mjs            (under xvfb-run on a machine with no display)
 *
 * Exits 1 when any check fails. Nothing here is part of the app.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launch, prepare, until, whenShown } from "./bench/launch.mjs";
import { startFixtures } from "./bench/browser-fixtures.mjs";

if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !process.env.SOCHEN_BENCH_XVFB) {
  const r = spawnSync("xvfb-run", ["-a", "-s", "-screen 0 1600x1000x24", process.execPath, ...process.argv.slice(1)], { stdio: "inherit", env: { ...process.env, SOCHEN_BENCH_XVFB: "1" } });
  process.exit(r.status ?? 1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
};

const root = mkdtempSync(join(tmpdir(), "sochen-browser-check-"));
const fixtures = await startFixtures();
const data = await prepare(join(root, "run"));
const downloads = join(root, "run", "home", "Downloads");
mkdirSync(downloads, { recursive: true });
writeFileSync(join(root, "run", "config", "user-dirs.dirs"), `XDG_DOWNLOAD_DIR="${downloads}"\n`);
// A short sleep, so a hidden tab is discarded within the check.
const app = await launch(data, { inspect: true, args: [] });
const { page, main } = app;

const view = async () => (await page.eval(`window.sochen.browserState()`)).view;
const act = (spec) => page.eval(`window.sochen.browserDo(${JSON.stringify(spec)})`);
const answer = (id, choice) => page.eval(`window.sochen.browserAnswer(${JSON.stringify({ id, choice })})`);
const key = async (k, code, vk, modifiers = 0) => {
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, modifiers, windowsVirtualKeyCode: vk });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, modifiers, windowsVirtualKeyCode: vk });
};
const tabNamed = async (re, { timeout = 15_000 } = {}) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const t = (await view()).tabs.find((x) => re.test(x.title) || re.test(x.url));
    if (t) return t;
    await sleep(100);
  }
  return null;
};
// Run code in the main process (the inspector); ESM, so electron comes by import().
const inMain = (code) => main.eval(`(async () => { const electron = process.getBuiltinModule("node:module").createRequire("/x.cjs")("electron"); ${code} })()`);

try {
  await whenShown(page, ".timeline h1");
  // Ctrl B opens the browser beside the page.
  await sleep(1500);
  await key("b", "KeyB", 66, 2);
  await until(page, `document.querySelector(".browser-pane") !== null`, { timeout: 15_000 });
  check("Ctrl B opens the browser beside the page", true);
  let v = await view();
  check("it opens with one empty tab", v.tabs.length === 1 && v.tabs[0].url === "");

  // An http fixture page is refused until the person allows it for this run.
  const first = `${fixtures.origin}/page/1`;
  await act({ action: "go", text: first });
  v = await view();
  check("an http address stops at a page asking first", v.tabs[0].page?.kind === "http", v.tabs[0].page?.kind);
  check("the tab's native view is not made yet", (await inMain(`return electron.webContents.getAllWebContents().filter((w) => w.getURL().startsWith(${JSON.stringify(fixtures.origin)})).length`)) === 0);
  await act({ action: "httpAllow" });
  const t1 = await tabNamed(/Fixture 1/);
  check("after the yes, a tab loads the page", Boolean(t1), t1?.title);
  check("its address bar shows the real origin", Boolean(t1) && t1.origin === `127.0.0.1:${fixtures.port}`);

  // The tab is on the browser's session, with no preload.
  const facts = await inMain(`
    const all = electron.webContents.getAllWebContents();
    const tab = all.find((w) => w.getURL().includes("/page/1"));
    const app = all.find((w) => w.getURL().includes("view=full"));
    return {
      tabSession: tab?.session === electron.session.fromPartition("sochen-browser"),
      tabIsDefault: tab?.session === electron.session.defaultSession,
      appSession: app?.session === electron.session.defaultSession,
      appOnBrowser: app?.session === electron.session.fromPartition("sochen-browser"),
      persistent: electron.session.fromPartition("sochen-browser").storagePath,
      prefs: tab?.getLastWebPreferences?.() ?? null,
    };`);
  check("the tab is on the browser's session, not the app's", facts.tabSession && !facts.tabIsDefault);
  check("the app's window is on the default session, not the browser's", facts.appSession && !facts.appOnBrowser);
  check("the browser's session is in memory (no storage path)", !facts.persistent, String(facts.persistent));
  check("tab preferences are forced", facts.prefs?.sandbox === true && facts.prefs?.contextIsolation === true && !facts.prefs?.nodeIntegration && !facts.prefs?.preload && facts.prefs?.webviewTag === false, JSON.stringify(facts.prefs && { s: facts.prefs.sandbox, c: facts.prefs.contextIsolation, n: facts.prefs.nodeIntegration, p: facts.prefs.preload }));

  // Blocked addresses and external links.
  await act({ action: "new" });
  for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "chrome://gpu"]) {
    const r = await act({ action: "go", text: bad });
    const v2 = await view();
    check(`typing ${bad} is refused`, Boolean(r.error) || v2.tabs.find((t) => t.id === v2.active)?.page?.kind === "blocked", r.error ?? "blocked page");
  }

  // Links on a page: mailto and slack ask first, file and javascript do nothing.
  await act({ action: "go", text: `${fixtures.origin}/links` });
  await act({ action: "httpAllow" });
  const links = await tabNamed(/^Links$/);
  check("a links page loads", Boolean(links));
  const click = (id) => inMain(`const w = electron.webContents.getAllWebContents().find((x) => x.getURL().includes("/links")); await w.executeJavaScript(${JSON.stringify(`document.getElementById("${id}").click()`)}, true);`);
  const sendClick = async (selector, urlPart) => {
    await inMain(`
      const w = electron.webContents.getAllWebContents().find((x) => x.getURL().includes(${JSON.stringify(urlPart)}));
      const r = await w.executeJavaScript(${JSON.stringify(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2)]; })()`)});
      w.sendInputEvent({ type: "mouseDown", x: r[0], y: r[1], button: "left", clickCount: 1 });
      w.sendInputEvent({ type: "mouseUp", x: r[0], y: r[1], button: "left", clickCount: 1 });`);
  };
  // Remember what a launch would do: shell.openExternal is replaced for this run, so nothing leaves the check.
  await inMain(`globalThis.__opened = []; const { shell } = electron; shell.openExternal = async (u) => { globalThis.__opened.push(u); };`);
  await sendClick("#mail", "/links");
  await sleep(600);
  v = await view();
  let prompt = v.prompts.find((p) => p.kind === "external");
  check("clicking a mailto: link asks first, showing the whole address and its scheme", Boolean(prompt) && prompt.scheme === "mailto" && prompt.url.startsWith("mailto:someone@example.test"), prompt?.url);
  check("nothing was opened yet", (await inMain(`return globalThis.__opened.length`)) === 0);
  await answer(prompt.id, "cancel");
  check("'Don't open' opens nothing", (await inMain(`return globalThis.__opened.length`)) === 0);
  await sendClick("#slack", "/links");
  await sleep(500);
  prompt = (await view()).prompts.find((p) => p.kind === "external");
  check("a slack: link asks too, every time", prompt?.scheme === "slack");
  await answer(prompt.id, "open");
  await sleep(300);
  check("'Open it' launches exactly that address", JSON.stringify(await inMain(`return globalThis.__opened`)) === JSON.stringify(["slack://channel?team=T1&id=C1"]));
  await sendClick("#file", "/links");
  await sendClick("#js", "/links");
  await sleep(600);
  v = await view();
  check("file: and javascript: links open nothing and ask nothing", !v.prompts.length && !(await inMain(`return globalThis.__opened.length > 1`)));
  check("the page did not run the javascript: link", !v.tabs.some((t) => t.title === "ran"));

  // A request to one of the board's own ports is cancelled.
  const output = app.output.join("");
  const pagesPort = /pages https?:\/\/[^:\s]+:(\d+)/.exec(output)?.[1];
  check("the board's pages port is known", Boolean(pagesPort), pagesPort);
  await act({ action: "go", text: `${fixtures.origin}/probe?port=${pagesPort}` });
  await act({ action: "httpAllow" });
  const probe = await tabNamed(/^Probe/);
  await sleep(1500);
  v = await view();
  const probed = v.tabs.find((t) => t.title.startsWith("Probe"));
  check("a page fetching the board's own port is cancelled", probed?.title === "Probe blocked", probed?.title);

  // The same page aimed at an ordinary local port gets through, so the line above is the board's rule and not a broken fetch.
  await act({ action: "go", text: `${fixtures.origin}/probe?port=${fixtures.port}` });
  await act({ action: "httpAllow" });
  await sleep(1500);
  const control = (await view()).tabs.find((t) => t.title.startsWith("Probe"));
  check("control: a fetch to a port that is not the board's goes through", control?.title === "Probe reached", control?.title);

  // Popups: one needs a click and becomes a tab; the opener hears from it.
  await act({ action: "go", text: `${fixtures.origin}/popup` });
  await act({ action: "httpAllow" });
  await tabNamed(/Popup opener/);
  await sleep(1200);
  v = await view();
  check("a popup nobody clicked for is refused", !v.tabs.some((t) => /Fixture 77/.test(t.title)), v.tabs.map((t) => t.title).join(" | "));
  await sendClick("#go", "/popup");
  const child = await tabNamed(/Child/, { timeout: 5_000 });
  check("a clicked popup becomes a tab in the browser", Boolean(child) && child.popup, child?.title);
  await sleep(2500);
  v = await view();
  const opener = v.tabs.find((t) => /Opener got|Popup opener/.test(t.title));
  check("an OAuth-style popup can tell its opener, then closes itself", opener?.title === "Opener got hello" && !v.tabs.some((t) => t.popup), opener?.title);

  // Downloads wait for a yes and land only in Downloads.
  await act({ action: "go", text: `${fixtures.origin}/download` });
  await act({ action: "httpAllow" });
  await sleep(1000);
  v = await view();
  prompt = v.prompts.find((p) => p.kind === "download");
  check("a download asks first with the file name", Boolean(prompt) && /notes\.txt$/.test(prompt.name) && !/[\\/]/.test(prompt.name), `${prompt?.name} (page asked for ../../notes.txt)`);
  console.log("      Downloads before yes:", JSON.stringify(readdirSync(downloads).map((n) => [n, statSync(join(downloads, n)).size])));
  check("nothing saved before the yes", !existsSync(join(downloads, prompt?.name ?? "x")));
  if (prompt) await answer(prompt.id, "save");
  await sleep(1500);
  const saved = (await inMain(`return electron.app.getPath("downloads")`));
  check("after the yes it is in the Downloads folder, under a safe name", saved === downloads && existsSync(join(saved, prompt.name)), saved);

  // Asking for notifications and location: the first asks the person (the camera asks the same way, but this machine has none to test with); location is refused outright.
  await act({ action: "go", text: `${fixtures.origin}/ask` });
  await act({ action: "httpAllow" });
  await tabNamed(/^Ask/);
  await sendClick("#note", "/ask");
  await sleep(800);
  prompt = (await view()).prompts.find((p) => p.kind === "permission");
  console.log("      after cam click:", JSON.stringify((await view()).tabs.map((t) => t.title)), JSON.stringify((await view()).prompts));
  check("a page asking to show notifications is asked about, naming the site", Boolean(prompt) && /notif/i.test(JSON.stringify(prompt)), JSON.stringify(prompt)?.slice(0, 160));
  if (prompt) await answer(prompt.id, "deny");
  await sleep(500);
  await sendClick("#geo", "/ask");
  await sleep(800);
  const geo = (await view()).tabs.find((t) => /^Ask|geo/.test(t.title));
  check("location is refused without asking", !(await view()).prompts.length && /geo [123]/.test(geo?.title ?? ""), geo?.title);

  // A page asking for full screen must not take over the window or cover the app's controls.
  await act({ action: "go", text: `${fixtures.origin}/full` });
  await act({ action: "httpAllow" });
  await tabNamed(/^Full/);
  await sendClick("#go", "/full");
  await sleep(1200);
  const fs = await inMain(`
    const w = electron.BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes("view=full"));
    const [cw, ch] = w.getContentSize();
    const tab = w.contentView.children.map((c) => c.getBounds());
    return { windowFullScreen: w.isFullScreen(), content: [cw, ch], views: tab };`);
  console.log("      full-screen request:", JSON.stringify(fs));
  check("a page's full screen request leaves the app window as it was", fs.windowFullScreen === false);
  const topBar = await page.eval(`Math.round(document.querySelector(".browser-pane")?.getBoundingClientRect().top ?? -1)`);
  const covering = fs.views.filter((b) => b.x <= 0 && b.y <= 0 && b.width >= fs.content[0] && b.height >= fs.content[1]);
  check("no tab view covers the whole window (the address bar stays reachable)", covering.length === 0, JSON.stringify(fs.views));
  await act({ action: "go", text: `${fixtures.origin}/page/3` });

  // The app's own window still works.
  await key("k", "KeyK", 75, 2);
  const switcher = await until(page, `document.querySelector(".switcher input") !== null`, { timeout: 5_000 }).catch(() => false);
  check("the app's own window still takes keys (Ctrl K)", Boolean(switcher));
  await key("Escape", "Escape", 27);

  // Sleep: close the dock, hidden tabs go to sleep after the minutes set, and come back when shown.
  await page.eval(`window.sochen.browserSettings({ discardMinutes: 1 })`);
  await act({ action: "go", id: v.tabs[0].id, text: `${fixtures.origin}/page/2` });
  await act({ action: "httpAllow", id: v.tabs[0].id });
  await tabNamed(/Fixture 2/);
  await key("b", "KeyB", 66, 2);
  await sleep(500);
  const live = async () => inMain(`return electron.webContents.getAllWebContents().filter((w) => w.getURL().startsWith(${JSON.stringify(fixtures.origin)})).length`);
  const liveBefore = await live();
  check("closing the browser leaves its tabs alive but hidden at first", liveBefore > 0, `${liveBefore} live`);
  const vis = await inMain(`const w = electron.webContents.getAllWebContents().find((x) => x.getURL().includes("/page/2")); return await w.executeJavaScript("document.visibilityState");`);
  check("a hidden tab's page is told it is hidden (so it is throttled)", vis === "hidden", vis);
  console.log("waiting 70 s for the sleep timer…");
  await sleep(70_000);
  const liveAfter = await live();
  v = await view();
  check("after the minutes set, hidden tabs are discarded", liveAfter === 0 && v.tabs.every((t) => t.discarded || !t.url), `${liveAfter} live; ${v.tabs.filter((t) => t.discarded).length} asleep`);
  await key("b", "KeyB", 66, 2);
  await until(page, `document.querySelector(".browser-pane") !== null`, { timeout: 10_000 });
  await sleep(2500);
  check("showing the browser again loads the active tab", (await live()) >= 1, `${await live()} live`);
} catch (err) {
  console.log(`ERROR  ${err.stack ?? err}`);
  failures++;
} finally {
  const lines = app.output.join("").split("\n").filter((l) => /browser:/.test(l)); if (lines.length) console.log("main log:\n  " + lines.slice(-15).join("\n  "));
  await app.close();
  await fixtures.close();
  rmSync(root, { recursive: true, force: true });
}
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);

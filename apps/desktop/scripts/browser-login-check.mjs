/**
 * Proves that signing in works in the real app, against sites that behave
 * like real sign-in, all on this computer. Nothing here talks to a real
 * site or submits to a real form.
 *
 *   node scripts/browser-login-check.mjs      (under xvfb-run on a machine with no display)
 *
 * What it sets up:
 *  - a throwaway certificate authority and two leaf certificates, for
 *    app.test and id.test. The authority is added to the temporary HOME's
 *    NSS database (~/.pki/nssdb, with certutil), which is where Chromium on
 *    Linux looks for extra trusted roots. Certificate checking is never
 *    switched off: no ignore flag, no bypass. The pages load over a
 *    certificate the browser verified.
 *  - the two names point at 127.0.0.1 through Chromium's host-resolver-rules,
 *    given by this script only. The board's rule that a page on the
 *    internet may not reach this computer therefore applies to them, as it
 *    would to a name pointing at a person's own machine, and the script
 *    answers the "blocked" notice the way a person does: the button in the
 *    app's own bar, "Allow for this site, this run". (A real sign-in site
 *    is on a public address and meets no such notice.)
 *  - both fixtures listen on one non-board port. Typed keys and clicks go
 *    to the tab as input events; the clipboard is the real clipboard.
 *
 * Exits 1 when any check fails. Nothing here is part of the app.
 */
import { spawnSync } from "node:child_process";
import { createServer } from "node:https";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecureContext } from "node:tls";
import { randomBytes } from "node:crypto";
import { launch, prepare, until, whenShown } from "./bench/launch.mjs";

if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !process.env.SOCHEN_BENCH_XVFB) {
  const r = spawnSync("xvfb-run", ["-a", "-s", "-screen 0 3200x2000x24", process.execPath, ...process.argv.slice(1)], { stdio: "inherit", env: { ...process.env, SOCHEN_BENCH_XVFB: "1" } });
  process.exit(r.status ?? 1);
}
if (process.platform !== "linux") {
  console.log("SKIP  this check uses Linux's certificate database (NSS) and xvfb");
  process.exit(0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
};
const fact = (text) => console.log(`FACT  ${text}`);

const SHOT = process.env.SOCHEN_LOGIN_SHOT || "/tmp/claude-0/-home-user/f7c4714c-de3a-551b-865d-f2328b023392/scratchpad/browser-login.png";
const APP_HOST = "app.test";
const ID_HOST = "id.test";
const UNTRUSTED_HOST = "untrusted.test";
const USER = "alice";
const PASS = "fixture-pass-1";

const root = mkdtempSync(join(tmpdir(), "sochen-login-check-"));

// ── Certificates: a throwaway authority and a leaf for each name ─────

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(" ")} failed: ${r.stderr || r.error}`);
  return r.stdout;
}
function makeCertificates(dir) {
  mkdirSync(dir, { recursive: true });
  const p = (n) => join(dir, n);
  sh("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", p("ca.key"), "-out", p("ca.crt"), "-subj", "/CN=Sochen login check CA", "-days", "2", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"]);
  const leaves = {};
  for (const name of [APP_HOST, ID_HOST, UNTRUSTED_HOST]) {
    sh("openssl", ["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", p(`${name}.key`), "-out", p(`${name}.csr`), "-subj", `/CN=${name}`]);
    writeFileSync(p(`${name}.ext`), `subjectAltName=DNS:${name}\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n`);
    // The control host's certificate is signed by a second authority that is never trusted anywhere.
    const trusted = name !== UNTRUSTED_HOST;
    if (!trusted) sh("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", p("other-ca.key"), "-out", p("other-ca.crt"), "-subj", "/CN=Not trusted CA", "-days", "2", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"]);
    sh("openssl", ["x509", "-req", "-in", p(`${name}.csr`), "-CA", p(trusted ? "ca.crt" : "other-ca.crt"), "-CAkey", p(trusted ? "ca.key" : "other-ca.key"), "-CAcreateserial", "-out", p(`${name}.crt`), "-days", "2", "-extfile", p(`${name}.ext`)]);
    leaves[name] = createSecureContext({ key: readFileSync(p(`${name}.key`)), cert: readFileSync(p(`${name}.crt`)) });
  }
  return { ca: p("ca.crt"), leaves };
}
/** Put the authority into the temporary HOME's NSS database, where Chromium reads trusted roots on Linux. */
function trustAuthority(home, caFile) {
  const db = join(home, ".pki", "nssdb");
  mkdirSync(db, { recursive: true });
  sh("certutil", ["-N", "-d", `sql:${db}`, "--empty-password"]);
  sh("certutil", ["-A", "-d", `sql:${db}`, "-n", "sochen login check CA", "-t", "C,,", "-i", caFile]);
}

// ── The fixture sites ────────────────────────────────────────────────

const page = (title, body, script = "") => `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui,sans-serif;margin:32px;background:#f6f7f9;color:#111">${body}<script>${script}</script>`;
const cookiesOf = (req) => Object.fromEntries(String(req.headers.cookie ?? "").split(/;\s*/).filter(Boolean).map((c) => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)]));
const readBody = (req) => new Promise((resolve) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => resolve(b)); });

async function startSites(certs) {
  const sessions = new Map(); // app session id → user
  const idSessions = new Map(); // id session → user
  const codes = new Map(); // one-time code → user
  const log = []; // what each server saw, for the report
  let origins = null;
  const mint = (kind) => `${kind}-${randomBytes(12).toString("hex")}`;
  const server = createServer({ SNICallback: (name, cb) => cb(null, certs.leaves[name] ?? certs.leaves[APP_HOST]) }, async (req, res) => {
    const host = String(req.headers.host ?? "").split(":")[0];
    const url = new URL(req.url, origins.app);
    const send = (body, status = 200, headers = {}) => res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers }).end(body);
    const redirect = (to, headers = {}) => res.writeHead(302, { location: to, "cache-control": "no-store", ...headers }).end();
    const jar = cookiesOf(req);
    log.push(`${host} ${req.method} ${url.pathname}`);

    if (host === APP_HOST) {
      const user = sessions.get(jar.sid) ?? null;
      switch (url.pathname) {
        case "/start": {
          const state = mint("state");
          return redirect(`${origins.id}/login?state=${state}&return=${encodeURIComponent(`${origins.app}/callback`)}`, { "set-cookie": `oauth_state=${state}; Path=/; Secure; HttpOnly; SameSite=Lax` });
        }
        case "/callback": {
          const who = codes.get(url.searchParams.get("code"));
          if (!who || jar.oauth_state !== url.searchParams.get("state")) return send(page("Callback refused", "<h1>Callback refused</h1>"), 400);
          codes.delete(url.searchParams.get("code"));
          const sid = mint("sid");
          sessions.set(sid, who);
          return redirect("/me", { "set-cookie": [`sid=${sid}; Path=/; Secure; HttpOnly; SameSite=Lax`, "oauth_state=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax"] });
        }
        case "/exchange": {
          const who = codes.get(JSON.parse((await readBody(req)) || "{}").code);
          if (!who) return send("{}", 400, { "content-type": "application/json" });
          const sid = mint("sid");
          sessions.set(sid, who);
          return send(JSON.stringify({ ok: true }), 200, { "content-type": "application/json", "set-cookie": `sid=${sid}; Path=/; Secure; HttpOnly; SameSite=Lax` });
        }
        case "/me.json":
          return send(JSON.stringify({ user }), 200, { "content-type": "application/json" });
        case "/me":
          return send(
            page(
              user ? `Me: signed in as ${user}` : "Me: signed out",
              user ? `<h1>Signed in as ${user}</h1><p>Session cookie arrived over https.</p><p id=ls></p>` : "<h1>Signed out</h1><p><a href=/start>Sign in</a></p>",
              user ? `try { const k = "token-" + location.host; if (!localStorage.getItem(k)) localStorage.setItem(k, "ls-${randomBytes(6).toString("hex")}"); document.getElementById("ls").textContent = "local storage: " + localStorage.getItem(k); } catch (e) {}` : "",
            ),
          );
        case "/frame":
          return send(
            page("Frame: waiting", `<h1>Session check</h1><iframe src="${origins.id}/session-check" style="width:420px;height:80px"></iframe>`, `addEventListener("message", (e) => { if (e.origin === ${JSON.stringify(origins.id)}) document.title = "Frame: " + e.data; });`),
          );
        case "/popup-login":
          return send(
            page(
              "Popup: waiting",
              `<h1>Sign in with a pop-up</h1><button id=go style="font-size:20px;padding:10px 18px">Sign in</button>`,
              `const idOrigin = ${JSON.stringify(origins.id)};
               document.getElementById("go").onclick = () => { window.open(idOrigin + "/login?mode=popup&opener=" + encodeURIComponent(location.origin), "signin", "popup,width=460,height=520"); };
               addEventListener("message", async (e) => {
                 if (e.origin !== idOrigin || !e.data || !e.data.code) return;
                 await fetch("/exchange", { method: "POST", body: JSON.stringify({ code: e.data.code }) });
                 const me = await (await fetch("/me.json")).json();
                 document.title = "Popup: " + (me.user ? "signed in as " + me.user : "signed out");
               });`,
            ),
          );
        case "/paste":
          return send(page("Code: none yet", `<h1>Enter the one-time code</h1><input id=code autocomplete=one-time-code style="font-size:22px;width:360px;padding:8px">`, `const f = document.getElementById("code"); f.addEventListener("input", () => { document.title = "Code: " + f.value; });`));
        case "/passkey":
          return send(
            page(
              "Passkey: checking",
              "<h1>Passkey facts</h1>",
              `(async () => {
                 const out = { secure: isSecureContext, publicKeyCredential: typeof PublicKeyCredential !== "undefined", credentials: Boolean(navigator.credentials) };
                 try { out.platformAuthenticator = typeof PublicKeyCredential !== "undefined" ? await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable() : null; } catch (e) { out.platformAuthenticator = "error: " + e.message; }
                 try { out.conditionalMediation = typeof PublicKeyCredential !== "undefined" && PublicKeyCredential.isConditionalMediationAvailable ? await PublicKeyCredential.isConditionalMediationAvailable() : null; } catch (e) { out.conditionalMediation = "error: " + e.message; }
                 out.hid = "hid" in navigator; out.usb = "usb" in navigator;
                 document.title = "Passkey: " + JSON.stringify(out);
               })();`,
            ),
          );
        default:
          return send(page("Home", `<h1>app.test</h1><p><a href=/me>me</a></p>`));
      }
    }

    if (host === ID_HOST) {
      const idUser = idSessions.get(jar.idsess) ?? null;
      switch (url.pathname) {
        case "/login": {
          if (req.method === "POST") {
            const f = new URLSearchParams(await readBody(req));
            if (f.get("username") !== USER || f.get("password") !== PASS) return send(page("Sign in failed", "<h1>Wrong name or password</h1>"), 401);
            const sess = mint("idsess");
            idSessions.set(sess, USER);
            const code = mint("code");
            codes.set(code, USER);
            // The cookies a real identity site sets: one for frames on other sites (SameSite=None), one that is not (Lax).
            const cookies = [`idsess=${sess}; Path=/; Secure; HttpOnly; SameSite=None`, `idlax=${sess}; Path=/; Secure; HttpOnly; SameSite=Lax`];
            if (f.get("mode") === "popup") {
              const opener = f.get("opener");
              if (opener !== origins.app) return send("bad opener", 400);
              return send(page("Signed in", `<p>Signed in. Closing.</p>`, `opener.postMessage({ code: ${JSON.stringify(code)} }, ${JSON.stringify(origins.app)}); window.close();`), 200, { "set-cookie": cookies });
            }
            if (f.get("return") !== `${origins.app}/callback`) return send("bad return address", 400);
            return redirect(`${f.get("return")}?code=${code}&state=${encodeURIComponent(f.get("state") ?? "")}`, { "set-cookie": cookies });
          }
          const q = url.searchParams;
          return send(
            page(
              "Sign in",
              `<h1>Sign in to id.test</h1>
               <form method=post action=/login>
                 <input type=hidden name=state value="${(q.get("state") ?? "").replace(/[^\w-]/g, "")}">
                 <input type=hidden name=return value="${(q.get("return") ?? "").replace(/[^\w:/.%-]/g, "")}">
                 <input type=hidden name=mode value="${q.get("mode") === "popup" ? "popup" : ""}">
                 <input type=hidden name=opener value="${(q.get("opener") ?? "").replace(/[^\w:/.%-]/g, "")}">
                 <p><input id=username name=username autocomplete=username placeholder="name" style="font-size:20px;padding:8px;width:300px"></p>
                 <p><input id=password name=password type=password autocomplete=current-password placeholder="password" style="font-size:20px;padding:8px;width:300px"></p>
                 <p><button id=submit type=submit style="font-size:20px;padding:8px 18px">Sign in</button></p>
               </form>`,
            ),
          );
        }
        case "/session-check": {
          // The page a site puts in a frame to ask the identity site "is this person signed in?".
          const lax = Boolean(idSessions.get(jar.idlax));
          return send(
            page("Session check", `<p>none=${idUser ? "yes" : "no"} lax=${lax ? "yes" : "no"}</p>`, `parent.postMessage("none=${idUser ? "yes" : "no"} lax=${lax ? "yes" : "no"}", ${JSON.stringify(origins.app)});`),
          );
        }
        default:
          return send(page("Identity", "<h1>id.test</h1>"));
      }
    }
    return send("unknown host", 404);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  origins = { app: `https://${APP_HOST}:${port}`, id: `https://${ID_HOST}:${port}` };
  return { origins, port, sessions, idSessions, log, close: () => new Promise((r) => server.close(r)) };
}

// ── Run ──────────────────────────────────────────────────────────────

const pki = makeCertificates(join(root, "pki"));
const sites = await startSites(pki);
const data = await prepare(join(root, "run"));
trustAuthority(data.env.HOME, pki.ca);
const { origins } = sites;
const launchArgs = [`--host-resolver-rules=MAP ${APP_HOST} 127.0.0.1, MAP ${ID_HOST} 127.0.0.1, MAP ${UNTRUSTED_HOST} 127.0.0.1`, "--force-device-scale-factor=2", "--no-proxy-server"];

let app = null;
let page_ = null;
let main = null;
const view = async () => (await page_.eval(`window.sochen.browserState()`)).view;
const act = (spec) => page_.eval(`window.sochen.browserDo(${JSON.stringify(spec)})`);
const key = async (k, code, vk, modifiers = 0) => {
  await page_.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, modifiers, windowsVirtualKeyCode: vk });
  await page_.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, modifiers, windowsVirtualKeyCode: vk });
};
const inMain = (code) => main.eval(`(async () => { const electron = process.getBuiltinModule("node:module").createRequire("/x.cjs")("electron"); ${code} })()`);
/** Run a function in the main process with `electron` and one argument. */
const inMainFn = (fn, arg = null) => inMain(`return await (${fn})(${JSON.stringify(arg)})`);
const tabWhere = async (test, { timeout = 15_000 } = {}) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const t = (await view()).tabs.find(test);
    if (t) return t;
    await sleep(100);
  }
  return null;
};
const titled = (re, o) => tabWhere((t) => re.test(t.title), o);
const activeTab = async () => { const v = await view(); return v.tabs.find((t) => t.id === v.active); };
/** The person's answer to "a page on the internet tried to reach this computer": the button in the app's own bar. */
let noticesAnswered = 0;
const answerNotices = async (settle = 700) => {
  for (let quiet = 0; quiet < 2; ) {
    const v = await view();
    const mine = v.notices.filter((n) => n.site);
    if (!mine.length) quiet++;
    else {
      quiet = 0;
      for (const n of mine) {
        await act({ action: "privateAllow", notice: n.id });
        noticesAnswered++;
      }
    }
    await sleep(settle);
  }
};

// Everything that sends input to a tab goes through the main process, onto the tab's own contents.
const HELPERS = `
  globalThis.__t = {
    find: (part) => electron.webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL().includes(part) && !w.getURL().includes("view=")).at(-1),
    async rect(w, sel) { return await w.executeJavaScript("(() => { const b = document.querySelector(" + JSON.stringify(sel) + ").getBoundingClientRect(); return [Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2)]; })()"); },
    async click(part, sel, button = "left") {
      const w = this.find(part); const [x, y] = await this.rect(w, sel);
      w.focus();
      w.sendInputEvent({ type: "mouseMove", x, y });
      w.sendInputEvent({ type: "mouseDown", x, y, button, clickCount: 1 });
      w.sendInputEvent({ type: "mouseUp", x, y, button, clickCount: 1 });
    },
    type(part, text) {
      const w = this.find(part);
      for (const ch of text) { for (const type of ["keyDown", "char", "keyUp"]) w.sendInputEvent({ type, keyCode: ch }); }
    },
    press(part, keyCode, modifiers = []) {
      const w = this.find(part);
      w.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      if (keyCode === "Enter") w.sendInputEvent({ type: "char", keyCode: "\\r", modifiers });
      w.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    },
  };`;
const installHelpers = () => inMain(HELPERS + "return true;");
const click = (part, sel, button) => inMain(`await globalThis.__t.click(${JSON.stringify(part)}, ${JSON.stringify(sel)}, ${JSON.stringify(button ?? "left")}); return true;`);
const type = (part, text) => inMain(`globalThis.__t.type(${JSON.stringify(part)}, ${JSON.stringify(text)}); return true;`);
const press = (part, keyCode, modifiers = []) => inMain(`globalThis.__t.press(${JSON.stringify(part)}, ${JSON.stringify(keyCode)}, ${JSON.stringify(modifiers)}); return true;`);
const evalIn = (part, code) => inMain(`return await globalThis.__t.find(${JSON.stringify(part)}).executeJavaScript(${JSON.stringify(code)}, true)`);
const browserCookies = (filter = {}) => inMain(`return await electron.session.fromPartition("sochen-browser").cookies.get(${JSON.stringify(filter)})`);

async function start() {
  app = await launch(data, { inspect: true, args: launchArgs });
  page_ = app.page;
  main = app.main;
  await whenShown(page_, ".timeline h1");
  await sleep(1500);
  await key("b", "KeyB", 66, 2);
  await until(page_, `document.querySelector(".browser-pane") !== null`, { timeout: 15_000 });
  await installHelpers();
}
const stop = async () => {
  await app?.close();
  app = null;
};
const go = async (text) => {
  await act({ action: "go", text });
  await answerNotices();
};

/** Type the name and password into the sign-in page with key events, and press Enter. */
async function signInForm(part) {
  await titled(/^Sign in$/);
  await click(part, "#username");
  await type(part, USER);
  await click(part, "#password");
  await type(part, PASS);
  if (process.env.SOCHEN_LOGIN_DEBUG) console.log("typed:", JSON.stringify(await evalIn(part, `[document.getElementById("username").value, document.getElementById("password").value, document.activeElement.id]`)));
  await press(part, "Enter");
}

try {
  await start();
  const certProbe = readdirSync(join(data.env.HOME, ".pki", "nssdb")).join(",");
  console.log(`setup: authority in ${join(data.env.HOME, ".pki", "nssdb")} (${certProbe}); fixtures on ${origins.app} and ${origins.id}`);

  // Control: a certificate from an authority nobody trusts is refused, with no way to continue.
  await go(`https://${UNTRUSTED_HOST}:${sites.port}/me`);
  const bad = await tabWhere((t) => t.page?.kind === "error" && /certificate/i.test(t.page.title), { timeout: 10_000 });
  check("control: a certificate from an authority that is not trusted is refused, and the page offers no way past it", Boolean(bad) && !JSON.stringify(bad.page).match(/proceed|continue anyway|ignore/i), bad?.page?.title ?? JSON.stringify((await view()).tabs.map((t) => t.page)));
  check("control: the server never saw a request from it", !sites.log.some((l) => l.startsWith(`${UNTRUSTED_HOST} `)));

  // ── a. Redirect sign-in ────────────────────────────────────────────
  await act({ action: "go", text: `${origins.app}/me` });
  const first = await view();
  check("first visit: the board's own rule stops a public name that points at this computer, and says so", first.notices.some((n) => n.site === origins.app && /this computer/.test(n.reason)), JSON.stringify(first.notices.map((n) => n.reason)));
  await answerNotices();
  let me = await titled(/^Me: signed out/);
  check("app.test opens over https with the throwaway authority, no bypass (certificate verified)", Boolean(me) && me.secure, me?.title);
  const certErr = (await view()).tabs.find((t) => t.page?.kind === "error");
  check("no certificate error page was shown", !certErr, JSON.stringify(certErr?.page));

  // The identity site is its own site to the board's rule: the person opens it once and allows it, as for the first.
  await go(`${origins.id}/`);
  await go(`${origins.app}/start`);
  await sleep(1500);
  const loginTab = await titled(/^Sign in$/, { timeout: 20_000 });
  check("a. app.test/start redirects (302) to id.test/login", Boolean(loginTab) && loginTab.url.startsWith(`${origins.id}/login`), loginTab?.url);
  await answerNotices(400);
  await signInForm(ID_HOST);
  const signed = await titled(/^Me: signed in as alice/, { timeout: 20_000 });
  check("a. keys typed into the form, Enter: redirected back to app.test/callback, then /me says signed in", Boolean(signed) && signed.url === `${origins.app}/me`, `${signed?.title} ${signed?.url}`);
  const [sid] = await browserCookies({ name: "sid" });
  check("a. the session cookie is Secure, HttpOnly and SameSite=Lax, on app.test", Boolean(sid) && sid.secure && sid.httpOnly && sid.sameSite === "lax" && sid.domain.replace(/^\./, "") === APP_HOST, JSON.stringify(sid && { s: sid.secure, h: sid.httpOnly, ss: sid.sameSite, d: sid.domain }));
  check("a. the page's own script cannot read the HttpOnly cookie", !/sid=/.test(await evalIn("/me", "document.cookie")));
  const state = await browserCookies({ name: "oauth_state" });
  check("a. the Lax state cookie came back on the cross-site redirect and was cleared after", state.length === 0 && !sites.log.some((l) => l.includes("/callback") && false), `${state.length} left`);
  const appCookieValue = sid?.value;

  // ── b. A cross-site cookie read in a frame ─────────────────────────
  const idCookies = await browserCookies({ domain: ID_HOST });
  fact(`id.test cookies stored: ${idCookies.map((c) => `${c.name}(${c.sameSite}${c.secure ? ",secure" : ""})`).join(" ")}`);
  await go(`${origins.app}/frame`);
  const frameTab = await titled(/^Frame: none=/, { timeout: 15_000 });
  const fr = /none=(\w+) lax=(\w+)/.exec(frameTab?.title ?? "");
  check("b. a SameSite=None; Secure cookie of id.test is sent from a frame on app.test (third-party cookies work)", fr?.[1] === "yes", frameTab?.title);
  check("b. control: the SameSite=Lax cookie is not sent in that frame (as in any browser)", fr?.[2] === "no", frameTab?.title);
  const tp = await evalIn("/frame", `(async () => ({ hasStorageAccess: typeof document.hasStorageAccess, requestStorageAccess: typeof document.requestStorageAccess, cookieEnabled: navigator.cookieEnabled }))()`);
  fact(`third-party cookies: SameSite=None in a cross-site frame ${fr?.[1] === "yes" ? "ARE sent (not blocked by default)" : "are NOT sent (blocked by default)"}; ${JSON.stringify(tp)}`);
  const chromium = await inMain(`return process.versions.chrome + " / electron " + process.versions.electron`);
  fact(`engine: Chromium ${chromium}`);

  // ── e. Stays signed in while the app runs ──────────────────────────
  await go(`${origins.app}/me`);
  await titled(/^Me: signed in as alice/);
  const ls1 = await evalIn("/me", `document.getElementById("ls")?.textContent`);
  await page_.eval(`window.sochen.browserSettings({ discardMinutes: 1 })`);
  await key("b", "KeyB", 66, 2);
  await sleep(1200);
  await key("b", "KeyB", 66, 2);
  await until(page_, `document.querySelector(".browser-pane") !== null`, { timeout: 10_000 });
  await sleep(1500);
  await act({ action: "reload" });
  me = await titled(/^Me: signed in as alice/);
  check("e. close the browser (Ctrl B) and reopen: still signed in", Boolean(me), me?.title);
  const live = () => inMain(`return electron.webContents.getAllWebContents().filter((w) => w.getURL().startsWith(${JSON.stringify(origins.app)}) || w.getURL().startsWith(${JSON.stringify(origins.id)})).length`);
  await key("b", "KeyB", 66, 2);
  await sleep(500);
  console.log("waiting 70 s for the sleep timer…");
  await sleep(70_000);
  const liveAfter = await live();
  const asleep = (await view()).tabs.filter((t) => t.discarded).length;
  check("e. the hidden tab was discarded (its page is gone)", liveAfter === 0 && asleep >= 1, `${liveAfter} live, ${asleep} asleep`);
  await key("b", "KeyB", 66, 2);
  await until(page_, `document.querySelector(".browser-pane") !== null`, { timeout: 10_000 });
  me = await titled(/^Me: signed in as alice/, { timeout: 20_000 });
  check("e. shown again after being discarded: still signed in", Boolean(me), me?.title);
  await sleep(500);
  const ls2 = await evalIn("/me", `document.getElementById("ls")?.textContent`).catch(() => null);
  check("e. the site's local storage survived the discard too", Boolean(ls1) && ls1 === ls2, `${ls1} / ${ls2}`);
  await act({ action: "new", text: `${origins.app}/me?second` });
  await answerNotices(300);
  const second = await titled(/^Me: signed in as alice/);
  const tabsNow = (await view()).tabs.filter((t) => t.url.startsWith(origins.app));
  check("e. a second tab on app.test is signed in", Boolean(second) && tabsNow.length >= 2, `${tabsNow.length} tabs`);

  // The picture: the signed-in state, in the real window, at twice the pixel density.
  await sleep(800);
  const scale = await page_.eval(`window.devicePixelRatio`);
  let shot = spawnSync("import", ["-window", "root", SHOT]);
  // Keep the app's window, not the empty screen around it (the window's size is in points; the picture is at twice that).
  const box = await inMain(`const w = electron.BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes("view=full")); return w.getBounds()`);
  if (shot.status === 0) shot = spawnSync("convert", [SHOT, "-crop", `${box.width * scale}x${box.height * scale}+${box.x * scale}+${box.y * scale}`, "+repage", SHOT]);
  check("a screenshot of the signed-in window was saved", shot.status === 0 && existsSync(SHOT) && scale === 2, `${SHOT}, devicePixelRatio ${scale}`);

  // ── g. Passkeys and security keys ──────────────────────────────────
  await go(`${origins.app}/passkey`);
  const pk = await titled(/^Passkey: \{/);
  const facts = JSON.parse((pk?.title ?? "Passkey: {}").slice(9));
  check("g. the page can ask (PublicKeyCredential is present in an https page)", facts.publicKeyCredential === true, JSON.stringify(facts));
  fact(`passkeys: ${JSON.stringify(facts)}`);

  // ── Open in your browser: the honest way out for a site that refuses embedded browsers ──
  await go(`${origins.app}/me`);
  await inMain(`globalThis.__opened = []; electron.shell.openExternal = async (u) => { globalThis.__opened.push(u); }; return true;`);
  check("Open in your browser: the button is in the address bar", (await page_.eval(`document.querySelector('[aria-label="Open in your browser"]') !== null`)) === true);
  await act({ action: "openInBrowser" });
  await sleep(300);
  const opened = await inMain(`return globalThis.__opened`);
  check("Open in your browser: hands the tab's own https address to the system, once", opened.length === 1 && opened[0] === `${origins.app}/me`, JSON.stringify(opened));
  check("Open in your browser: the user agent is Electron's own (not disguised)", /Electron\//.test(await evalIn("/me", "navigator.userAgent")), (await evalIn("/me", "navigator.userAgent")).slice(0, 90));

  // ── Sign out of all sites, then c. the pop-up ──────────────────────
  const signOut = await act({ action: "signOutAll" });
  await sleep(300);
  await go(`${origins.app}/me`);
  const out = await titled(/^Me: signed out/);
  check("Sign out of all sites: the session is gone, tabs stay open", !signOut?.error && Boolean(out), signOut?.error ?? out?.title);
  check("Sign out of all sites: the app's own session was not touched (the window still works)", (await page_.eval(`document.querySelector(".timeline") !== null || document.querySelector(".browser-pane") !== null`)) === true);
  const afterOut = await browserCookies();
  check("Sign out of all sites: no cookie is left in the browser's session", afterOut.length === 0, afterOut.map((c) => c.name).join(","));

  await go(`${origins.app}/popup-login`);
  await titled(/^Popup: waiting/);
  await click("/popup-login", "#go");
  const popupTab = await tabWhere((t) => t.popup && /id\.test/.test(t.url), { timeout: 8_000 });
  check("c. a click opens id.test in a popup tab", Boolean(popupTab), popupTab?.url);
  await answerNotices(400);
  await signInForm(ID_HOST);
  const opener = await titled(/^Popup: signed in as alice/, { timeout: 20_000 });
  await sleep(500);
  const leftover = (await view()).tabs.filter((t) => t.popup);
  check("c. the popup posted to its opener and closed itself; the opener shows signed in", Boolean(opener) && leftover.length === 0, `${opener?.title}; ${leftover.length} popups left`);

  // ── d. Paste ───────────────────────────────────────────────────────
  await go(`${origins.app}/paste`);
  await titled(/^Code: none yet/);
  await inMain(`electron.clipboard.writeText("482913"); return true;`);
  await click("/paste", "#code");
  await press("/paste", "v", ["control"]);
  let pasted = await titled(/^Code: 482913$/, { timeout: 3_000 });
  check("d. a one-time code pasted with Ctrl V lands in the field", Boolean(pasted), (await activeTab()).title);
  await evalIn("/paste", `(() => { const f = document.getElementById("code"); f.value = ""; f.dispatchEvent(new Event("input", { bubbles: true })); f.focus(); })()`);
  await inMain(`electron.clipboard.writeText("771205"); return true;`);
  // The right-click menu: capture the menu the board builds, and choose Paste in it.
  await inMain(`
    const { Menu } = electron;
    if (!globalThis.__menus) {
      globalThis.__menus = [];
      const build = Menu.buildFromTemplate.bind(Menu);
      Menu.buildFromTemplate = (template) => { const m = build(template); globalThis.__menus.push(m); m.popup = () => {}; return m; };
    }
    globalThis.__menus.length = 0;
    return true;`);
  await click("/paste", "#code", "right");
  await sleep(600);
  const menuItems = await inMain(`return (globalThis.__menus.at(-1)?.items ?? []).map((i) => ({ role: i.role, label: i.label, enabled: i.enabled }))`);
  const pasteItem = menuItems.find((i) => i.role === "paste");
  check("d. the right-click menu in a text field offers Paste, enabled when the clipboard has text", Boolean(pasteItem) && pasteItem.enabled, JSON.stringify(menuItems.map((i) => `${i.role ?? i.label}:${i.enabled}`)));
  await inMain(`const m = globalThis.__menus.at(-1); const item = m.items.find((i) => i.role === "paste"); item.click({}, undefined, globalThis.__t.find("/paste")); return true;`);
  pasted = await titled(/^Code: 771205$/, { timeout: 3_000 });
  check("d. choosing Paste in the right-click menu fills the field", Boolean(pasted), (await activeTab()).title);

  // ── Sign in once more, for the quit check ──────────────────────────
  await go(`${origins.app}/start`);
  await signInForm(ID_HOST);
  me = await titled(/^Me: signed in as alice/, { timeout: 20_000 });
  const [sid2] = await browserCookies({ name: "sid" });
  const lsToken = await evalIn("/me", `localStorage.getItem("token-" + location.host)`);
  check("signed in again before quitting", Boolean(me) && Boolean(sid2));
  const secrets = [sid2?.value, lsToken, sid?.value, appCookieValue].filter(Boolean);
  const idCookie = (await browserCookies({ name: "idsess" }))[0]?.value;
  if (idCookie) secrets.push(idCookie);
  const userData = data.userData;
  const beforeQuit = listFiles(userData).length;

  // ── f. Forgotten on quit ───────────────────────────────────────────
  await stop();
  await sleep(1500);
  const files = listFiles(join(root, "run"));
  const browserDirs = files.filter((f) => /sochen-browser|\/Partitions\//i.test(f.path));
  check("f. no folder for the browser's session exists on disk", browserDirs.length === 0, browserDirs.slice(0, 3).map((f) => f.path).join(", "));
  const hits = files.filter((f) => !/\/home\/\.pki\//.test(f.path) && f.size < 50_000_000 && secrets.some((s) => contains(f.path, s)));
  check("f. none of this run's cookie or storage values is in any file on disk", hits.length === 0, hits.map((f) => f.path).join(", "));
  const hostHits = files.filter((f) => !/\/home\/\.pki\//.test(f.path) && f.size < 50_000_000 && [APP_HOST, ID_HOST].some((h) => contains(f.path, h)));
  check("f. the sites' names (app.test, id.test) are in no file on disk either", hostHits.length === 0, hostHits.map((f) => f.path.replace(root, "")).join(", "));
  check("f. control: the same scan does find a known word (the settings file's own)", files.some((f) => contains(f.path, "checkForUpdates")));
  const settingsFile = JSON.parse(readFileSync(join(userData, "settings.json"), "utf8"));
  check("f. the only browser data saved is the list of pinned addresses and settings", !settingsFile.browser || Object.keys(settingsFile.browser).every((k) => ["searchEngine", "searchCustom", "discardMinutes", "maxTabs", "pinned", "dockWidth"].includes(k)), JSON.stringify(settingsFile.browser));
  console.log(`      files under the app's data folder: ${beforeQuit}; none for the browser's session`);

  await start();
  await go(`${origins.app}/me`);
  const after = await titled(/^Me: (signed|)/, { timeout: 15_000 });
  check("f. started again on the same HOME: app.test/me shows signed out", /^Me: signed out/.test(after?.title ?? ""), after?.title);
  check("f. the certificate authority is still trusted from HOME (a restart needs no setup)", !(await view()).tabs.some((t) => t.page?.kind === "error"));
  const again = await browserCookies();
  check("f. the new run's browser session starts with no cookies", again.length === 0 || again.every((c) => c.name === "oauth_state"), again.map((c) => c.name).join(","));
} catch (err) {
  console.log(`ERROR  ${err.stack ?? err}`);
  failures++;
  if (process.env.SOCHEN_LOGIN_DEBUG) console.log("tabs:", JSON.stringify((await view().catch(() => ({ tabs: [] }))).tabs.map((t) => [t.title, t.url, t.page?.kind])), "\nserver saw:", sites.log.slice(-12).join(" | "));
} finally {
  const lines = (app?.output.join("") ?? "").split("\n").filter((l) => /browser:/.test(l));
  if (lines.length) console.log("main log:\n  " + lines.slice(-15).join("\n  "));
  console.log(`notices answered through the app's own bar: ${noticesAnswered}`);
  await stop();
  await sites.close();
  rmSync(root, { recursive: true, force: true });
}
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);

function listFiles(dir, out = []) {
  let names = [];
  try {
    names = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of names) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      out.push({ path: `${p}/`, size: 0 });
      listFiles(p, out);
    } else if (e.isFile()) out.push({ path: p, size: statSync(p).size });
  }
  return out.filter((f) => !f.path.endsWith("/") || true);
}
function contains(path, text) {
  if (path.endsWith("/")) return false;
  try {
    return readFileSync(path).includes(text);
  } catch {
    return false;
  }
}

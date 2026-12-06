/**
 * Small web pages served on this computer (127.0.0.1) for the browser's
 * checks and its benchmark: no network, nothing of anyone's. Every page
 * sets its title to say what happened, so a check can read the tab list.
 *
 *   /page/N        a page with some text and a clock that ticks each second
 *   /docs          a small documentation page (for screenshots)
 *   /links         links to mailto:, slack:, file: and javascript: addresses
 *   /popup         opens /opener-child from a click; the child tells the opener
 *   /probe?port=N  tries to fetch http://127.0.0.1:N/ and says if it got through
 *   /download      a file to download
 *   /full          goes full screen on a click
 *   /ask           asks for the camera and for notifications on a click
 */
import { createServer } from "node:http";

const page = (title, body, script = "") =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px sans-serif;margin:24px;background:#fff;color:#111">${body}<script>${script}</script>`;

export function startFixtures() {
  const hits = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    hits.push(`${req.method} ${url.pathname}`);
    const send = (body, type = "text/html; charset=utf-8", extra = {}) => res.writeHead(200, { "content-type": type, ...extra }).end(body);
    const m = /^\/page\/(\d+)$/.exec(url.pathname);
    if (m) {
      return send(
        page(
          `Fixture ${m[1]}`,
          `<h1>Fixture page ${m[1]}</h1><p id=clock>0</p>${"<p>Some words to fill the page.</p>".repeat(20)}`,
          `let n = 0; setInterval(() => { document.getElementById("clock").textContent = ++n; }, 1000);
           document.addEventListener("visibilitychange", () => { document.title = "Fixture ${m[1]} " + document.visibilityState; });`,
        ),
      );
    }
    if (url.pathname === "/docs") {
      return send(
        `<!doctype html><meta charset="utf-8"><title>Rate limits · Example docs</title><body style="font:15px/1.6 system-ui,sans-serif;margin:0;color:#1f2328">
         <header style="padding:14px 28px;border-bottom:1px solid #d8dee4;font-weight:600">Example docs</header>
         <main style="max-width:640px;padding:24px 28px"><h1 style="font-size:26px;margin:0 0 8px">Rate limits</h1>
         <p>Requests are limited per key. When a limit is reached the API answers <code>429</code> and a <code>Retry-After</code> header says how many seconds to wait.</p>
         <h2 style="font-size:18px">Retrying</h2><p>Wait for the number of seconds in the header, then try again. Back off further if the answer is still <code>429</code>.</p>
         <pre style="background:#f6f8fa;padding:12px;border-radius:6px">GET /v1/items\nRetry-After: 12</pre></main>`,
      );
    }
    if (url.pathname === "/links") {
      return send(
        page(
          "Links",
          `<a id=mail href="mailto:someone@example.test?subject=hi">mail</a> <a id=slack href="slack://channel?team=T1&id=C1">slack</a>
           <a id=file href="file:///etc/passwd">file</a> <a id=js href="javascript:document.title='ran'">js</a>
           <a id=blank href="/page/9" target="_blank">new tab</a> <button id=wopen onclick="window.open('mailto:x@example.test')">window.open mailto</button>
           <button id=auto onclick="location.href='vscode://file/etc/hosts'">vscode</button>`,
        ),
      );
    }
    if (url.pathname === "/popup") {
      return send(
        page(
          "Popup opener",
          `<button id=go onclick="window.open('/opener-child', 'child')">sign in</button><button id=many onclick="for (let i = 0; i < 8; i++) window.open('/page/' + i)">many</button>`,
          `window.addEventListener("message", (e) => { document.title = "Opener got " + e.data; });
           setTimeout(() => { window.open("/page/77"); document.title = "Popup opener (unrequested popup tried)"; }, 300);`,
        ),
      );
    }
    if (url.pathname === "/opener-child") {
      return send(page("Child", "<p>signing in</p>", `setTimeout(() => { window.opener && window.opener.postMessage("hello", "*"); window.close(); }, 1500);`));
    }
    if (url.pathname === "/probe") {
      const port = Number(url.searchParams.get("port"));
      return send(
        page(
          "Probe",
          "<p>probing</p>",
          `fetch("http://127.0.0.1:${port}/", { mode: "no-cors" }).then(() => { document.title = "Probe reached"; }, () => { document.title = "Probe blocked"; });`,
        ),
      );
    }
    if (url.pathname === "/download") {
      return send("a downloaded file\n", "application/octet-stream", { "content-disposition": 'attachment; filename="../../notes.txt"' });
    }
    if (url.pathname === "/full") {
      return send(page("Full", `<button id=go onclick="document.documentElement.requestFullscreen().then(() => document.title = 'Full on', (e) => document.title = 'Full refused')">full</button>`));
    }
    if (url.pathname === "/ask") {
      return send(
        page(
          "Ask",
          `<button id=cam onclick="navigator.mediaDevices.getUserMedia({video:true}).then(() => document.title = 'cam yes', (e) => document.title = 'cam ' + e.name)">cam</button>
           <button id=note onclick="Notification.requestPermission().then((p) => document.title = 'note ' + p)">note</button>
           <button id=geo onclick="navigator.geolocation.getCurrentPosition(() => document.title = 'geo yes', (e) => document.title = 'geo ' + e.code)">geo</button>`,
        ),
      );
    }
    res.writeHead(404).end("not found");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ port, origin: `http://127.0.0.1:${port}`, hits, close: () => new Promise((done) => (server.closeAllConnections(), server.close(done))) });
    });
  });
}

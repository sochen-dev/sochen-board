/**
 * The sochen-inbox server's own MCP App (https://github.com/modelcontextprotocol/ext-apps,
 * specification 2026-01-26): a view of a task's inbox for the list_inbox tool.
 *
 * The server offers it as a `ui://` resource (inbox-mcp.mjs resources/read) and names it on the
 * tool (`_meta.ui.resourceUri`) for a client that says it can show apps. Sochen Board shows it in
 * the task's thread through its MCP Apps host (mcp-apps.mjs), the same way it would show any
 * server's app: read from the server, served from the app server under the board's own policy,
 * drawn in a sealed frame.
 *
 * The view draws what it is sent as text (textContent, never markup), asks for nothing on its own,
 * and its one action, Refresh, is a tools/call the host lets through only after the person clicks.
 */

export const INBOX_APP_URI = "ui://sochen-inbox/inbox.html";

/** The tools that name this view, and who may call them: the model, and the view itself (Refresh). */
export const INBOX_APP_TOOLS = { list_inbox: { resourceUri: INBOX_APP_URI, visibility: ["model", "app"] } };

/** The resource's own `_meta.ui`: no domain of any kind, and a border from the host. */
export const INBOX_APP_META = { ui: { csp: {}, permissions: {}, prefersBorder: true } };

export const INBOX_APP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<title>Inbox</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 10px 12px; font: 13px/1.45 var(--font-sans, system-ui, sans-serif); color: var(--color-text-primary, CanvasText); background: transparent; }
  .row { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
  .grow { flex: 1; }
  .muted { color: var(--color-text-secondary, GrayText); }
  .mono { font-family: var(--font-mono, ui-monospace, monospace); font-size: 12px; }
  .chip { font-size: 11px; padding: 1px 7px; border-radius: 999px; border: 1px solid var(--color-border-primary, GrayText); color: var(--color-text-secondary, GrayText); white-space: nowrap; }
  ul { list-style: none; margin: 8px 0 0; padding: 0; display: grid; gap: 6px; }
  li { border-top: 1px solid var(--color-border-primary, rgba(127,127,127,.3)); padding-top: 6px; }
  .text { white-space: pre-wrap; overflow-wrap: anywhere; margin-top: 2px; }
  button { font: inherit; font-size: 12px; padding: 2px 10px; border-radius: 6px; border: 1px solid var(--color-border-primary, GrayText); background: transparent; color: inherit; cursor: pointer; }
  .error { color: #c0392b; }
</style>
</head>
<body>
<div id="app" class="muted">Waiting for the inbox…</div>
<script>
(() => {
  "use strict";
  let next = 1;
  const pending = new Map();
  const send = (m) => window.parent.postMessage(m, "*");
  const request = (method, params) => new Promise((ok, no) => { const id = next++; pending.set(id, { ok, no }); send({ jsonrpc: "2.0", id, method, params }); });
  const notify = (method, params) => send({ jsonrpc: "2.0", method, params });
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = String(text); return e; };
  const root = document.getElementById("app");
  const clip = (t, n) => (t.length > n ? t.slice(0, n - 1) + "…" : t);
  let note = null;

  function theme(ctx) {
    const vars = ctx && ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === "object") for (const [k, v] of Object.entries(vars)) if (/^--[a-z-]+$/.test(k) && typeof v === "string") document.documentElement.style.setProperty(k, v);
    if (ctx && (ctx.theme === "light" || ctx.theme === "dark")) document.documentElement.style.colorScheme = ctx.theme;
  }

  function draw(result) {
    let data = result && typeof result.structuredContent === "object" ? result.structuredContent : null;
    if (!data) {
      const first = result && Array.isArray(result.content) ? result.content.find((c) => c && c.type === "text") : null;
      try { data = JSON.parse(first ? first.text : ""); } catch { data = null; }
    }
    root.className = "";
    root.replaceChildren();
    if (!data || typeof data !== "object") { root.append(el("div", "muted", "This inbox could not be read.")); return; }
    const head = el("div", "row");
    head.append(el("strong", "", "Inbox"), el("span", "mono muted", data.you || ""), el("span", "grow"));
    const refresh = el("button", "", "Refresh");
    refresh.type = "button";
    refresh.addEventListener("click", () => {
      refresh.disabled = true;
      request("tools/call", { name: "list_inbox", arguments: {} })
        .then((r) => draw(r))
        .catch((err) => { refresh.disabled = false; say(err.message); });
    });
    head.append(refresh);
    root.append(head);
    const addresses = Array.isArray(data.addresses) ? data.addresses.length : 0;
    const waiting = Number(data.waiting) || 0;
    root.append(el("div", "muted", addresses + " address" + (addresses === 1 ? "" : "es") + " it can write to" + (waiting ? " · " + waiting + " waiting for it" : "")));
    const messages = Array.isArray(data.messages) ? data.messages.slice(-12) : [];
    if (!messages.length) root.append(el("div", "muted", "No messages yet."));
    else {
      const list = el("ul");
      for (const m of messages) {
        const li = el("li");
        const line = el("div", "row");
        line.append(el("span", "", (m.fromName || m.from || "?") + " → " + (m.toName || m.to || "?")), el("span", "chip", m.state || ""), el("span", "grow"), el("span", "muted", m.at ? new Date(m.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : ""));
        li.append(line, el("div", "text", clip(String(m.text || ""), 400)));
        list.append(li);
      }
      root.append(list);
    }
    note = el("div", "muted");
    root.append(note);
  }

  function say(text) { if (note) { note.className = "error"; note.textContent = text; } }

  window.addEventListener("message", (e) => {
    if (e.source !== window.parent) return;
    const m = e.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (!m.method && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.no(new Error(m.error.message || "refused")); else p.ok(m.result);
      return;
    }
    if (m.method === "ui/notifications/tool-result") draw(m.params);
    else if (m.method === "ui/notifications/host-context-changed") theme(m.params);
    else if (m.method === "ui/resource-teardown") send({ jsonrpc: "2.0", id: m.id, result: {} });
  });

  const size = () => notify("ui/notifications/size-changed", { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight });
  request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "sochen-inbox", version: "0.1.0" }, appCapabilities: { availableDisplayModes: ["inline"] } })
    .then((r) => {
      theme(r && r.hostContext);
      notify("ui/notifications/initialized", {});
      new ResizeObserver(size).observe(document.body);
    })
    .catch(() => { root.textContent = "The host did not start this view."; });
})();
</script>
</body>
</html>
`;

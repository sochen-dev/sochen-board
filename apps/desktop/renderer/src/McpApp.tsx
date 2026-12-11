/**
 * An MCP App view under the tool call it belongs to (main/mcp-apps.mjs; the protocol is
 * https://github.com/modelcontextprotocol/ext-apps, specification 2026-01-26).
 *
 * The view is a frame of its own: `sandbox="allow-scripts"` and nothing else (no
 * allow-same-origin, so an opaque origin with no storage and no reach into this page),
 * `credentialless`, no permissions, loaded from the views' own loopback server with the
 * board's CSP. This page is its host: it answers the view's JSON-RPC over postMessage,
 * from that frame's window only.
 *
 * What a view may ask:
 *  - ui/initialize, its size (clamped), ping, the display mode (always inline): any time.
 *  - ui/open-link and tools/call: only right after the person clicked in the frame, one
 *    request per click. A link is shown in full and confirmed by main; a tool must be one
 *    its server marks for apps, and runs as this task.
 *  - Nothing else: no message to the agent, no change to its context, no resource reads.
 */
import { useContext, useEffect, useRef, useState } from "react";
import { api, isError, type McpAppView } from "./api";
import { CardScopeContext } from "./Cards";

const PROTOCOL = "2026-01-26";
const HEIGHT = { min: 48, max: 560, start: 120 };
const MAX_MESSAGE = 64 * 1024; // characters of one message from a view
const CLICK_MS = 8_000; // how long a click in the frame lets one request through
const BURST = 40; // messages a view may send in BURST_MS
const BURST_MS = 5_000;

type Rpc = { jsonrpc: "2.0"; id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };

/** This page's colours and fonts, under the names the spec gives them, for a view to match. */
function styleVariables(): Record<string, string> {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  return {
    "--color-background-primary": v("--surface"),
    "--color-text-primary": v("--ink"),
    "--color-text-secondary": v("--ink-3"),
    "--color-border-primary": v("--line"),
    "--font-sans": v("--sans"),
    "--font-mono": v("--mono"),
  };
}

const theme = () => (window.matchMedia("(prefers-color-scheme: light)").matches && document.documentElement.dataset.theme !== "dark" ? "light" : "dark");

function AppFrame({ app, title }: { app: McpAppView; title: string }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(HEIGHT.start);
  const [refused, setRefused] = useState<string | null>(null);
  useEffect(() => {
    const frame = ref.current;
    if (!frame) return;
    let initialized = false;
    let over = false;
    let clickedAt = 0;
    let burst: number[] = [];
    const post = (m: Rpc) => frame.contentWindow?.postMessage(m, "*");
    const reply = (id: Rpc["id"], result: unknown) => post({ jsonrpc: "2.0", id, result });
    const fail = (id: Rpc["id"], code: number, message: string) => post({ jsonrpc: "2.0", id, error: { code, message } });
    // A click in a frame on another origin is seen from here as this window losing the focus to that frame while the
    // pointer is over it. A script in the view cannot move the pointer, so it cannot make one.
    const enter = () => (over = true);
    const leave = () => (over = false);
    const blur = () => setTimeout(() => {
      if (over && document.activeElement === frame) clickedAt = Date.now();
    }, 0);
    frame.addEventListener("mouseenter", enter);
    frame.addEventListener("mouseleave", leave);
    window.addEventListener("blur", blur);
    /** Whether a request that needs the person's click has one; it uses it up, and the focus comes back here so the next click counts. */
    const clicked = () => {
      const ok = Date.now() - clickedAt < CLICK_MS;
      clickedAt = 0;
      if (ok) {
        frame.blur();
        window.focus();
      }
      return ok;
    };
    const onMessage = async (e: MessageEvent) => {
      if (e.source !== frame.contentWindow) return;
      const now = Date.now();
      burst = burst.filter((t) => now - t < BURST_MS);
      if (burst.length >= BURST) return;
      burst.push(now);
      let m: Rpc;
      try {
        if (JSON.stringify(e.data).length > MAX_MESSAGE) return;
        m = e.data as Rpc;
      } catch {
        return;
      }
      if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") return;
      const id = m.id;
      const request = id !== undefined && id !== null;
      const p = (m.params ?? {}) as Record<string, unknown>;
      switch (m.method) {
        case "ui/initialize":
          return reply(id, {
            protocolVersion: PROTOCOL,
            hostInfo: { name: "Sochen Board", version: "0.1" },
            hostCapabilities: { openLinks: {}, serverTools: {}, sandbox: { permissions: {}, csp: {} } },
            hostContext: {
              toolInfo: { tool: app.tool },
              theme: theme(),
              styles: { variables: styleVariables() },
              displayMode: "inline",
              availableDisplayModes: ["inline"],
              containerDimensions: { maxHeight: HEIGHT.max },
              locale: navigator.language,
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              platform: "desktop",
            },
          });
        case "ui/notifications/initialized":
          // Nothing is sent to a view before it says it is ready; then its call's input, then its result.
          if (initialized) return;
          initialized = true;
          post({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: app.input } });
          post({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: app.result });
          return;
        case "ui/notifications/size-changed": {
          const h = Number(p.height);
          if (Number.isFinite(h)) setHeight(Math.round(Math.min(HEIGHT.max, Math.max(HEIGHT.min, h))));
          return;
        }
        case "ping":
          return request ? reply(id, {}) : undefined;
        case "ui/request-display-mode":
          return request ? reply(id, { mode: "inline" }) : undefined;
        case "ui/open-link": {
          if (!request) return;
          if (!clicked()) return fail(id, -32000, "a link opens only from the person's click in the view");
          const r = await api().mcpAppOpenLink(String(p.url ?? ""));
          return isError(r) ? fail(id, -32000, r.error) : reply(id, {});
        }
        case "tools/call": {
          if (!request) return;
          if (!clicked()) {
            setRefused("The view asked to call its server without your click: refused.");
            return fail(id, -32000, "a tool is called only from the person's click in the view");
          }
          const r = await api().mcpAppCall(app.view, String(p.name ?? ""), p.arguments ?? {});
          if (isError(r)) return fail(id, -32000, r.error);
          setRefused(null);
          return reply(id, r.result);
        }
        default:
          // ui/message, ui/update-model-context, resources/read and anything else: not offered here.
          if (request) fail(id, -32601, `${m.method} is not offered by Sochen Board`);
      }
    };
    window.addEventListener("message", onMessage);
    const scheme = window.matchMedia("(prefers-color-scheme: light)");
    const themed = () => initialized && post({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: theme(), styles: { variables: styleVariables() } } });
    scheme.addEventListener("change", themed);
    return () => {
      // Told it is going, as the spec asks; the frame goes with this element whatever it answers.
      if (initialized) post({ jsonrpc: "2.0", id: "teardown", method: "ui/resource-teardown", params: { reason: "the thread closed" } });
      window.removeEventListener("message", onMessage);
      window.removeEventListener("blur", blur);
      frame.removeEventListener("mouseenter", enter);
      frame.removeEventListener("mouseleave", leave);
      scheme.removeEventListener("change", themed);
    };
  }, [app]);
  return (
    <>
      <iframe
        ref={ref}
        // Attributes before src: the frame is sealed from its first load.
        {...({ credentialless: "" } as Record<string, string>)}
        sandbox="allow-scripts"
        allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; display-capture 'none'; fullscreen 'none'"
        referrerPolicy="no-referrer"
        loading="lazy"
        title={title}
        src={app.url}
        style={{ width: "100%", height, border: app.prefersBorder === false ? 0 : "1px solid var(--line)", borderRadius: 6, background: "transparent", display: "block" }}
      />
      {refused && <span className="hint" role="status">{refused}</span>}
    </>
  );
}

/** A tool call's view, under it in the thread: opened from main by the call's id, closed when it leaves the page. */
export function McpAppBlock({ toolId, label }: { toolId: string; label: string }) {
  const scope = useContext(CardScopeContext);
  const [app, setApp] = useState<McpAppView | { error: string } | null>(null);
  const taskId = scope?.taskId ?? null;
  useEffect(() => {
    if (!taskId) return;
    let live = true;
    let view: string | null = null;
    api().mcpAppOpen(taskId, toolId).then((r) => {
      if (!isError(r)) view = r.view;
      if (live) setApp(r);
      else if (view) api().mcpAppClose(view);
    });
    return () => {
      live = false;
      if (view) api().mcpAppClose(view);
    };
  }, [taskId, toolId]);
  if (!app) return null;
  // A thread read back from the record: its task is not open, and neither is the view.
  if (isError(app)) return <span className="hint">{label} · {app.error === "that task is gone" ? "its view shows while the task is open" : `its view could not be shown: ${app.error}`}</span>;
  return (
    <div className="box" role="group" aria-label={`${label}: app view`}>
      <span className="head">{label} · a view from {app.server}, in a sealed frame: it cannot reach the network, and acts only when you click in it</span>
      <AppFrame app={app} title={`${app.tool.name} view from ${app.server}`} />
    </div>
  );
}

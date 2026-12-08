/**
 * Sochen Cloud, on the Integrations page: Connect (the person's click, then their browser), the credit bar
 * and today's cap, the cloud computer, and the terminal pane.
 *
 * The terminal's screen is a sandboxed frame with no origin, no network and no access to this window's
 * bridge (public/terminal.html): what the computer sends is drawn there and only there. This component
 * passes bytes in, and takes out three things: keystrokes (control only), the size, and a clicked link,
 * whose real address is shown by the main process before anything opens. The pane starts view only;
 * taking control is a click that asks Sochen for a control ticket.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api, isError, type CloudComputer, type CloudCredits, type CloudTerminal, type CloudView, type Keyring } from "./api";
import { useAction } from "./ui";

/** The 0-to-100 share of `part` in `whole`, for a bar. */
export const share = (part: number, whole: number): number => (whole > 0 ? Math.max(0, Math.min(100, Math.round((part / whole) * 100))) : 0);

function Bar({ label, value, caption }: { label: string; value: number; caption: string }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <span>{label}</span>
        <span className="muted">{caption}</span>
      </div>
      <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value} style={{ height: 6, borderRadius: 3, background: "var(--line, #2a2622)", overflow: "hidden" }}>
        <div style={{ width: `${value}%`, height: "100%", background: value >= 90 ? "var(--danger, #d96b5f)" : "var(--accent, #6cb4ff)" }} />
      </div>
    </div>
  );
}

/** The sandboxed screen, and the plumbing around it. */
function TerminalPane({ terminal, onChange }: { terminal: CloudTerminal; onChange: (t: CloudTerminal) => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const size = useRef({ cols: 80, rows: 24 });
  const { error, busy, run } = useAction();

  const toFrame = useCallback((message: Record<string, unknown>, transfer: Transferable[] = []) => {
    frame.current?.contentWindow?.postMessage({ sochenTerminal: true, ...message }, "*", transfer);
  }, []);

  useEffect(() => {
    const off = api().onCloudTerminal((event) => {
      if (event.type === "data") {
        const copy = event.bytes.slice().buffer as ArrayBuffer;
        toFrame({ type: "data", bytes: copy }, [copy]);
      } else {
        onChange(event.terminal);
        if (event.terminal.open) toFrame({ type: "mode", mode: event.terminal.mode ?? "view" });
        if (event.terminal.note) toFrame({ type: "notice", text: event.terminal.note });
      }
    });
    // Only the frame this component made may talk to the page; anything else is ignored.
    const listener = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      const m = event.data as { sochenTerminal?: boolean; type?: string; data?: unknown; cols?: unknown; rows?: unknown; url?: unknown };
      if (!m || m.sochenTerminal !== true) return;
      if (m.type === "input" && typeof m.data === "string") void api().cloudTerminalInput(m.data);
      else if (m.type === "resize" && Number.isInteger(m.cols) && Number.isInteger(m.rows)) {
        size.current = { cols: m.cols as number, rows: m.rows as number };
        void api().cloudTerminalResize(m.cols as number, m.rows as number);
      } else if (m.type === "open" && typeof m.url === "string") void api().cloudOpenLink(m.url);
    };
    window.addEventListener("message", listener);
    return () => {
      off();
      window.removeEventListener("message", listener);
    };
  }, [onChange, toFrame]);

  // Leaving the page closes the terminal: a hidden pane must not keep a control session open.
  useEffect(() => () => void api().cloudTerminalClose(), []);

  const open = async (mode: "view" | "control") => {
    toFrame({ type: "reset" });
    const r = await run(api().cloudTerminalOpen(mode, size.current.cols, size.current.rows));
    if (!isError(r)) onChange(r.terminal);
  };
  const live = terminal.open;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        {!live && <button className="btn primary" disabled={busy} onClick={() => open("view")}>{busy ? "Connecting…" : "Open terminal (view only)"}</button>}
        {live && terminal.mode === "view" && <button className="btn" disabled={busy} onClick={() => open("control")} title="Asks Sochen for a control ticket">Take control</button>}
        {live && terminal.mode === "control" && <button className="btn" disabled={busy} onClick={() => open("view")}>Back to view only</button>}
        {live && <button className="btn" onClick={() => void api().cloudTerminalClose()}>Close</button>}
        <span className="muted">{live ? (terminal.mode === "control" ? "You are in control" : "View only: nothing you type is sent") : terminal.note ?? "Closed"}</span>
      </div>
      {error && <span className="error" role="alert">{error}</span>}
      <iframe
        ref={frame}
        title="Cloud terminal"
        // No allow-same-origin: the frame has no origin, so it can't reach this window or its bridge. No popups, no forms, no top navigation.
        sandbox="allow-scripts"
        src={new URL("terminal.html", window.location.href).href}
        style={{ width: "100%", height: 360, border: "1px solid var(--line, #2a2622)", borderRadius: 6, background: "#0f0d0b" }}
      />
      <span className="hint">
        Text from your cloud computer is untrusted: clipboard writes, window titles and hidden links are removed, and a link shows its real address before it opens. A paste has its control characters removed, and one with a line break asks first. Only typing in control mode keeps the computer awake: a view-only terminal doesn&apos;t, so the computer still stops after its idle minutes.
      </span>
    </div>
  );
}

export function CloudCard({ keyring, onKeyring }: { keyring: Keyring; onKeyring: () => void }) {
  const [view, setView] = useState<CloudView | null>(null);
  const [credits, setCredits] = useState<CloudCredits | null>(null);
  const [computer, setComputer] = useState<CloudComputer | null>(null);
  const [terminal, setTerminal] = useState<CloudTerminal>({ open: false, mode: null, status: "closed", note: null });
  const { error, busy, run, setError } = useAction();
  const plain = useAction();

  useEffect(() => {
    api().cloud().then((r) => {
      if (!isError(r)) {
        setView(r.cloud);
        setTerminal(r.cloud.terminal);
      }
    });
  }, []);

  const refresh = useCallback(async () => {
    const [c, m] = await Promise.all([api().cloudCredits(), api().cloudComputer()]);
    if (!isError(c)) setCredits(c.credits);
    if (!isError(m)) setComputer(m.computer);
  }, []);
  useEffect(() => {
    if (!view?.connected) return;
    void refresh();
    const timer = window.setInterval(() => void refresh(), 60_000);
    return () => window.clearInterval(timer);
  }, [view?.connected, refresh]);

  if (!view?.enabled) return null;

  const connect = async () => {
    const r = await run(api().cloudConnect());
    if (!isError(r)) setView(r.cloud);
  };
  const disconnect = async () => {
    const r = await run(api().cloudDisconnect());
    if (!isError(r)) {
      setView(r.cloud);
      setCredits(null);
      setComputer(null);
    }
  };
  const power = async (on: boolean) => {
    const r = await run(on ? api().cloudStart() : api().cloudStop());
    if (!isError(r)) await refresh();
  };
  const running = computer?.state === "running";
  const todayShare = credits ? share(credits.spent_today_with_running ?? credits.spent_today, credits.daily_cap) : 0;

  return (
    <section className="card card-pad" style={{ display: "flex", flexDirection: "column", gap: 12 }} aria-label="Sochen Cloud">
      <div className="row" style={{ alignItems: "flex-start" }}>
        <span className="grow" style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
          <b>Sochen Cloud</b>
          <span className="muted">{view.connected ? "Connected: a terminal on your Sochen computer" : "Not connected. Nothing is sent to Sochen until you connect."}</span>
        </span>
        {view.connected ? <button className="btn" disabled={busy} onClick={disconnect}>Disconnect</button> : <button className="btn primary" disabled={busy || !keyring.ok} onClick={connect}>{busy ? "Waiting for your browser…" : "Connect"}</button>}
      </div>

      {!view.connected && (
        <>
          <span className="hint">
            Connect opens your browser at sochen.dev to sign in and allow this app. It gets a terminal on your Sochen coding computer and can spend your Sochen credits, up to the daily limit you set in Sochen. It never gets your chats, memory or other connections, and it can't raise the limit, buy credits or approve anything.
          </span>
          {(!keyring.ok || keyring.weak) && (
            <div className="box">
              <span>
                {keyring.weak
                  ? "This app keeps secrets with a fixed key on this computer. A Sochen Cloud sign-in and key saved that way could be read by anyone who can read your files, and would let them open a terminal on your Sochen computer and spend your credits."
                  : "No keyring is running. With a fixed key instead, a Sochen Cloud sign-in saved here could be read by anyone who can read your files, who could then open a terminal on your Sochen computer and spend your credits. Installing a keyring is safer."}
              </span>
              {keyring.fallback && !keyring.ok && (
                <span className="row">
                  <button className="btn" disabled={plain.busy} onClick={async () => !isError(await plain.run(api().teamUsePlainVault())) && onKeyring()}>I understand: use a fixed key</button>
                  {plain.error && <span className="error">{plain.error}</span>}
                </span>
              )}
            </div>
          )}
        </>
      )}

      {view.connected && credits && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <Bar label="Spent today" value={todayShare} caption={`${credits.spent_today_with_running ?? credits.spent_today} of ${credits.daily_cap} credits (daily limit, set in Sochen)`} />
          <span className="muted">{credits.credits.toLocaleString()} Sochen credits left · {credits.plan} plan</span>
        </div>
      )}

      {view.connected && (
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <span className="grow">Your coding computer: <b>{computer ? (computer.exists ? computer.state : "not made yet") : "…"}</b>{running ? ` · stops after ${computer?.idle_stop_minutes} idle minutes` : ""}</span>
          {!running && <button className="btn" disabled={busy} onClick={() => power(true)}>Start it</button>}
          {running && <button className="btn" disabled={busy} onClick={() => power(false)}>Stop it</button>}
        </div>
      )}

      {view.connected && running && <TerminalPane terminal={terminal} onChange={setTerminal} />}
      {error && <span className="error" role="alert" onClick={() => setError(null)}>{error}</span>}
    </section>
  );
}

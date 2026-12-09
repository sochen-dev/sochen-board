/**
 * The tray popup and the pill.
 *
 * The popup is a plain list: what needs you (answered right there when
 * it takes one click), what is working, the digest of everything that
 * did not interrupt, and a line to start a task. The pill floats above
 * the taskbar with one mark per task: a gold dot for needs-you, a coral
 * triangle for red or held, a ring for working. Hover it to answer the
 * top item.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { ago, api, clock, isError, monogram, type AppState, type NeedItem, type Session } from "./api";
import { useAct } from "./act";
import { useAction } from "./ui";

const failedKind = (i: NeedItem) => ["held", "red", "stopped"].includes(i.kind);

function PopupItem({ item }: { item: NeedItem }) {
  const { act, error, busy } = useAct();
  // Anything risky is answered in the app, with a passkey: only Open here.
  // A teammate's request is read in full in Needs you before anything runs or is sent.
  // A teammate's request and the inbox are answered in the window only.
  const quick = item.actions.some((a) => a.risky) || item.source === "team" || item.source === "inbox" || item.source === "testcmd" || item.source === "slack" || item.source === "browserform" || item.windowOnly ? [] :item.actions.filter((a) => !a.needsText && a.id !== "close" && a.id !== "seen").slice(0, 2);
  const open = () => api().openFull(item.source === "run" ? { runId: item.id } : item.source === "task" ? { taskId: item.id } : { route: "needs" });
  const agent = item.agentLabel ?? item.meta.split(" · ")[0];
  const why =
    item.kind === "permission" ? <>{agent} wants to run <span className="mono">{item.command}</span></> :
    failedKind(item) ? <>{agent} · <span className="red">{item.chips.find((c) => c.tone === "failed")?.text ?? item.title.toLowerCase()}</span></> :
    <>{item.meta}{item.chips[0] ? ` · ${item.chips[0].text}` : ""}</>;
  return (
    <div className="p-item">
      <div className="top">
        <span className={`mark ${failedKind(item) ? "failed" : "needs"}`} aria-hidden="true" />
        <span className="t" title={item.name}>{item.name}</span>
        {quick.map((a) => (
          <button key={a.id} className={`btn small ${a.primary ? "primary" : ""}`} disabled={busy} onClick={() => act(item, a)}>{a.label}</button>
        ))}
        {!quick.length && <button className="link" onClick={open}>Open</button>}
      </div>
      <span className="m">{why}</span>
      {error && <span className="error" style={{ paddingLeft: 16 }}>{error}</span>}
    </div>
  );
}

function workLine(s: Session) {
  const plan = s.plan ?? [];
  const done = plan.filter((p) => p.status === "completed").length;
  if (plan.length) return `${monogram(s.agentLabel)} · step ${Math.min(done + 1, plan.length)} of ${plan.length}`;
  return `${monogram(s.agentLabel)} · ${ago(s.turnStartedAt ?? s.startedAt)}`;
}

export function TrayPopup({ state }: { state: AppState }) {
  const root = useRef<HTMLDivElement>(null);
  const [text, setText] = useState("");
  const { error, run, busy } = useAction();
  const working = state.sessions.filter((s) => s.attention.tier === 2);

  // The window is as tall as what it shows, plus the margin its shadow lives in.
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const report = () => api().panelHeight(el.getBoundingClientRect().height + 20);
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const repo = state.settings.repos[0]?.path ?? null;
  const agent = state.agents.find((a) => a.available && a.id === state.settings.defaultAgent) ?? state.agents.find((a) => a.available);

  return (
    <div
      ref={root}
      className="popup"
      onKeyDown={(e) => {
        if (e.key === "Escape") api().hidePanel();
      }}
    >
      <div className="popup-head">
        <h1>Needs you</h1>
        {state.counts.needs > 0 && <span className="badge">{state.counts.needs}</span>}
        <span className="grow" />
        {state.me.name && <span className="muted" style={{ fontSize: 12 }}>{state.me.name}</span>}
      </div>
      <div className="p-items" role="list">
        {state.needs.slice(0, 5).map((i) => <PopupItem key={i.key} item={i} />)}
        {state.counts.needs > 5 && <button className="link" onClick={() => api().openFull({ route: "needs" })}>{state.counts.needs - 5} more in the app</button>}
        {!state.needs.length && <span className="muted" style={{ padding: "0 4px 4px" }}>Nothing needs you.</span>}
      </div>
      {working.length > 0 && (
        <div className="p-section" aria-label="Working now">
          <span className="muted" style={{ fontSize: 12 }}>Working now · {working.length}</span>
          {working.slice(0, 6).map((s) => (
            <button key={s.id} className="p-work" onClick={() => api().openFull({ taskId: s.id })}>
              <span className="mark working live" aria-hidden="true" />
              <span className="ellipsis">{s.name}</span>
              <span className="r">{workLine(s)}</span>
            </button>
          ))}
        </div>
      )}
      {state.digest.length > 0 && (
        <div className="p-section" aria-label="Since you last looked">
          <div className="row">
            <span className="muted grow" style={{ fontSize: 12 }}>Since you last looked · didn't interrupt you</span>
            <button className="link" style={{ fontSize: 12 }} onClick={() => api().clearDigest()}>Clear</button>
          </div>
          {state.digest.slice(0, 4).map((d) => (
            <button key={d.key} className="p-work" onClick={() => api().openFull(d.taskId ? { taskId: d.taskId } : { route: "timeline" })}>
              <span className="mark done" aria-hidden="true" />
              <span className="ellipsis">{d.title}</span>
              <span className="r">{clock(d.at)}</span>
            </button>
          ))}
        </div>
      )}
      <form
        className="p-foot"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!text.trim()) return;
          if (!repo || !agent) return api().openFull({ route: "new" });
          const r = await run(api().start({ agent: agent.id, cwd: repo, prompt: text, worktree: true }));
          if (!isError(r)) setText("");
        }}
      >
        <input className="field grow" aria-label="Start a task" placeholder={repo && agent ? `Start a task in ${state.settings.repos[0].name}…` : "Start a task…"} value={text} onChange={(e) => setText(e.target.value)} disabled={busy} />
        <button type="button" className="link" onClick={() => api().openFull()}>Open app</button>
      </form>
      {error && <span className="error" style={{ padding: "0 12px 10px" }}>{error}</span>}
    </div>
  );
}

/** One mark per task: what each is, by shape. */
function Marks({ state }: { state: AppState }) {
  const needs = state.sessions.filter((s) => s.attention.tier <= 1);
  const work = state.sessions.filter((s) => s.attention.tier === 2);
  const runs = state.runs.filter((r) => r.waiting.length).length;
  const red = (s: Session) => s.status === "error" || s.verified?.verdict === "red" || Boolean(s.held);
  return (
    <span className="row" style={{ gap: 6 }} aria-hidden="true">
      {needs.slice(0, 8).map((s) => <span key={s.id} className={red(s) ? "trim" : "dotm"} />)}
      {Array.from({ length: Math.min(runs, 3) }, (_, i) => <span key={`r${i}`} className="dotm" />)}
      {(needs.length > 0 || runs > 0) && work.length > 0 && <span className="sep" />}
      {work.slice(0, 8).map((s) => <span key={s.id} className="ringm" />)}
    </span>
  );
}

export function Pill({ state }: { state: AppState }) {
  const [open, setOpen] = useState(false);
  const leaveTimer = useRef<number | null>(null);
  const top = state.needs[0] ?? null;
  const { act, busy } = useAct();
  const quiet = !state.needs.length && !state.counts.working;
  const enter = () => {
    if (leaveTimer.current) window.clearTimeout(leaveTimer.current);
    api().pillExpand(true);
    setOpen(true);
  };
  const leave = () => {
    leaveTimer.current = window.setTimeout(() => {
      setOpen(false);
      api().pillExpand(false);
    }, 350);
  };
  const quick = !top || top.actions.some((a) => a.risky) || top.source === "team" || top.source === "inbox" || top.source === "testcmd" || top.source === "slack" || top.source === "browserform" || top.windowOnly ? [] :top.actions.filter((a) => !a.needsText && a.id !== "close").slice(0, 2);
  return (
    <div className="pill-stage">
      <div onMouseEnter={enter} onMouseLeave={leave} style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 10 }}>
        {open && top && (
          <div className="peek" role="dialog" aria-label={`${top.name} needs you`}>
            <span className="muted" style={{ fontSize: 12 }}><b className="ink2">{top.name}</b> · {top.meta}</span>
            <p style={{ margin: 0, fontSize: 14, lineHeight: "20px" }}>{top.kind === "permission" ? <>Wants to run <span className="mono">{top.command}</span></> : top.title}</p>
            <div className="row">
              {quick.map((a) => (
                <button key={a.id} className={`btn small ${a.primary ? "primary" : ""}`} disabled={busy} onClick={() => act(top, a)}>{a.label}</button>
              ))}
              <button className="btn small quiet" onClick={() => api().openFull(top.source === "task" ? { taskId: top.id } : { route: "needs" })}>Open</button>
            </div>
          </div>
        )}
        <div className="pill">
          <button
            className="pill-btn"
            aria-label={quiet ? "Sochen Board: all quiet. Open the popup." : `Sochen Board: ${state.counts.needs} need you, ${state.counts.working} working. Open the popup.`}
            onClick={() => api().openPanel()}
          >
            {quiet ? <span className="ringm" style={{ borderColor: "var(--control)" }} aria-hidden="true" /> : <Marks state={state} />}
          </button>
        </div>
      </div>
    </div>
  );
}

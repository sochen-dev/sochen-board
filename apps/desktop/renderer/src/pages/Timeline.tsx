/**
 * The timeline home: a pinned Needs-you band, then one 28 px row per
 * live task under its agent, clips from the store's events, a "now"
 * line near the right edge with only the queued "Then…" steps after it,
 * finished work folded into one lane, and an inspector on the right.
 */
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { api, ago, clock, duration, folderName, isError, repoOf, stepLine, type AppState, type NeedItem, type Session, type Timeline, type TimelineRow } from "../api";
import { useAct } from "../act";
import { Chevron } from "../icons";
import { QueueEditor } from "../Queue";
import type { Navigate } from "../Shell";
import { AgentChip, Chip, Evidence, OverlapNote, StateMark, useAction, useNow } from "../ui";

const pct = (t: number, tl: Timeline) => `${((t - tl.start) / (tl.end - tl.start)) * 100}%`;
const width = (from: number, to: number, tl: Timeline) => `${(Math.max(0, to - from) / (tl.end - tl.start)) * 100}%`;

/** One line on why the item waits, in the band's own words. */
function whyOf(item: NeedItem): string {
  const chip = item.chips.find((c) => c.tone === "failed" || c.tone === "pass")?.text;
  if (item.kind === "permission") return `wants to run ${item.command ?? item.title}`;
  if (item.kind === "held") return `next step held: ${chip ?? item.detail ?? "tests red"}`;
  if (item.kind === "red") return chip ?? item.detail ?? "tests red";
  if (item.kind === "ready") return `ready to merge · ${chip ?? "tests green"}`;
  if (item.kind === "person") return item.detail ?? "asks you";
  if (item.kind === "question") return item.detail ?? "asks you";
  if (item.kind === "team-request" || item.kind === "team-result") return item.title;
  return item.detail ?? item.title;
}

function NeedRow({ item, go }: { item: NeedItem; go: Navigate }) {
  const { act, error, busy } = useAct();
  // One-click actions stay on the row; anything risky or typed opens the queue.
  const risky = item.actions.some((a) => a.risky);
  const inline = risky || item.source === "team" || item.source === "testcmd" ? [] : item.actions.filter((a) => !a.needsText && a.id !== "seen" && a.id !== "close").slice(0, 2);
  const open = () => (item.source === "run" ? go({ route: "workflows", runId: item.id }) : item.source === "task" ? go({ route: "task", taskId: item.id }) : item.source === "team" ? go({ route: "team" }) : go({ route: "needs" }));
  const failed = ["held", "red", "stopped"].includes(item.kind);
  return (
    <div className="need-row" role="listitem">
      <span className={`mark ${failed ? "failed" : "needs"}`} aria-hidden="true" />
      <AgentChip label={item.agentLabel ?? item.meta.split(" · ")[0]} />
      <span className="ellipsis" style={{ fontWeight: 500 }} title={item.name}>{item.name}</span>
      <span className={`why ellipsis ${failed ? "failed" : ""}`} title={item.detail ?? item.title}>{whyOf(item)}</span>
      <span className="count mono" title={item.since ?? ""}>{ago(item.since)}</span>
      <span className="acts">
        {inline.map((a) => (
          <button key={a.id} className={`btn small ${a.primary ? "primary" : ""}`} disabled={busy} onClick={() => act(item, a)}>{a.label}</button>
        ))}
        {(risky || item.source === "team") && <button className="btn small" onClick={() => go({ route: "needs" })}>Review</button>}
        <button className="link" onClick={open}>Open</button>
        {error && <span className="error">{error}</span>}
      </span>
    </div>
  );
}

function NeedsBand({ state, go }: { state: AppState; go: Navigate }) {
  if (!state.needs.length) return null;
  return (
    <section className="needs-band" aria-label="Needs you">
      <div className="needs-band-head">
        <h2>Needs you</h2>
        <span className="badge">{state.counts.needs}</span>
        <span className="muted grow">pinned here until you answer</span>
        <button className="link" onClick={() => go({ route: "needs" })}>Open all</button>
      </div>
      <div role="list">
        {state.needs.slice(0, 6).map((item) => <NeedRow key={item.key} item={item} go={go} />)}
      </div>
    </section>
  );
}

function Lanes({ tl, state, selected, onSelect, go }: { tl: Timeline; state: AppState; selected: string | null; onSelect: (id: string) => void; go: Navigate }) {
  const collapsed = new Set(state.settings.collapsedAgents ?? []);
  const [doneOpen, setDoneOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const [trackPx, setTrackPx] = useState(800);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setTrackPx(Math.max(100, el.clientWidth - 220));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const toggle = (agent: string) => {
    const next = collapsed.has(agent) ? [...collapsed].filter((a) => a !== agent) : [...collapsed, agent];
    api().setSettings({ collapsedAgents: next });
  };
  const nowX = pct(tl.now, tl);
  const gap = tl.ticks.length > 1 ? ((tl.ticks[1] - tl.ticks[0]) / (tl.end - tl.start)) * trackPx : trackPx;
  const every = Math.max(1, Math.ceil(76 / Math.max(1, gap)));
  const sinceX = tl.sinceLeft ? pct(tl.sinceLeft, tl) : null;
  const overlay = (
    <>
      {tl.ticks.map((t) => <span key={t} className="gridline" style={{ left: pct(t, tl) }} />)}
      {sinceX && <span className="since-shade" style={{ left: sinceX, width: `calc(${nowX} - ${sinceX})` }} />}
      <span className="now-line" style={{ left: nowX }} />
    </>
  );
  return (
    <div className="lanes" ref={box}>
      <div className="axis" aria-hidden="true">
        <span>Your agents</span>
        <div className="scale">
          {/* Labels at least 76 px apart, and none right under the now label, which would cover it. */}
          {tl.ticks.filter((t, i) => i % every === 0 && ((tl.now - t) / (tl.end - tl.start)) * trackPx > 64).map((t) => <span key={t} className="tick" style={{ left: pct(t, tl) }}>{clock(t)}</span>)}
          {sinceX && <span className="since-label" style={{ left: sinceX }}>since you left {clock(tl.sinceLeft!)}</span>}
          <span className="now-label" style={{ left: nowX }}>{clock(tl.now)}</span>
        </div>
      </div>
      {tl.groups.map((g) => {
        const open = !collapsed.has(g.agent);
        const meta = [`${g.rows.length} task${g.rows.length === 1 ? "" : "s"}`, g.working ? `${g.working} working` : null, g.needs ? `${g.needs} in Needs you` : null].filter(Boolean).join(" · ");
        return (
          <div key={g.agent} role="group" aria-label={g.label}>
            <div className="group-head">
              <button aria-expanded={open} onClick={() => toggle(g.agent)} aria-label={`${g.label}: ${meta}`}>
                <Chevron open={open} />
                <AgentChip label={g.label} />
                <b className="ellipsis">{g.label}</b>
                {g.teammate && <span className="owner muted">teammate</span>}
              </button>
              <div className="track">
                {overlay}
                <span className="meta" aria-hidden="true">{g.teammate ? `${g.label}'s computer, as they share it` : "This computer"} · {meta}</span>
              </div>
            </div>
            {open &&
              g.rows.map((r) => (
                <div key={r.taskId} className="lane" aria-current={selected === r.taskId ? "true" : undefined}>
                  <button className="lane-name" onClick={() => onSelect(r.taskId)} onDoubleClick={() => go(r.teammate ? { route: "team" } : { route: "task", taskId: r.taskId })} aria-label={`${r.name}, ${r.owner === "you" ? "yours" : `${r.owner}'s`}: ${r.reason}${r.overlaps.length ? `; same files as ${r.overlaps.map((o) => (o.mine ? "your" : `${o.owner}'s`) + ` "${o.title}"`).join(", ")}` : ""}`}>
                    <span className={`mark ${r.mark} ${r.mark === "working" ? "live" : ""}`} aria-hidden="true" />
                    <span className="ellipsis grow">{r.name}</span>
                    {r.external && <span className="ext">from your terminal</span>}
                    <OverlapNote overlaps={r.overlaps} />
                  </button>
                  <div className="track">
                    {overlay}
                    {r.clips.map((c, i) => {
                      const to = c.to ?? tl.now;
                      const from = Math.max(c.from, tl.start);
                      const cls = c.kind === "turn" ? `${c.to === null ? "live" : ""} ${c.verdict === "red" ? "red" : c.verdict === "error" ? "error" : c.verdict === "green" ? "green" : ""}` : c.kind;
                      const label = c.label ?? (c.kind === "turn" ? "" : c.kind === "wait" ? "asked you" : "held");
                      const title = `${c.kind === "turn" ? `Turn ${c.verdict ? `· ${c.verdict}` : c.to === null ? "· running" : ""}` : c.kind === "wait" ? `Waiting for you: ${c.label}` : "Next step held"} · ${clock(c.from)}–${c.to ? clock(c.to) : "now"}`;
                      // A clip too narrow for its words gets them just before it.
                      const px = ((to - from) / (tl.end - tl.start)) * trackPx;
                      // Only the latest clip may put its words outside, so two never overlap.
                      const outside = label && px < label.length * 7.4 + 16 && i === r.clips.length - 1;
                      return (
                        <Fragment key={i}>
                          {outside && <span className="clip-label-out" style={{ left: pct(from, tl) }} aria-hidden="true">{label}</span>}
                          <button className={`clip ${cls}`} style={{ left: pct(from, tl), width: width(from, to, tl) }} title={title} aria-label={title} onClick={() => onSelect(r.taskId)}>
                            {outside ? "" : label}
                          </button>
                        </Fragment>
                      );
                    })}
                    {r.queued > 0 && (
                      <button className="clip queued" style={{ left: `calc(${nowX} + 8px)` }} onClick={() => onSelect(r.taskId)} aria-label={`${r.queued} step${r.queued === 1 ? "" : "s"} queued after the tests pass`}>
                        Then… {r.queued}
                      </button>
                    )}
                  </div>
                </div>
              ))}
          </div>
        );
      })}
      <div className="group-head done-lane">
        <button aria-expanded={doneOpen} onClick={() => setDoneOpen(!doneOpen)}>
          <Chevron open={doneOpen} />
          <span>Done</span>
          <span className="count">{tl.done.length} finished</span>
        </button>
        <div className="track">
          {overlay}
          {tl.done.map((d, i) => (
            <span key={`${d.taskId}:${i}`} className={`tickmark ${d.verdict === "green" ? "green" : d.verdict === "red" ? "red" : ""}`} style={{ left: pct(d.at, tl) }} title={`${d.name} · ${clock(d.at)}${d.verdict ? ` · tests ${d.verdict}` : ""}`} />
          ))}
        </div>
      </div>
      {doneOpen && (
        <ul className="plan" style={{ padding: "6px 0 0 26px" }}>
          {tl.done.length ? tl.done.slice().reverse().map((d, i) => (
            <li key={`${d.taskId}:${i}`}><span className="mark done" style={{ marginTop: 9 }} aria-hidden="true" /><span>{d.name}</span><span className="muted mono">{clock(d.at)}{d.verdict ? ` · ${d.verdict}` : ""}</span></li>
          )) : <li className="muted">Nothing finished in this window.</li>}
        </ul>
      )}
      <div className="legend" aria-label="Legend">
        <span><span className="mark needs" />Needs you</span>
        <span><span className="mark working" />Working</span>
        <span><span className="mark failed" />Failed or held</span>
        <span><span className="sw" />Turn, to now</span>
        <span><span className="sw q" />Then… steps you queued</span>
        <span><span className="overlap-mark" />Same files as another live task</span>
      </div>
    </div>
  );
}

/** A teammate's task, from what they share: no thread, no diff, no controls. */
function TeammateInspector({ row, go }: { row: TimelineRow; go: Navigate }) {
  const g = row.gate;
  return (
    <aside className="inspector" aria-label={`${row.name}, ${row.owner}'s task`}>
      <div className="row">
        <AgentChip label={row.agentLabel} />
        <h2 className="ellipsis">{row.name}</h2>
      </div>
      <span className="path">{row.owner}'s · {row.project}{row.branch ? ` · ${row.branch}` : ""}</span>
      <div className="row">
        <span className={`mark ${row.mark}`} aria-hidden="true" />
        <span>{row.agentLabel} · {row.reason}</span>
      </div>
      {g && <div className="chips"><Chip tone={g.verdict === "green" ? "pass" : g.verdict === "red" ? "failed" : "plain"}>{g.total !== null ? `${g.passed}/${g.total} tests` : `tests ${g.verdict}`} · their test gate</Chip></div>}
      <OverlapNote overlaps={row.overlaps} long />
      {row.paths && row.paths.length > 0 && (
        <div className="label">
          <span className="hint">Files it touched</span>
          <ul className="plan">{row.paths.slice(0, 12).map((p) => <li key={p} className="mono">{p}</li>)}</ul>
          {row.paths.length > 12 && <span className="hint">and {row.paths.length - 12} more</span>}
        </div>
      )}
      <span className="hint">This is all {row.owner} shares about it: no prompts, replies or code.</span>
      <div style={{ marginTop: "auto" }}>
        <button className="btn" style={{ height: 34, width: "100%" }} onClick={() => go({ route: "team" })}>Team</button>
      </div>
    </aside>
  );
}

export function Inspector({ s, go, overlapsOf = [] }: { s: Session; go: Navigate; overlapsOf?: AppState["conflicts"][string] }) {
  const step = stepLine(s.step);
  const [text, setText] = useState("");
  const { error, run, busy } = useAction();
  const plan = s.plan ?? [];
  const done = plan.filter((p) => p.status === "completed").length;
  const busyNow = ["working", "checking", "blocked", "starting"].includes(s.status);
  return (
    <aside className="inspector" aria-label={`${s.name}, selected`}>
      <div className="row">
        <AgentChip label={s.agentLabel} />
        <h2 className="ellipsis">{s.name}</h2>
      </div>
      <span className="path">{folderName(repoOf(s))}{s.worktree ? ` · ${s.worktree.branch}` : ""}</span>
      {step && s.step && (
        <button className="link step-link" onClick={() => go({ route: "workflows", runId: s.step!.runId })} title="Open the run">{step}</button>
      )}
      <div className="row">
        <StateMark s={s} />
        <span>
          {s.attention.reason[0]?.toUpperCase() + s.attention.reason.slice(1)}
          {plan.length > 0 && busyNow ? ` · step ${Math.min(done + 1, plan.length)} of ${plan.length}` : ""}
          {s.turnStartedAt && busyNow ? ` · ${ago(s.turnStartedAt)}` : ""}
        </span>
      </div>
      <Evidence s={s} extra={false} />
      <OverlapNote overlaps={overlapsOf} long />
      {plan.length > 0 && (
        <div className="label">
          <span className="hint">Its plan</span>
          <ul className="plan">
            {plan.map((p, i) => (
              <li key={i}>
                {p.status === "completed" ? <span className="tick-ok">✓</span> : <span className={`mark ${p.status === "in_progress" ? "working" : "idle"} tick-now`} />}
                <span className={p.status === "completed" ? "ink2" : undefined}>{p.content}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <QueueEditor s={s} />
      <div style={{ marginTop: "auto", display: "flex", flexDirection: "column", gap: 8 }}>
        <form
          className="row"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!text.trim()) return;
            const r = await run(api().prompt(s.id, text));
            if (!isError(r)) setText("");
          }}
        >
          <input className="field grow" aria-label={`Tell ${s.agentLabel} something`} placeholder={`Tell ${s.agentLabel} something…`} value={text} onChange={(e) => setText(e.target.value)} disabled={s.external && !busyNow} />
          {busyNow ? <button type="button" className="btn" onClick={() => run(api().cancel(s.id))}>Stop</button> : <button type="submit" className="btn" disabled={!text.trim() || busy}>Send</button>}
        </form>
        {error && <span className="error">{error}</span>}
        <button className="btn primary" style={{ height: 34 }} onClick={() => go({ route: "task", taskId: s.id })}>Open workspace</button>
      </div>
    </aside>
  );
}

/** Whether any service is connected, so "Start from an issue" is offered only when it can work. */
function useConnected() {
  const [connected, setConnected] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    api().integrations().then((r) => live && setConnected(!isError(r) && r.integrations.some((i) => i.connected && Object.keys(i.sources).length > 0)));
    return () => {
      live = false;
    };
  }, []);
  return connected;
}

/**
 * Today, from the journal, and what to do next: under a quiet timeline,
 * so a morning with one task or none is not an empty page. Only what
 * happened, never made-up numbers.
 */
function QuietToday({ state, go, empty }: { state: AppState; go: Navigate; empty: boolean }) {
  const connected = useConnected();
  const u = state.usage;
  const d = state.today;
  const midnight = new Date().setHours(0, 0, 0, 0);
  const finished = state.history.filter((h) => Date.parse(h.updatedAt) >= midnight).slice(0, 5);
  const ready = state.agents.filter((a) => a.available);
  const facts: [string, string][] = [
    ["Agent time", u.agentMs ? duration(u.agentMs) : "none"],
    ["Turns", String(u.turns)],
    ["Green", String(u.green)],
    ["Red", String(d.red)],
    ["Merged", String(u.merged)],
  ];
  return (
    <section className="quiet" aria-label="Today">
      <div className="card card-pad quiet-today">
        <div className="row" style={{ alignItems: "baseline" }}>
          <h2>{empty ? "Nothing running right now" : "Today so far"}</h2>
          <span className="hint grow">From the journal on this computer</span>
        </div>
        {u.turns || finished.length ? (
          <>
            <dl className="quiet-facts">
              {facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd className="mono">{v}</dd></div>)}
            </dl>
            {finished.length > 0 && (
              <ul className="quiet-done" aria-label="Finished today">
                {finished.map((h) => (
                  <li key={h.id}>
                    <button className="quiet-item" onClick={() => go({ route: "task", taskId: h.id })}>
                      <span className="mark done" aria-hidden="true" />
                      <span className="ellipsis grow">{h.title}</span>
                      {h.verdict && <Chip tone={h.verdict === "green" ? "pass" : h.verdict === "red" ? "failed" : "plain"}>tests {h.verdict}</Chip>}
                      <span className="count mono">{clock(h.updatedAt)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <span className="muted">No turns yet today.{ready.length ? ` Ready on this computer: ${ready.map((a) => a.label).join(", ")}.` : " No agent is ready yet; Agents and settings says why."}</span>
        )}
      </div>
      <div className="quiet-actions" role="group" aria-label="Start something">
        <button className="btn primary" onClick={() => go({ route: "new" })}>New task <kbd>Ctrl N</kbd></button>
        {connected && <button className="btn" onClick={() => go({ route: "new", from: true })}>Start from an issue…</button>}
        <button className="btn" onClick={() => go({ route: "factory", start: true })}>Start a factory…</button>
        {!ready.length && <button className="btn quiet" onClick={() => go({ route: "accounts" })}>Agents and settings</button>}
      </div>
    </section>
  );
}

/** What the timeline is built from, as one string: it is asked for again only when this changes. */
function timelineStamp(state: AppState) {
  const rows = state.sessions.map((s) => [
    s.id, s.name, s.status, s.turns, s.turnStartedAt, s.blockedSince, s.attention.tier, s.attention.reason, s.queue.length,
    Boolean(s.held), s.verified?.verdict ?? null, s.evidence?.testsFailed ?? 0, s.plan?.length ?? -1, s.plan?.filter((p) => p.status === "completed").length ?? -1,
  ]);
  return JSON.stringify([rows, state.team?.teammates ?? null, state.conflicts, state.sinceLeft]);
}

export function TimelinePage({ state, go }: { state: AppState; go: Navigate }) {
  const [tl, setTl] = useState<Timeline | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const now = useNow(30_000);
  const zoom = state.settings.zoom ?? "today";
  const pending = useRef(0);

  // Only what the lanes are drawn from: a state that changed elsewhere (a reply's
  // text, a setting) asks for nothing.
  const stamp = useMemo(() => timelineStamp(state), [state.sessions, state.team?.teammates, state.conflicts, state.sinceLeft]);
  useEffect(() => {
    const ticket = ++pending.current;
    const t = window.setTimeout(async () => {
      const r = await api().timeline(zoom);
      if (!isError(r) && ticket === pending.current) setTl(r.timeline);
    }, 60);
    return () => window.clearTimeout(t);
  }, [stamp, zoom, now]);

  const selected = useMemo(
    () => state.sessions.find((s) => s.id === picked) ?? state.sessions.find((s) => s.attention.tier === 2) ?? state.sessions[0] ?? null,
    [state.sessions, picked],
  );
  const mateRow = useMemo(() => tl?.groups.flatMap((g) => g.rows).find((r) => r.teammate && r.taskId === picked) ?? null, [tl, picked]);
  const anyRows = Boolean(tl?.groups.length);
  const rows = tl ? tl.groups.reduce((n, g) => n + g.rows.length, 0) : state.sessions.length;
  const doneToday = state.usage.turns;

  return (
    <div className="timeline-wrap">
      <div className="timeline">
        <div className="page-head" style={{ marginBottom: 0 }}>
          <h1>Today</h1>
          <span className="sub ellipsis">
            {state.counts.needs} need you · {state.counts.working} working · {doneToday} turn{doneToday === 1 ? "" : "s"} today
          </span>
          <span className="grow" />
          <div className="segmented" role="group" aria-label="Zoom">
            {([["1h", "1h"], ["today", "Today"], ["since", "Since I left"]] as const).map(([id, label]) => (
              <button key={id} aria-pressed={zoom === id} onClick={() => api().setSettings({ zoom: id })} disabled={id === "since" && !state.sinceLeft} title={id === "since" && !state.sinceLeft ? "Shown after you have been away ten minutes or more" : undefined}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <NeedsBand state={state} go={go} />
        {(state.sessions.length || anyRows) && tl ? (
          <Lanes tl={tl} state={state} selected={mateRow?.taskId ?? selected?.id ?? null} onSelect={setPicked} go={go} />
        ) : null}
        {(state.sessions.length || anyRows) && !tl ? <div className="lanes-loading" aria-busy="true"><span className="sr-only" role="status">Drawing the timeline…</span></div> : null}
        {rows < 4 && <QuietToday state={state} go={go} empty={!state.sessions.length && !anyRows} />}
      </div>
      {mateRow ? <TeammateInspector key={mateRow.taskId} row={mateRow} go={go} /> : selected && <Inspector key={selected.id} s={selected} go={go} overlapsOf={state.conflicts[selected.id] ?? []} />}
    </div>
  );
}

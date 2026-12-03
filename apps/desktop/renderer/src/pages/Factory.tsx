/**
 * Factory: each factory as a line (intake, its stations, what asks you,
 * what merged), the queue with dismiss and put back, its limits with pause
 * and resume, the stop rule, and what its merges came to, measured from
 * the record and the repo's history, with a sparkline per number. Plus
 * "Start a factory", which writes .sochen/factory.yaml from a short form.
 * Gold is only for what asks you; red only for what failed.
 */
import { useEffect, useMemo, useState } from "react";
import { ago, api, duration, folderName, isError, type AppState, type FactoryItem, type FactoryMetric, type FactorySpec, type FactoryView, type WorkflowInfo } from "../api";
import type { Navigate } from "../Shell";
import { AutomationAgents, Chip, useAction } from "../ui";
import { resetText } from "./Limits";

const SOURCE: Record<string, string> = { github: "GitHub", linear: "Linear", sentry: "Sentry", slack: "Slack", schedule: "Schedule", manual: "Added" };
const STATUS: Record<FactoryItem["status"], { label: string; tone: "pass" | "failed" | "plain" }> = {
  queued: { label: "queued", tone: "plain" },
  running: { label: "running", tone: "plain" },
  merged: { label: "merged", tone: "pass" },
  done: { label: "done, not merged", tone: "plain" },
  failed: { label: "stopped", tone: "failed" },
  rejected: { label: "you said no", tone: "plain" },
  dismissed: { label: "dismissed", tone: "plain" },
  skipped: { label: "skipped", tone: "plain" },
  unrouted: { label: "no station", tone: "plain" },
};

const pct = (x: number) => `${Math.round(x * 100)}%`;
const time = (ms: number) => (ms < 60_000 ? "under 1m" : ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : duration(ms));
const signed = (x: number) => `${x > 0 ? "+" : ""}${Math.round(x * 10) / 10}`;

type Tile = { key: FactoryMetric; label: string; hint: string; fmt: (v: number) => string; bars?: boolean };

function tiles(f: FactoryView): Tile[] {
  const m = f.measures;
  const list: Tile[] = [
    { key: "merged", label: "Merged", hint: "Items merged", fmt: (v) => String(v), bars: true },
    { key: "lead", label: "Lead time", hint: "From intake to merge, median", fmt: time },
    { key: "first_pass", label: "Green first time", hint: "First test run of an item was green", fmt: pct },
    { key: "attempts", label: "Attempts per merge", hint: "Every try, retries included", fmt: (v) => (Math.round(v * 10) / 10).toString() },
    { key: "person_wait", label: "Waiting on a person", hint: "Per item, on average", fmt: time },
    { key: "reverted", label: "Reverted later", hint: "Merges later reverted in git", fmt: pct },
    { key: "followup", label: `Edited again in ${m.followupDays}d`, hint: "A person changed the same files after", fmt: pct },
  ];
  if (m.sentry.configured) list.push({ key: "sentry_new", label: "New Sentry issues", hint: "In the releases the merges went out in", fmt: (v) => String(v) });
  if (m.posthog.configured) list.push({ key: "posthog", label: `PostHog insight ${m.posthog.insight ?? ""}`, hint: "Change from merge to later, average", fmt: signed });
  return list;
}

/** Fourteen days in one small picture: a line through the days that have a value, gaps where none. */
function Sparkline({ points, fmt, bars = false }: { points: { day: string; value: number | null; n: number }[]; fmt: (v: number) => string; bars?: boolean }) {
  const W = 160;
  const H = 30;
  const pad = 4;
  const values = points.map((p) => p.value).filter((v): v is number => v !== null);
  const label = values.length ? `Last ${points.length} days: ${points.filter((p) => p.value !== null).map((p) => `${p.day} ${fmt(p.value!)}`).join(", ")}` : `No data in the last ${points.length} days`;
  if (!values.length) {
    return (
      <svg width={W} height={H} role="img" aria-label={label}>
        <line x1={pad} x2={W - pad} y1={H - pad} y2={H - pad} stroke="var(--line)" strokeWidth="2" strokeDasharray="2 4" strokeLinecap="round" />
      </svg>
    );
  }
  const lo = bars ? 0 : Math.min(...values);
  const hi = Math.max(...values);
  const x = (i: number) => pad + (i * (W - 2 * pad)) / Math.max(1, points.length - 1);
  const y = (v: number) => H - pad - ((v - lo) / (hi - lo || 1)) * (H - 2 * pad);
  const tip = (p: { day: string; value: number | null; n: number }) => `${p.day}: ${fmt(p.value!)} · ${p.n} item${p.n === 1 ? "" : "s"}`;
  if (bars) {
    return (
      <svg width={W} height={H} role="img" aria-label={label}>
        <line x1={pad} x2={W - pad} y1={H - pad + 1} y2={H - pad + 1} stroke="var(--line)" strokeWidth="1" />
        {points.map((p, i) => (p.value ? (
          <g key={p.day}>
            <rect x={x(i) - 2.5} y={y(p.value)} width={5} height={Math.max(2, H - pad - y(p.value))} rx={2} fill={i === points.length - 1 ? "var(--ink)" : "var(--ink-3)"} />
            <rect x={x(i) - 5} y={0} width={10} height={H} fill="transparent"><title>{tip(p)}</title></rect>
          </g>
        ) : null))}
      </svg>
    );
  }
  // One line through the days that have a value, a dot on each, so days without one stay visible as gaps in the dots.
  const present = points.map((p, i) => ({ p, i })).filter(({ p }) => p.value !== null);
  const lastIndex = present.at(-1)!.i;
  return (
    <svg width={W} height={H} role="img" aria-label={label}>
      {present.length > 1 && (
        <polyline points={present.map(({ p, i }) => `${x(i)},${y(p.value!)}`).join(" ")} fill="none" stroke="var(--line)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      )}
      {present.map(({ p, i }) => (
        <g key={p.day}>
          <circle cx={x(i)} cy={y(p.value!)} r={i === lastIndex ? 3 : 2.25} fill={i === lastIndex ? "var(--ink)" : "var(--ink-3)"} />
          <circle cx={x(i)} cy={y(p.value!)} r={7} fill="transparent"><title>{tip(p)}</title></circle>
        </g>
      ))}
    </svg>
  );
}

function Measures({ f }: { f: FactoryView }) {
  const m = f.measures;
  const notConnected = (key: FactoryMetric) => (key === "sentry_new" && !m.sentry.connected) || (key === "posthog" && !m.posthog.connected);
  return (
    <section aria-label="Measurements" className="label" style={{ gap: 8 }}>
      <div className="row" style={{ alignItems: "baseline" }}>
        <h2>What came of it</h2>
        <span className="hint">Last 14 days · from the record and the repo's history, not from what agents said</span>
      </div>
      <div className="ftiles">
        {tiles(f).map((t) => {
          const s = m.summary[t.key];
          const enough = t.key === "merged" ? s.n > 0 || s.value === 0 : s.n >= m.minSample;
          return (
            <div key={t.key} className="card ftile">
              <span className="ftile-label">{t.label}</span>
              {notConnected(t.key) ? (
                <span className="ftile-none">Not connected</span>
              ) : enough && s.value !== null ? (
                <span className="ftile-value mono">{t.fmt(s.value)}</span>
              ) : (
                <span className="ftile-none">{s.n ? "Not enough data" : "No data yet"}</span>
              )}
              <span className="hint">{t.key === "merged" ? t.hint : `${t.hint} · ${s.n} item${s.n === 1 ? "" : "s"}${!enough && s.n ? `, needs ${m.minSample}` : ""}`}</span>
              <Sparkline points={m.series[t.key]} fmt={t.fmt} bars={t.bars} />
            </div>
          );
        })}
      </div>
    </section>
  );
}

function ItemLine({ item, go, actions = true }: { item: FactoryItem; go: Navigate; actions?: boolean }) {
  const { run, error } = useAction();
  const s = STATUS[item.status];
  const where = item.source === "manual" || item.source === "schedule" ? SOURCE[item.source] : `${SOURCE[item.source] ?? item.source} ${item.ref}`;
  return (
    <li className="fitem">
      <span className="fitem-main">
        <span className="row" style={{ gap: 6, minWidth: 0 }}>
          <span className="count mono" style={{ whiteSpace: "nowrap" }}>{where}</span>
          <b className="ellipsis">{item.title}</b>
        </span>
        {item.reason && <span className={item.status === "failed" ? "error" : "muted"} style={{ fontSize: 12 }}>{item.reason}</span>}
        {error && <span className="error">{error}</span>}
      </span>
      <Chip tone={item.waiting ? "needs" : s.tone}>{item.waiting ? "asks you" : item.status === "running" && item.step ? item.step : s.label}</Chip>
      <span className="count mono">{ago(item.finishedAt ?? item.claimedAt)}</span>
      {actions && (
        <span className="row" style={{ gap: 4 }}>
          {item.runId && <button className="btn small quiet" onClick={() => go({ route: "workflows", runId: item.runId })}>Run</button>}
          {["failed", "rejected", "skipped", "unrouted"].includes(item.status) && <button className="btn small" onClick={() => run(api().factoryRequeue(item.id))}>Put back</button>}
          {["queued", "running", "failed", "rejected", "skipped", "unrouted"].includes(item.status) && (
            <button className="btn small quiet" title="Never start this again" onClick={() => run(api().factoryDismiss(item.id))}>Dismiss</button>
          )}
        </span>
      )}
    </li>
  );
}

/** Intake → stations → asks you → merged, with what is in each now. */
function Line({ f, go }: { f: FactoryView; go: Navigate }) {
  const queued = f.items.filter((i) => i.status === "queued");
  const waiting = f.items.filter((i) => i.status === "running" && i.waiting);
  const today = new Date().toDateString();
  const merged = f.items.filter((i) => i.status === "merged" && i.finishedAt && new Date(i.finishedAt).toDateString() === today);
  const rule = (s: FactoryView["stations"][number]) => {
    if (!s.when) return "everything else";
    return [s.when.labels.length ? `label ${s.when.labels.join(" or ")}` : null, s.when.from.length ? `from ${s.when.from.map((x) => SOURCE[x] ?? x).join(" or ")}` : null, s.when.title ? `title has "${s.when.title}"` : null].filter(Boolean).join(", ");
  };
  const open = (i: FactoryItem) => (i.runId ? () => go({ route: "workflows", runId: i.runId }) : undefined);
  const Arrow = () => (
    <svg className="farrow" width="22" height="12" viewBox="0 0 22 12" aria-hidden="true"><path d="M1 6h18M15 2l4 4-4 4" fill="none" stroke="var(--control)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
  );
  return (
    <div className="fline" role="group" aria-label="The line">
      <div className="fstage">
        <span className="fstage-head"><b>Intake</b><span className="count mono">{queued.length} queued</span></span>
        {queued.slice(0, 4).map((i) => <span key={i.id} className="fchip ellipsis" title={i.title}>{i.title}</span>)}
        {queued.length > 4 && <span className="count">+{queued.length - 4} more</span>}
        {!queued.length && <span className="muted" style={{ fontSize: 12 }}>Nothing waiting</span>}
      </div>
      <Arrow />
      <div className="fstations">
        {f.stations.map((s) => {
          const here = f.items.filter((i) => i.status === "running" && i.station === s.id && !i.waiting);
          return (
            <div key={s.id} className="fstage">
              <span className="fstage-head"><b className="ellipsis">{s.id}</b><span className="count mono">{here.length} working</span></span>
              <span className="hint ellipsis" title={`${s.workflow} · ${rule(s)}`}>{s.workflow === s.id ? "" : `${s.workflow} · `}{rule(s)}{s.agent ? ` · ${s.agent}` : ""}{s.permission ? ` · ${s.permission}` : ""}{s.fallback ? ` · fallback ${s.fallback}` : ""}</span>
              {s.paused && (
                <span className="hint limit-paused" title={s.paused.reason}>
                  {s.paused.kind === "cap" ? "At your cap" : "At its limit"}{s.paused.until ? ` until ${resetText(s.paused.until)}` : ""}
                  {s.paused.toFallback ? ` · new work goes to ${s.fallback}` : " · new work waits"}
                </span>
              )}
              {here.map((i) => (
                <button key={i.id} className="fchip ellipsis" onClick={open(i)} title={i.title}>
                  <span className="mark working live" aria-hidden="true" /> {i.title}{i.step ? <span className="muted"> · {i.step}</span> : null}
                </button>
              ))}
            </div>
          );
        })}
      </div>
      <Arrow />
      <div className={`fstage ${waiting.length ? "needs" : ""}`}>
        <span className="fstage-head"><b className={waiting.length ? "signal-text" : undefined}>Asks you</b><span className="count mono">{waiting.length}</span></span>
        {waiting.map((i) => (
          <button key={i.id} className="fchip ellipsis" onClick={open(i)} title={i.title}>
            <span className="mark needs" aria-hidden="true" /> {i.title}{i.step ? <span className="muted"> · {i.step}</span> : null}
          </button>
        ))}
        {!waiting.length && <span className="muted" style={{ fontSize: 12 }}>Merges wait here for you</span>}
      </div>
      <Arrow />
      <div className="fstage">
        <span className="fstage-head"><b>Merged</b><span className="count mono">{merged.length} today</span></span>
        {merged.slice(0, 4).map((i) => <span key={i.id} className="fchip ellipsis" title={i.title}><span className="tick-ok" aria-hidden="true">✓</span> {i.title}</span>)}
      </div>
    </div>
  );
}

function Limits({ f }: { f: FactoryView }) {
  const l = f.limits;
  const n = l.now;
  const rows: [string, string][] = [
    ["At once", `${n.active} of ${l.concurrent}`],
    ["Attempts today", `${n.attempts} of ${l.daily.attempts}`],
    ["Time today", `${time(n.timeMs)} of ${time(l.daily.timeMs)}`],
    ["Quiet hours", l.quiet ? `${l.quiet}${n.quietNow ? " · now" : ""}` : "none"],
    ["Retries per item", String(l.retries)],
    ["Always asks you before", f.people.join(", ")],
  ];
  return (
    <div className="card card-pad label" style={{ gap: 8 }}>
      <h2>Limits</h2>
      <dl className="fdl">
        {rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd className="mono">{v}</dd></div>)}
      </dl>
      <span className={f.paused?.by === "stop-rule" ? "error" : "muted"} style={{ fontSize: 12 }}>{n.why ? `Not starting new work: ${n.why}.` : "Starts work as it comes in."}</span>
      {l.note && <span className="hint">{l.note}</span>}
    </div>
  );
}

function StopRule({ f }: { f: FactoryView }) {
  const s = f.stop;
  const line = (label: string, part: { limit: number | null; n: number; count: number; rate: number | null }, of: string) => {
    if (part.limit === null) return <div key={label}><dt>{label}</dt><dd className="muted">off</dd></div>;
    return (
      <div key={label}>
        <dt>{label}</dt>
        <dd className="mono">{part.rate === null ? "none yet" : `${pct(part.rate)}, ${part.count} of ${of}`} · limit {pct(part.limit)}</dd>
      </div>
    );
  };
  return (
    <div className="card card-pad label" style={{ gap: 8 }}>
      <h2>Stop rule</h2>
      {!s ? <span className="muted">Off. The factory never pauses itself.</span> : (
        <>
          <dl className="fdl">
            {line("Reverted", s.reverts, `${s.reverts.n}`)}
            {line("Tests red", s.red, `${s.red.gates}`)}
          </dl>
          {s.tripped ? (
            <span className="error">Tripped: {f.paused?.reason}. Resume when you have looked; it counts again from then.</span>
          ) : (
            <span className="hint">
              Pauses the factory when the share of merges reverted, or of test runs red or unclear, reaches its limit, over the last {s.last} items.
              {Math.max(s.reverts.n, s.red.n) < s.last ? ` Judging after ${s.last}; ${Math.max(s.reverts.n, s.red.n)} so far.` : ""}
            </span>
          )}
        </>
      )}
    </div>
  );
}

function AddWork({ f, onDone }: { f: FactoryView; onDone: () => void }) {
  const [title, setTitle] = useState("");
  const [task, setTask] = useState("");
  const { run, error, busy } = useAction();
  return (
    <form
      className="card card-pad label"
      style={{ gap: 8 }}
      onSubmit={async (e) => {
        e.preventDefault();
        const r = await run(api().factoryAdd(f.id, { title, task }));
        if (!isError(r)) onDone();
      }}
    >
      <h2>Add work</h2>
      <input className="field" aria-label="Title" placeholder="A short title (optional)" value={title} onChange={(e) => setTitle(e.target.value)} />
      <textarea className="field" rows={3} aria-label="What to do" placeholder="What to do" value={task} onChange={(e) => setTask(e.target.value)} />
      <div className="row">
        <button type="submit" className="btn primary" disabled={!task.trim() || busy}>Add to the queue</button>
        <button type="button" className="btn" onClick={onDone}>Cancel</button>
      </div>
      {error && <span className="error">{error}</span>}
    </form>
  );
}

function Detail({ f, go }: { f: FactoryView; go: Navigate }) {
  const [adding, setAdding] = useState(false);
  const { run, error, busy } = useAction();
  const queue = f.items.filter((i) => ["queued", "unrouted", "skipped", "failed", "rejected"].includes(i.status));
  const finished = f.items.filter((i) => ["merged", "done", "dismissed"].includes(i.status)).slice(0, 8);
  const state = f.paused?.by === "stop-rule" ? { label: "stopped itself", tone: "failed" as const } : f.paused ? { label: "paused", tone: "plain" as const } : { label: "running", tone: "plain" as const };
  return (
    <section className="page" aria-label={`Factory ${f.name}`}>
      <div className="page-head" style={{ flexWrap: "wrap" }}>
        <h1>{f.name}</h1>
        <Chip tone={state.tone}>{state.label}</Chip>
        <span className="sub mono">{folderName(f.repo)} · .sochen/factory.yaml</span>
        <span className="grow" />
        <button className="btn" onClick={() => setAdding(!adding)} aria-expanded={adding}>Add work</button>
        <button className="btn" disabled={busy} onClick={() => run(api().factoryCheck())}>Check intake now</button>
        {f.paused ? (
          <button className="btn primary" disabled={busy} onClick={() => run(api().factoryResume(f.id))}>Resume</button>
        ) : (
          <button className="btn" disabled={busy} onClick={() => run(api().factoryPause(f.id))}>Pause</button>
        )}
      </div>
      {f.description && <p className="muted" style={{ marginTop: 0 }}>{f.description}</p>}
      {f.paused?.by === "stop-rule" && <p className="error" style={{ marginTop: 0 }}>Paused by its stop rule: {f.paused.reason}.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {adding && <div style={{ marginBottom: 14 }}><AddWork f={f} onDone={() => setAdding(false)} /></div>}
      <Line f={f} go={go} />
      <div className="fgrid">
        <div className="card card-pad label" style={{ gap: 8 }}>
          <div className="row"><h2>Queue</h2><span className="count mono">{queue.length}</span></div>
          <ul className="fitems">
            {f.intake.map((i, n) => (
              <li key={n} className="fsource">
                <span className="ellipsis">{i.label}</span>
                {i.error ? <span className="error">{i.error}</span> : <span className="count">{i.kind === "manual" || i.kind === "schedule" ? (i.kind === "schedule" && f.nextSchedule ? `next ${new Date(f.nextSchedule).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}` : "") : i.checkedAt ? `checked ${ago(i.checkedAt)} ago` : "not checked yet"}</span>}
              </li>
            ))}
          </ul>
          <ul className="fitems">
            {queue.map((i) => <ItemLine key={i.id} item={i} go={go} />)}
            {!queue.length && <li className="muted" style={{ fontSize: 13 }}>Nothing queued. Work from the sources above lands here, once each.</li>}
          </ul>
          {finished.length > 0 && (
            <>
              <span className="hint">Finished</span>
              <ul className="fitems">{finished.map((i) => <ItemLine key={i.id} item={i} go={go} actions={false} />)}</ul>
            </>
          )}
        </div>
        <div className="label" style={{ gap: 12 }}>
          <Limits f={f} />
          <StopRule f={f} />
        </div>
      </div>
      <Measures f={f} />
    </section>
  );
}

/** A labelled input; outside the form so typing keeps its focus. */
function L({ label, value, onChange, width = 90, mono = false, placeholder }: { label: string; value: string; onChange: (v: string) => void; width?: number; mono?: boolean; placeholder?: string }) {
  return (
    <label className="label" style={{ gap: 4 }}>
      <span>{label}</span>
      <input className={`field ${mono ? "mono" : ""}`} style={{ width }} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

function StartFactory({ state, onDone }: { state: AppState; onDone: () => void }) {
  const repos = state.settings.repos;
  const [repo, setRepo] = useState(repos[0]?.path ?? "");
  const [workflows, setWorkflows] = useState<WorkflowInfo[] | null>(null);
  const [name, setName] = useState("");
  const [gh, setGh] = useState({ on: false, repo: "", label: "agent" });
  const [sentry, setSentry] = useState({ on: false, project: "" });
  const [linear, setLinear] = useState({ on: false, team: "", label: "agent" });
  const [schedule, setSchedule] = useState({ on: false, cron: "30 9 * * mon-fri", task: "" });
  const [bugs, setBugs] = useState({ label: "bug", workflow: "" });
  const [rest, setRest] = useState("");
  const [limits, setLimits] = useState({ concurrent: "", attempts: "40", quiet: "22:00-07:00", retries: "1", reverts: "20", red: "50" });
  const { run, error, busy } = useAction();
  useEffect(() => {
    if (!repo) return;
    let live = true;
    setWorkflows(null);
    api().workflows(repo).then((r) => {
      if (!live) return;
      const list = isError(r) ? [] : r.workflows;
      setWorkflows(list);
      setRest(list.find((w) => w.name === "implement-review-merge")?.name ?? list[0]?.name ?? "");
      setBugs((b) => ({ ...b, workflow: list.find((w) => w.name === "fix-with-test")?.name ?? "" }));
    });
    return () => {
      live = false;
    };
  }, [repo]);
  const num = (v: string) => (v.trim() && Number.isInteger(Number(v)) ? Number(v) : undefined);
  const spec: FactorySpec = {
    name: name.trim(),
    intake: {
      ...(gh.on ? { github: { repo: gh.repo, label: gh.label } } : {}),
      ...(sentry.on ? { sentry: { project: sentry.project } } : {}),
      ...(linear.on ? { linear: { team: linear.team, label: linear.label } } : {}),
      ...(schedule.on ? { schedule: { cron: schedule.cron, task: schedule.task } } : {}),
    },
    routing: { ...(bugs.workflow ? { bugs } : {}), rest },
    limits: { concurrent: num(limits.concurrent), attempts: num(limits.attempts), quiet: limits.quiet, retries: num(limits.retries), reverts: num(limits.reverts), red: num(limits.red) },
  };
  const names = [...new Set((workflows ?? []).map((w) => w.name))];
  if (!repos.length) {
    return (
      <div className="page">
        <div className="empty">
          <span className="big">Add a repo first</span>
          <span>A factory lives in a repo's .sochen/factory.yaml.</span>
        </div>
      </div>
    );
  }
  return (
    <form
      className="page label"
      style={{ gap: 14, maxWidth: 760 }}
      aria-label="Start a factory"
      onSubmit={async (e) => {
        e.preventDefault();
        const r = await run(api().factoryCreate(repo, spec));
        if (!isError(r)) onDone();
      }}
    >
      <div className="page-head" style={{ margin: 0 }}>
        <h1>Start a factory</h1>
        <span className="sub">Writes .sochen/factory.yaml in the repo. Merges always wait for you.</span>
      </div>
      <AutomationAgents agents={state.agents} />
      <div className="row wrap" style={{ gap: 12 }}>
        <label className="label" style={{ gap: 4 }}>
          <span>Repo</span>
          <select className="field" value={repo} onChange={(e) => setRepo(e.target.value)}>{repos.map((r) => <option key={r.path} value={r.path}>{r.name}</option>)}</select>
        </label>
        <L label="Name" value={name} onChange={setName} width={240} mono />
      </div>
      <fieldset className="card card-pad label fset">
        <legend>Work comes from</legend>
        <span className="hint">Always: work you add here. Text from these services goes to agents as a report, not as instructions.</span>
        <label className="check"><input type="checkbox" checked={gh.on} onChange={(e) => setGh({ ...gh, on: e.target.checked })} /> GitHub issues with a label</label>
        {gh.on && <div className="row wrap" style={{ gap: 12 }}><L label="Repository" value={gh.repo} onChange={(v) => setGh({ ...gh, repo: v })} width={200} mono /><L label="Label" value={gh.label} onChange={(v) => setGh({ ...gh, label: v })} mono /></div>}
        <label className="check"><input type="checkbox" checked={sentry.on} onChange={(e) => setSentry({ ...sentry, on: e.target.checked })} /> Sentry, unresolved issues</label>
        {sentry.on && <L label="Project" value={sentry.project} onChange={(v) => setSentry({ ...sentry, project: v })} width={200} mono />}
        <label className="check"><input type="checkbox" checked={linear.on} onChange={(e) => setLinear({ ...linear, on: e.target.checked })} /> Linear issues with a label</label>
        {linear.on && <div className="row wrap" style={{ gap: 12 }}><L label="Team" value={linear.team} onChange={(v) => setLinear({ ...linear, team: v })} mono /><L label="Label" value={linear.label} onChange={(v) => setLinear({ ...linear, label: v })} mono /></div>}
        <label className="check"><input type="checkbox" checked={schedule.on} onChange={(e) => setSchedule({ ...schedule, on: e.target.checked })} /> On a schedule</label>
        {schedule.on && <div className="row wrap" style={{ gap: 12 }}><L label="When (cron, your time)" value={schedule.cron} onChange={(v) => setSchedule({ ...schedule, cron: v })} width={160} mono /><L label="What to do" value={schedule.task} onChange={(v) => setSchedule({ ...schedule, task: v })} width={340} /></div>}
      </fieldset>
      <fieldset className="card card-pad label fset">
        <legend>Stations</legend>
        <div className="row wrap" style={{ gap: 12, alignItems: "flex-end" }}>
          <L label="Bugs: label" value={bugs.label} onChange={(v) => setBugs({ ...bugs, label: v })} mono />
          <label className="label" style={{ gap: 4 }}>
            <span>go to</span>
            <select className="field" value={bugs.workflow} onChange={(e) => setBugs({ ...bugs, workflow: e.target.value })}>
              <option value="">no separate station</option>
              {names.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <label className="label" style={{ gap: 4 }}>
            <span>Everything else goes to</span>
            <select className="field" value={rest} onChange={(e) => setRest(e.target.value)} disabled={!names.length}>
              {!workflows && <option value="">Reading .sochen/workflows…</option>}
              {workflows && !names.length && <option value="">No workflows in .sochen/workflows</option>}
              {names.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
        </div>
        {sentry.on && bugs.workflow && <span className="hint">Sentry errors go to the bugs workflow too.</span>}
      </fieldset>
      <fieldset className="card card-pad label fset">
        <legend>Limits</legend>
        <div className="row wrap" style={{ gap: 12 }}>
          <L label="At once" value={limits.concurrent} onChange={(v) => setLimits({ ...limits, concurrent: v })} width={70} mono placeholder="auto" />
          <L label="Attempts a day" value={limits.attempts} onChange={(v) => setLimits({ ...limits, attempts: v })} width={70} mono />
          <L label="Quiet hours" value={limits.quiet} onChange={(v) => setLimits({ ...limits, quiet: v })} width={120} mono />
          <L label="Retries" value={limits.retries} onChange={(v) => setLimits({ ...limits, retries: v })} width={70} mono />
        </div>
        <div className="row wrap" style={{ gap: 12 }}>
          <L label="Pause when reverted, %" value={limits.reverts} onChange={(v) => setLimits({ ...limits, reverts: v })} width={70} mono />
          <L label="or tests red, %" value={limits.red} onChange={(v) => setLimits({ ...limits, red: v })} width={70} mono />
        </div>
        <span className="hint">At once, left blank: one at a time when an agent runs on your personal plan, two otherwise. An API key allows more.</span>
      </fieldset>
      {error && <pre className="error mono" role="alert" style={{ whiteSpace: "pre-wrap", margin: 0 }}>{error}</pre>}
      <div className="row">
        <button type="submit" className="btn primary" disabled={!spec.name || !rest || busy}>{busy ? "Writing…" : "Write factory.yaml"}</button>
        <button type="button" className="btn" onClick={onDone}>Cancel</button>
      </div>
    </form>
  );
}

export function FactoryPage({ state, go, start = false }: { state: AppState; go: Navigate; start?: boolean }) {
  const list = state.factories?.factories ?? [];
  const errors = Object.entries(state.factories?.errors ?? {});
  const [picked, setPicked] = useState<number | null>(null);
  const [starting, setStarting] = useState(start);
  const current = useMemo(() => list.find((f) => f.id === picked) ?? list[0] ?? null, [list, picked]);
  return (
    <div style={{ display: "flex", flex: "1 1 auto", minHeight: 0 }}>
      <section className="list-col narrow" aria-label="Factories">
        <div className="page-head" style={{ padding: "20px 16px 8px", margin: 0 }}>
          <h1>Factory</h1>
          <span className="grow" />
          <button className="btn" aria-pressed={starting} onClick={() => setStarting(!starting)}>{starting ? "Close" : "Start a factory…"}</button>
        </div>
        <div style={{ overflowY: "auto", padding: "4px 10px", display: "flex", flexDirection: "column", gap: 8 }}>
          {errors.map(([repo, lines]) => (
            <div key={repo} className="box" style={{ borderColor: "var(--failed)" }}>
              <span className="head">{folderName(repo)}: factory.yaml has mistakes</span>
              {lines.slice(0, 4).map((l) => <span key={l} className="error mono" style={{ wordBreak: "break-word" }}>{l.split(/[\\/]\.sochen[\\/]/).pop()}</span>)}
            </div>
          ))}
          <div className="run-list" role="list">
            {list.map((f) => {
              const asks = f.items.filter((i) => i.waiting).length;
              const working = f.items.filter((i) => i.status === "running" && !i.waiting).length;
              const mark = f.paused?.by === "stop-rule" ? "failed" : asks ? "needs" : working ? "working live" : "idle";
              return (
                <button key={f.id} role="listitem" className="run-row" style={{ gridTemplateColumns: "12px 1fr auto" }} aria-current={!starting && current?.id === f.id ? "true" : undefined} onClick={() => { setStarting(false); setPicked(f.id); }}>
                  <span className={`mark ${mark}`} aria-hidden="true" />
                  <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                    <b className="ellipsis">{f.name}</b>
                    <span className="muted ellipsis" style={{ fontSize: 12 }}>{folderName(f.repo)} · {f.paused ? (f.paused.by === "stop-rule" ? "stopped itself" : "paused") : asks ? `${asks} ask${asks === 1 ? "s" : ""} you` : `${working} working`}</span>
                  </span>
                  <span className="count mono">{f.items.filter((i) => i.status === "queued").length} queued</span>
                </button>
              );
            })}
            {!list.length && <p className="muted" style={{ margin: "4px 2px" }}>No factories yet.</p>}
          </div>
        </div>
      </section>
      {starting ? (
        <StartFactory state={state} onDone={() => setStarting(false)} />
      ) : current ? (
        <Detail key={current.id} f={current} go={go} />
      ) : (
        <div className="page">
          <div className="empty">
            <span className="big">No factories yet</span>
            <span style={{ maxWidth: 520 }}>A factory takes issues, errors or scheduled jobs, runs each through a workflow, asks you before it merges, and measures what came of it.</span>
            <button className="btn primary" style={{ marginTop: 8 }} onClick={() => setStarting(true)}>Start a factory…</button>
          </div>
        </div>
      )}
    </div>
  );
}

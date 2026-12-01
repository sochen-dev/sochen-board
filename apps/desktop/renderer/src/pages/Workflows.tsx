/**
 * Workflows: the orchestrator's runs as a list, and one run as its step
 * graph, with each step's status and attempts, its checkpoints to roll
 * back to, and approve, reject, retry and cancel.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ago, api, clock, folderName, isError, type AppState, type Checkpoint, type Run, type WorkflowInfo } from "../api";
import { useAct } from "../act";
import type { Navigate } from "../Shell";
import { AutomationAgents, Chip, CopyLine, useAction } from "../ui";

const STATUS: Record<Run["status"], { label: string; tone: "pass" | "failed" | "plain" }> = {
  queued: { label: "queued", tone: "plain" },
  running: { label: "running", tone: "plain" },
  succeeded: { label: "done", tone: "pass" },
  failed: { label: "stopped", tone: "failed" },
  canceled: { label: "canceled", tone: "plain" },
};

const SERVICE: Record<string, string> = { github: "GitHub", linear: "Linear", sentry: "Sentry", hubspot: "HubSpot", slack: "Slack" };
const NOTIFIED = { pending: "sending", sent: "sent", uncertain: "maybe sent; not repeated", failed: "not sent" } as const;

const BOX_H = 86;
const GAP_X = 24;
const GAP_Y = 14;

/** Columns by depth in the graph: a step sits one column right of its deepest need. Boxes share the width. */
function layout(steps: Run["steps"], available: number) {
  const top = steps.filter((s) => !s.parent);
  const depth = new Map<string, number>();
  const byName = new Map(top.map((s) => [s.name, s]));
  const visit = (name: string, seen = new Set<string>()): number => {
    if (depth.has(name)) return depth.get(name)!;
    if (seen.has(name)) return 0;
    seen.add(name);
    const s = byName.get(name);
    const d = s && s.needs.length ? Math.max(...s.needs.filter((n) => byName.has(n)).map((n) => visit(n, seen) + 1), 0) : 0;
    depth.set(name, d);
    return d;
  };
  for (const s of top) visit(s.name);
  const cols: Run["steps"][] = [];
  for (const s of top) (cols[depth.get(s.name) ?? 0] ??= []).push(s);
  const BOX_W = Math.max(132, Math.min(210, Math.floor((available - GAP_X * (cols.length - 1)) / Math.max(1, cols.length))));
  const pos = new Map<string, { x: number; y: number }>();
  cols.forEach((col, ci) => col.forEach((s, ri) => pos.set(s.name, { x: ci * (BOX_W + GAP_X), y: ri * (BOX_H + GAP_Y) })));
  const height = Math.max(...cols.map((c) => c.length), 1) * (BOX_H + GAP_Y);
  return { top, pos, boxW: BOX_W, width: cols.length * BOX_W + (cols.length - 1) * GAP_X, height };
}

/**
 * For a repo with no workflows: the example from the orchestrator's
 * README, shown in full, and written into the repo only on the button.
 */
function AddExample({ repo, onAdded }: { repo: string; onAdded: () => void }) {
  const [example, setExample] = useState<{ name: string; path: string; text: string } | null>(null);
  const [open, setOpen] = useState(false);
  const { error, run, busy } = useAction();
  useEffect(() => {
    let current = true;
    api().workflowExample().then((r) => current && !isError(r) && setExample(r));
    return () => {
      current = false;
    };
  }, []);
  if (!example) return null;
  return (
    <div className="card card-pad label" style={{ gap: 8 }}>
      <b>Start from an example</b>
      <span className="hint">{example.name}: write a failing test for a bug, fix it, run the repo's tests, ask you, merge. It goes in {example.path} in {folderName(repo)}, for you to change and commit.</span>
      <details open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
        <summary>Show the file</summary>
        <pre className="mono" style={{ whiteSpace: "pre-wrap", fontSize: 12, margin: "6px 0 0" }}>{example.text}</pre>
      </details>
      <span className="row">
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={async () => {
            const r = await run(api().addExampleWorkflow(repo));
            if (!isError(r)) onAdded();
          }}
        >
          Add {example.name}.yaml to this repo
        </button>
      </span>
      {error && <span className="error">{error}</span>}
    </div>
  );
}

function StartRun({ state, onStarted }: { state: AppState; onStarted: (id: string) => void }) {
  const repos = state.settings.repos;
  const [repo, setRepo] = useState(repos[0]?.path ?? "");
  const [found, setFound] = useState<{ workflows: WorkflowInfo[]; errors: string[] } | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [reread, setReread] = useState(0);
  const { error, run, busy } = useAction();
  useEffect(() => {
    if (!repo) return;
    let current = true;
    setFound(null);
    api().workflows(repo).then((r) => {
      if (!current) return;
      if (isError(r)) return setFound({ workflows: [], errors: [r.error] });
      setFound(r);
      setPicked(r.workflows[0]?.id ?? null);
      setInputs({});
    });
    return () => {
      current = false;
    };
  }, [repo, reread]);
  const wf = found?.workflows.find((w) => w.id === picked) ?? null;
  const missing = wf ? Object.entries(wf.inputs).some(([k, i]) => i.required && !(inputs[k] ?? i.default ?? "").trim()) : true;
  if (!repos.length) return <p className="muted" style={{ margin: "4px 2px" }}>Add a repo in Repos first; its workflows live in .sochen/workflows.</p>;
  return (
    <form
      className="card card-pad label"
      style={{ gap: 10 }}
      onSubmit={async (e) => {
        e.preventDefault();
        if (!wf || missing) return;
        const values = Object.fromEntries(Object.entries(wf.inputs).map(([k, i]) => [k, inputs[k] ?? i.default ?? ""]));
        const r = await run(api().startRun({ repo, workflow: wf.id, inputs: values }));
        if (!isError(r)) onStarted(r.runId);
      }}
    >
      <div className="row">
        <select className="field grow" aria-label="Repo" value={repo} onChange={(e) => setRepo(e.target.value)}>
          {repos.map((r) => <option key={r.path} value={r.path}>{r.name}</option>)}
        </select>
        <select className="field grow" aria-label="Workflow" value={picked ?? ""} onChange={(e) => setPicked(Number(e.target.value))} disabled={!found?.workflows.length}>
          {!found && <option value="">Reading .sochen/workflows…</option>}
          {found && !found.workflows.length && <option value="">No workflows in .sochen/workflows</option>}
          {found?.workflows.map((w) => <option key={w.id} value={w.id}>{w.name} · v{w.version}</option>)}
        </select>
      </div>
      {wf?.description && <span className="hint">{wf.description}</span>}
      {wf && Object.entries(wf.inputs).map(([k, i]) => (
        <label key={k} className="label">
          <span>{k}{i.required ? "" : " (optional)"}</span>
          <input className="field" placeholder={i.description ?? k} value={inputs[k] ?? i.default ?? ""} onChange={(e) => setInputs({ ...inputs, [k]: e.target.value })} />
        </label>
      ))}
      {found?.errors.slice(0, 3).map((line) => <span key={line} className="error mono">{line}</span>)}
      {found && !found.workflows.length && !found.errors.length && <AddExample repo={repo} onAdded={() => setReread((n) => n + 1)} />}
      <div className="row">
        <button type="submit" className="btn primary" disabled={!wf || missing || busy}>{busy ? "Starting…" : "Start run"}</button>
      </div>
      {error && <span className="error">{error}</span>}
    </form>
  );
}

/** The run's own ids and folders, for copying: kept out of the headings. */
function RunDetails({ run }: { run: Run }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const rows: [string, string | null][] = [["Run", run.id], ["Branch", run.branch], ["Worktree", run.worktree], ["Repo", run.repo]];
  useEffect(() => {
    if (!open) return;
    box.current?.focus();
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", away);
    return () => window.removeEventListener("mousedown", away);
  }, [open]);
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  return (
    <div style={{ position: "relative" }}>
      <button ref={button} className="btn" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}>Details</button>
      {open && (
        <div ref={box} tabIndex={-1} role="dialog" aria-label="Run details" className="card popover" onKeyDown={(e) => e.key === "Escape" && close()}>
          <dl className="details-dl">
            {rows.filter(([, v]) => v).map(([k, v]) => (
              <div key={k}><dt>{k}</dt><dd><CopyLine text={v!} /></dd></div>
            ))}
            <div><dt>Started</dt><dd className="mono">{new Date(run.createdAt).toLocaleString()}</dd></div>
          </dl>
        </div>
      )}
    </div>
  );
}

function RunDetail({ run, state }: { run: Run; state: AppState }) {
  const [step, setStep] = useState<string | null>(null);
  const [checkpoints, setCheckpoints] = useState<Checkpoint[] | null>(null);
  const [text, setText] = useState("");
  const { error, run: call, busy } = useAction();
  const { act, error: actError } = useAct();
  const area = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(900);
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const measure = () => setAvailable(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const { top, pos, width, height, boxW: BOX_W } = useMemo(() => layout(run.steps, available), [run.steps, available]);
  const selected = run.steps.find((s) => s.name === step) ?? run.steps.find((s) => s.status === "waiting" || s.status === "running") ?? top[0];
  const children = run.steps.filter((s) => s.parent === selected?.name);
  const need = state.needs.find((n) => n.key === `run:${run.id}:${selected?.name}`) ?? null;
  const stamp = run.steps.map((s) => `${s.name}:${s.status}:${s.attempts}`).join("|");

  useEffect(() => {
    api().checkpoints(run.id).then((r) => setCheckpoints(isError(r) ? [] : r.checkpoints));
  }, [run.id, stamp]);

  const mine = (checkpoints ?? []).filter((c) => c.step === selected?.name);
  const s = STATUS[run.status];
  return (
    <section className="page" aria-label={`Run: ${run.title}`}>
      <div className="page-head run-head">
        <span className="run-title">
          <h1 className="ellipsis" title={run.title}>{run.title}</h1>
          <span className="sub">{run.workflow ?? "workflow"} · {folderName(run.repo)} · {run.attemptsUsed} of {run.maxAttempts} tries used</span>
        </span>
        <Chip tone={s.tone}>{s.label}</Chip>
        <span className="grow" />
        <RunDetails run={run} />
        {(run.status === "running" || run.status === "queued") && <button className="btn" disabled={busy} onClick={() => call(api().cancelRun(run.id))}>Cancel run</button>}
        {(run.status === "failed" || run.status === "canceled") && <button className="btn primary" disabled={busy} onClick={() => call(api().retryRun(run.id))}>Retry</button>}
      </div>
      {run.reason && <p className={run.status === "failed" ? "error" : "muted"} style={{ marginTop: 0 }}>{run.reason}</p>}
      {(run.source || run.notifications?.length) ? (
        <div className="row wrap" style={{ gap: 6, marginBottom: 14 }}>
          {run.source && <Chip>From {SERVICE[run.source.service] ?? run.source.service} {run.source.ref}{run.source.title ? ` · ${run.source.title}` : ""}</Chip>}
          {run.notifications?.map((n, i) => (
            <span key={i} title={n.error ?? n.url ?? undefined}>
              <Chip tone={n.status === "sent" ? "pass" : n.status === "failed" ? "failed" : "plain"}>
                {n.status === "sent" ? "✓ " : ""}Told {n.to === "source" ? "the source" : (SERVICE[n.to ?? ""] ?? n.to)}: {NOTIFIED[n.status]}
              </Chip>
            </span>
          ))}
        </div>
      ) : null}
      <div ref={area} style={{ overflowX: "auto", marginBottom: 18 }}>
      <div className="dag" style={{ width, height }} role="group" aria-label="Steps">
        <svg width={width} height={height} aria-hidden="true">
          {top.flatMap((t) =>
            t.needs.filter((n) => pos.has(n)).map((n) => {
              const a = pos.get(n)!;
              const b = pos.get(t.name)!;
              const x1 = a.x + BOX_W;
              const y1 = a.y + BOX_H / 2;
              const x2 = b.x;
              const y2 = b.y + BOX_H / 2;
              return <path key={`${n}>${t.name}`} d={`M${x1} ${y1} C${x1 + GAP_X / 2} ${y1} ${x2 - GAP_X / 2} ${y2} ${x2} ${y2}`} fill="none" stroke="var(--control)" strokeWidth="1.5" />;
            }),
          )}
        </svg>
        {top.map((t) => {
          const p = pos.get(t.name)!;
          return (
            <button
              key={t.name}
              className={`step ${t.status}`}
              style={{ position: "absolute", left: p.x, top: p.y, height: BOX_H, width: BOX_W }}
              aria-pressed={selected?.name === t.name}
              onClick={() => setStep(t.name)}
            >
              <span className="row" style={{ justifyContent: "space-between" }}>
                <b className="ellipsis">{t.name}</b>
                {t.status === "succeeded" ? <span className="tick-ok" aria-hidden="true">✓</span> : <span className={`mark ${t.status === "waiting" ? "needs" : t.status === "failed" ? "failed" : t.status === "running" ? "working live" : "idle"}`} aria-hidden="true" />}
              </span>
              <span className="k ellipsis">{t.kind}</span>
              <span className="k ellipsis">{t.status} · {t.attempts} tr{t.attempts === 1 ? "y" : "ies"}{t.strikes ? ` · ${t.strikes} strike${t.strikes === 1 ? "" : "s"}` : ""}</span>
            </button>
          );
        })}
      </div>
      </div>
      {selected && (
        <div className="card card-pad label" style={{ gap: 10, color: "var(--ink)" }}>
          <div className="row">
            <h2>{selected.name}</h2>
            <Chip>{selected.kind}</Chip>
            <Chip tone={selected.status === "succeeded" ? "pass" : selected.status === "failed" ? "failed" : selected.status === "waiting" ? "needs" : "plain"}>{selected.status}</Chip>
            <span className="muted">
              {selected.attempts} tr{selected.attempts === 1 ? "y" : "ies"} · {selected.strikes} of 3 strikes
            </span>
          </div>
          {selected.needs.length > 0 && <span className="muted">Waits on {selected.needs.join(", ")}</span>}
          {selected.reason && <span className={selected.status === "failed" ? "error" : "muted"}>{selected.reason}</span>}
          {selected.note && <span className="hint">{selected.note.charAt(0).toUpperCase() + selected.note.slice(1)}</span>}
          {typeof selected.output?.reply === "string" && <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{String(selected.output.reply).slice(0, 1200)}</p>}
          {typeof selected.output?.verdict === "string" && (
            <span>Tests {String(selected.output.verdict)}{selected.output.reason ? `: ${String(selected.output.reason)}` : ""} · checked by Sochen Board</span>
          )}
          {children.length > 0 && (
            <ul className="plan">{children.map((c) => <li key={c.name}><span className="mono">{c.name}</span><span className="muted">{c.status}</span></li>)}</ul>
          )}
          {need && (
            <div className="box" style={{ borderColor: "var(--signal)" }}>
              <span className="head signal-text">Asks you</span>
              <span style={{ whiteSpace: "pre-wrap" }}>{need.detail}</span>
              {need.actions.some((a) => a.needsText) && (
                <input className="field" aria-label="Your answer" placeholder="Your answer" value={text} onChange={(e) => setText(e.target.value)} />
              )}
              <div className="row">
                {need.actions.map((a) => (
                  <button key={a.id} className={`btn ${a.primary ? "primary" : ""}`} disabled={a.needsText && !text.trim()} onClick={() => act(need, a, a.needsText ? text : undefined)}>{a.label}</button>
                ))}
                {need.actions.some((a) => a.risky) && <span className="acting">{state.me.name ? `Approving as ${state.me.name} · ` : ""}passkey or security key</span>}
              </div>
              {actError && <span className="error">{actError}</span>}
            </div>
          )}
          <div className="label">
            <span className="hint">Checkpoints · a hidden git ref after every agent turn; rolling back saves what it replaces first</span>
            {!checkpoints ? (
              <span className="muted">Reading checkpoints…</span>
            ) : mine.length ? (
              <ul className="plan">
                {mine.map((c) => (
                  <li key={c.seq} style={{ alignItems: "center" }}>
                    <span className="mono">#{c.seq}</span>
                    <span className="grow">{c.label}</span>
                    <span className="muted mono">{c.commit.slice(0, 8)} · {clock(c.createdAt)}</span>
                    <button className="btn small" disabled={busy} onClick={() => call(api().rollback(run.id, c.step, c.seq))}>Roll back to this</button>
                  </li>
                ))}
              </ul>
            ) : (
              <span className="muted">None for this step.</span>
            )}
          </div>
          {error && <span className="error" role="alert">{error}</span>}
        </div>
      )}
    </section>
  );
}

export function Workflows({ state, runId, go }: { state: AppState; runId: string | null; go: Navigate }) {
  const [starting, setStarting] = useState(false);
  const current = state.runs.find((r) => r.id === runId) ?? state.runs[0] ?? null;
  return (
    <div style={{ display: "flex", flex: "1 1 auto", minHeight: 0 }}>
      <section className="list-col" aria-label="Runs">
        <div className="page-head" style={{ padding: "20px 16px 8px", margin: 0 }}>
          <h1>Workflows</h1>
          <span className="grow" />
          <button className="btn" aria-expanded={starting} onClick={() => setStarting(!starting)}>{starting ? "Close" : "Start a run…"}</button>
        </div>
        <div style={{ overflowY: "auto", padding: "4px 10px", display: "flex", flexDirection: "column", gap: 10 }}>
          {starting && <AutomationAgents agents={state.agents} />}
          {starting && <StartRun state={state} onStarted={(id) => { setStarting(false); go({ route: "workflows", runId: id }); }} />}
          <div className="run-list" role="list">
            {state.runs.map((r) => (
              <button key={r.id} role="listitem" className="run-row" aria-current={current?.id === r.id ? "true" : undefined} onClick={() => go({ route: "workflows", runId: r.id })}>
                <span className={`mark ${r.waiting.length ? "needs" : r.status === "failed" ? "failed" : r.status === "running" ? "working live" : r.status === "succeeded" ? "done" : "idle"}`} aria-hidden="true" />
                <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                  <b className="ellipsis" title={r.title}>{r.title}</b>
                  <span className="muted ellipsis" style={{ fontSize: 12 }}>{r.workflow ?? "workflow"} · {folderName(r.repo)} · {r.waiting.length ? "asks you" : r.steps.find((s) => s.status === "running")?.name ?? STATUS[r.status].label}</span>
                </span>
                <Chip tone={STATUS[r.status].tone}>{STATUS[r.status].label}</Chip>
                <span className="count mono">{ago(r.createdAt)}</span>
              </button>
            ))}
            {!state.runs.length && !starting && <p className="muted" style={{ margin: "4px 2px" }}>No runs yet.</p>}
          </div>
        </div>
      </section>
      {current ? (
        <RunDetail key={current.id} run={current} state={state} />
      ) : (
        <div className="page">
          <div className="empty">
            <span className="big">No workflow runs yet</span>
            <span style={{ maxWidth: 520 }}>A workflow is a repo's own recipe in .sochen/workflows: build, test, review, ask you, merge. Each run keeps going if the app closes, and picks up when Sochen Board starts again. For a repo with none, Start a run offers an example to add.</span>
            {!starting && <button className="btn primary" style={{ marginTop: 8 }} onClick={() => setStarting(true)}>Start a run…</button>}
          </div>
        </div>
      )}
    </div>
  );
}

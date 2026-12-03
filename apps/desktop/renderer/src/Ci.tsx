/**
 * CI of a task's pushed work: push the branch, open a pull request, and
 * each push's CI as a pipeline (a graph built from the jobs and their
 * needs, and the same as a list), with a failing job's log sent to the
 * agent only on the person's click. The main process reads CI (ci.mjs);
 * this page only draws what it is given and asks it to act.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ago, api, isError, type AppState, type CiJob, type CiNode, type CiPipeline, type CiPush, type CiRepoRuns, type CiRun, type CiState, type CiTaskView, type PushConfirm, type Session,
} from "./api";
import { Chip, useAction, useNow } from "./ui";

export const CI_LABEL: Record<CiState, string> = {
  none: "not started",
  queued: "queued",
  running: "running",
  success: "passed",
  failure: "failed",
  cancelled: "cancelled",
  skipped: "skipped",
};

/** GitHub's status and conclusion (a run on the Repos page) as one state, as main/ci.mjs reads them. */
export function stateOfRun(status: string | null, conclusion: string | null): CiState {
  if (status && status !== "completed") return status === "in_progress" ? "running" : "queued";
  if (conclusion === "success") return "success";
  if (conclusion === "skipped" || conclusion === "neutral") return "skipped";
  if (conclusion === "cancelled" || conclusion === "stale") return "cancelled";
  return "failure";
}

/** A CI state's mark: a shape each (tick, cross, ring, dashed ring, slash), never colour alone. */
export function CiMark({ state, size = 12, label = true }: { state: CiState; size?: number; label?: boolean }) {
  const common = { width: size, height: size, viewBox: "0 0 12 12", className: `ci-mark ${state}`, ...(label ? { role: "img", "aria-label": `CI ${CI_LABEL[state]}` } : { "aria-hidden": true }) } as const;
  switch (state) {
    case "success":
      return <svg {...common}><circle cx="6" cy="6" r="5.5" className="fill" /><path d="M3.4 6.2 5.2 8l3.4-3.8" className="on-fill" /></svg>;
    case "failure":
      return <svg {...common}><circle cx="6" cy="6" r="5.5" className="fill" /><path d="M4 4l4 4M8 4 4 8" className="on-fill" /></svg>;
    case "running":
      return <svg {...common}><circle cx="6" cy="6" r="4.5" className="ring" /><path d="M6 1.5a4.5 4.5 0 0 1 4.5 4.5" className="arc" /></svg>;
    case "queued":
      return <svg {...common}><circle cx="6" cy="6" r="4.5" className="ring dashed" /></svg>;
    case "cancelled":
    case "skipped":
      return <svg {...common}><circle cx="6" cy="6" r="4.5" className="ring" /><path d="M3 9 9 3" className="ring" /></svg>;
    default:
      return <svg {...common}><circle cx="6" cy="6" r="4.5" className="ring faint" /></svg>;
  }
}

/** "45s", "3m 12s", "1h 4m". */
export function span(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** How long a node or job has taken, or has been running for. */
function took(item: { durationMs: number | null; startedAt: string | null; state: CiState }, now: number) {
  if (item.durationMs !== null) return span(item.durationMs);
  if (item.state === "running" && item.startedAt) return `${span(now - Date.parse(item.startedAt))} so far`;
  return "";
}

const openLink = (url: string | null) => url && api().ciOpenLink(url);
const short = (sha: string) => sha.slice(0, 7);

// ── The graph ──────────────────────────────────────────────────────────

const W = 156;
const H = 46;
const COL_GAP = 40;
const ROW_GAP = 12;

/** Where each node sits: its stage's column, and its place in that column. */
function layout(p: CiPipeline) {
  const rows = new Map<number, number>();
  const at = new Map<string, { x: number; y: number; col: number; row: number }>();
  for (const n of p.nodes) {
    const row = rows.get(n.column) ?? 0;
    rows.set(n.column, row + 1);
    at.set(n.id, { x: n.column * (W + COL_GAP), y: row * (H + ROW_GAP), col: n.column, row });
  }
  const height = Math.max(1, ...rows.values()) * (H + ROW_GAP) - ROW_GAP;
  const width = Math.max(1, p.columns) * (W + COL_GAP) - COL_GAP;
  return { at, width, height };
}

function nodeLabel(n: CiNode, byId: Map<string, CiNode>, now: number) {
  const parts = [`${n.label}: ${CI_LABEL[n.state]}`];
  const t = took(n, now);
  if (t) parts.push(t);
  if (n.matrix) parts.push(`${n.jobs.length} matrix job${n.jobs.length === 1 ? "" : "s"}`);
  if (n.needs.length) parts.push(`needs ${n.needs.map((x) => byId.get(x)?.label ?? x).join(", ")}`);
  return parts.join(", ");
}

/**
 * The pipeline as a graph: a button per job, edges for needs. Arrow keys
 * move between jobs (left and right across stages, up and down within
 * one); Enter opens a job's details.
 */
function PipelineGraph({ p, selected, onSelect, now }: { p: CiPipeline; selected: string | null; onSelect: (id: string) => void; now: number }) {
  const { at, width, height } = useMemo(() => layout(p), [p]);
  const byId = useMemo(() => new Map(p.nodes.map((n) => [n.id, n])), [p]);
  const [focusAt, setFocus] = useState(0);
  // Another attempt can have fewer jobs: the graph always keeps one tab stop.
  const focus = Math.min(focusAt, Math.max(0, p.nodes.length - 1));
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const move = (to: number) => {
    if (to < 0 || to >= p.nodes.length) return;
    setFocus(to);
    refs.current[to]?.focus();
  };
  const onKey = (e: React.KeyboardEvent, i: number) => {
    const here = at.get(p.nodes[i].id)!;
    const find = (col: number, row: number) => {
      const inCol = p.nodes.map((n, j) => [j, at.get(n.id)!] as const).filter(([, a]) => a.col === col);
      if (!inCol.length) return -1;
      return inCol.reduce((best, cur) => (Math.abs(cur[1].row - row) < Math.abs(best[1].row - row) ? cur : best))[0];
    };
    let to = -1;
    if (e.key === "ArrowRight") to = find(here.col + 1, here.row);
    else if (e.key === "ArrowLeft") to = find(here.col - 1, here.row);
    else if (e.key === "ArrowDown") to = p.nodes.findIndex((n) => at.get(n.id)!.col === here.col && at.get(n.id)!.row === here.row + 1);
    else if (e.key === "ArrowUp") to = p.nodes.findIndex((n) => at.get(n.id)!.col === here.col && at.get(n.id)!.row === here.row - 1);
    else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = p.nodes.length - 1;
    else return;
    e.preventDefault();
    move(to);
  };
  return (
    <div className="ci-graph-scroll">
      <div className="ci-graph" role="group" aria-label="Pipeline graph: arrow keys move between jobs, Enter shows a job" style={{ width, height }}>
        <svg className="ci-edges" width={width} height={height} aria-hidden="true">
          {p.edges.map((e) => {
            const a = at.get(e.from);
            const b = at.get(e.to);
            if (!a || !b) return null;
            const x1 = a.x + W;
            const y1 = a.y + H / 2;
            const x2 = b.x;
            const y2 = b.y + H / 2;
            const bend = COL_GAP / 2;
            return <path key={`${e.from}-${e.to}`} d={`M${x1} ${y1} C${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`} className={`ci-edge ${byId.get(e.from)?.state ?? ""}`} />;
          })}
        </svg>
        {p.nodes.map((n, i) => {
          const a = at.get(n.id)!;
          return (
            <button
              key={n.id}
              ref={(el) => {
                refs.current[i] = el;
              }}
              className={`ci-node ${n.state}`}
              style={{ left: a.x, top: a.y, width: W, height: H }}
              tabIndex={i === focus ? 0 : -1}
              aria-pressed={selected === n.id}
              aria-label={nodeLabel(n, byId, now)}
              onFocus={() => setFocus(i)}
              onKeyDown={(e) => onKey(e, i)}
              onClick={() => onSelect(n.id)}
            >
              <CiMark state={n.state} label={false} />
              <span className="ci-node-text">
                <span className="ellipsis">{n.label}</span>
                <span className="ci-node-meta mono">
                  {n.matrix ? `${n.jobs.length}× · ` : ""}
                  {(took(n, now).replace(" so far", "")) || CI_LABEL[n.state]}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** The same pipeline as a table: stage, job, state, time, needs, a link; matrix jobs under their group. */
function PipelineList({ p, now, onSelect }: { p: CiPipeline; now: number; onSelect: (id: string) => void }) {
  const byId = new Map(p.nodes.map((n) => [n.id, n]));
  return (
    <table className="ci-list">
      <caption className="sr-only">Pipeline jobs, by stage</caption>
      <thead>
        <tr><th scope="col">Stage</th><th scope="col">Job</th><th scope="col">State</th><th scope="col">Time</th><th scope="col">Needs</th><th scope="col"><span className="sr-only">Links</span></th></tr>
      </thead>
      <tbody>
        {p.nodes.flatMap((n) => [
          <tr key={n.id}>
            <td className="mono">{n.column + 1}</td>
            <th scope="row"><button className="link" onClick={() => onSelect(n.id)}>{n.label}</button>{n.matrix ? <span className="muted"> · matrix of {n.jobs.length}</span> : null}</th>
            <td><span className="row" style={{ gap: 6 }}><CiMark state={n.state} label={false} />{CI_LABEL[n.state]}</span></td>
            <td className="mono">{took(n, now)}</td>
            <td>{n.needs.map((x) => byId.get(x)?.label ?? x).join(", ") || <span className="muted">none</span>}</td>
            <td>{n.url && !n.matrix && <button className="btn small quiet" onClick={() => openLink(n.url)} aria-label={`${n.label} on GitHub`}>GitHub</button>}</td>
          </tr>,
          ...(n.matrix
            ? n.jobs.map((j) => (
                <tr key={`${n.id}:${j.id}`} className="ci-sub">
                  <td />
                  <th scope="row" className="ci-sub-name">{j.name}</th>
                  <td><span className="row" style={{ gap: 6 }}><CiMark state={j.state} label={false} />{CI_LABEL[j.state]}</span></td>
                  <td className="mono">{took(j, now)}</td>
                  <td />
                  <td>{j.url && <button className="btn small quiet" onClick={() => openLink(j.url)} aria-label={`${j.name} on GitHub`}>GitHub</button>}</td>
                </tr>
              ))
            : []),
        ])}
      </tbody>
    </table>
  );
}

/** One node's jobs, with their links and, for a failed one, the button that sends its log to the agent. */
function NodeDetail({ n, now, failing, onSend, busy }: { n: CiNode; now: number; failing: Set<number>; onSend: (job: CiJob) => void; busy: boolean }) {
  return (
    <div className="ci-detail" role="region" aria-label={`${n.label}: details`}>
      <div className="row" style={{ gap: 8 }}>
        <CiMark state={n.state} />
        <b>{n.label}</b>
        <span className="muted">{CI_LABEL[n.state]}{took(n, now) ? ` · ${took(n, now)}` : ""}</span>
      </div>
      {!n.jobs.length && <span className="hint">Not started yet: it waits for the jobs it needs.</span>}
      {n.jobs.map((j) => (
        <div key={j.id} className="ci-job">
          <CiMark state={j.state} />
          <span className="grow ellipsis">{j.name}</span>
          <span className="mono muted">{took(j, now)}</span>
          {j.url && <button className="btn small quiet" onClick={() => openLink(j.url)}>Open on GitHub</button>}
          {failing.has(j.id) && <button className="btn small" disabled={busy} onClick={() => onSend(j)}>Send failure to agent</button>}
        </div>
      ))}
    </div>
  );
}

function RunCard({ run, now, failing, onSend, busy }: { run: CiRun; now: number; failing: Set<number>; onSend: (job: CiJob) => void; busy: boolean }) {
  const [attempt, setAttempt] = useState(run.attempt);
  const [mode, setMode] = useState<"graph" | "list">("graph");
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => setAttempt(run.attempt), [run.attempt]);
  const shown = run.attempts.find((a) => a.attempt === attempt) ?? run.attempts.at(-1);
  if (!shown) return null;
  const p = shown.pipeline;
  const node = p.nodes.find((n) => n.id === selected) ?? null;
  return (
    <section className="card ci-run" aria-label={`Workflow ${run.name}`}>
      <div className="row wrap" style={{ gap: 8 }}>
        <CiMark state={run.state} />
        <b>{run.name}</b>
        {run.event && <span className="muted">on {run.event}</span>}
        <span className="grow" />
        <span className="row" role="group" aria-label="Show as" style={{ gap: 2 }}>
          <button className={`btn small ${mode === "graph" ? "" : "quiet"}`} aria-pressed={mode === "graph"} onClick={() => setMode("graph")}>Graph</button>
          <button className={`btn small ${mode === "list" ? "" : "quiet"}`} aria-pressed={mode === "list"} onClick={() => setMode("list")}>List</button>
        </span>
        {run.url && <button className="btn small quiet" onClick={() => openLink(run.url)}>Open on GitHub</button>}
      </div>
      {run.attempts.length > 1 && (
        <div className="row wrap" role="group" aria-label="Attempts: a re-run keeps the earlier ones" style={{ gap: 4 }}>
          {run.attempts.map((a) => (
            <button key={a.attempt} className={`btn small ci-attempt ${a.attempt === shown.attempt ? "" : "quiet"}`} aria-pressed={a.attempt === shown.attempt} onClick={() => setAttempt(a.attempt)}>
              <CiMark state={a.state} label={false} /> Attempt {a.attempt}{a.latest ? " (latest)" : " (before a re-run)"}
              <span className="sr-only">: {CI_LABEL[a.state]}</span>
            </button>
          ))}
        </div>
      )}
      {!p.nodes.length && <span className="hint">No jobs yet.</span>}
      {p.nodes.length > 0 && (mode === "graph" ? <PipelineGraph p={p} selected={selected} onSelect={(id) => setSelected(id === selected ? null : id)} now={now} /> : <PipelineList p={p} now={now} onSelect={setSelected} />)}
      {!run.edgesKnown && p.nodes.length > 1 && <span className="hint">The workflow file could not be read at this commit, so the jobs show without their needs.</span>}
      {node && <NodeDetail n={node} now={now} failing={failing} onSend={onSend} busy={busy} />}
    </section>
  );
}

function PushConfirmCard({ c, onPush, onCancel, busy }: { c: PushConfirm; onPush: () => void; onCancel: () => void; busy: boolean }) {
  const card = useRef<HTMLDivElement | null>(null);
  // A dialog keeps the keyboard: Tab goes round its buttons, Escape cancels.
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
      return;
    }
    if (e.key !== "Tab") return;
    const buttons = [...(card.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    if (!buttons.length) return;
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.shiftKey ? (at <= 0 ? buttons.length - 1 : at - 1) : at === buttons.length - 1 ? 0 : at + 1;
    e.preventDefault();
    buttons[next].focus();
  };
  return (
    <div ref={card} className="card card-pad ci-confirm" role="alertdialog" aria-modal="true" aria-labelledby="ci-confirm-title" aria-describedby="ci-confirm-text" onKeyDown={onKey}>
      <b id="ci-confirm-title">Push to {c.remote} for the first time?</b>
      <span id="ci-confirm-text" className="hint">
        Sochen Board pushes <span className="mono">{c.branch}</span> to <span className="mono">{c.url}</span> with your own git and its credentials, never forced, and runs none of the repo's git hooks (the worktree is the agent's).{" "}
        The branch takes with it every commit it is built on that {c.remote} does not have yet{c.unpushed ? <>: <b>{c.unpushed} now</b>, including any of your own on your branch you have not pushed</> : ""}.{" "}
        {c.ci ? `It then shows the commit's ${c.ci} runs here. ` : ""}This is asked once for this repo.
      </span>
      <span className="row">
        <button className="btn primary" disabled={busy} autoFocus onClick={onPush}>Push</button>
        <button className="btn quiet" onClick={onCancel}>Cancel</button>
      </span>
    </div>
  );
}

/** The CI tab of a task. */
export function CiPane({ s, state }: { s: Session; state: AppState }) {
  const line = state.ci?.tasks[s.id] ?? null;
  const [view, setView] = useState<CiTaskView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<PushConfirm | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const { error, busy, run } = useAction();
  const now = useNow(5_000);
  const load = useCallback(() => {
    api().ciTask(s.id).then((r) => {
      if (isError(r)) setLoadError(r.error);
      else {
        setLoadError(null);
        setView(r.ci);
      }
    });
  }, [s.id]);
  useEffect(load, [load, line?.at, line?.sha, line?.state, line?.pr?.url]);

  if (s.external || !s.worktree) {
    return <div className="tab-body"><span className="muted">This task works in your own checkout; push it with your own git. CI shows here for tasks in their own worktree.</span></div>;
  }
  const working = ["working", "checking", "blocked", "starting"].includes(s.status);
  const push = async (confirmed = false) => {
    setSaid(null);
    const r = await run(api().push(s.id, confirmed));
    if (isError(r)) return;
    if (r.confirm) setConfirm(r.confirm);
    else {
      setConfirm(null);
      setSelected(null);
      setSaid(r.pushed ? `Pushed ${short(r.pushed.sha)} to ${r.pushed.remote}.` : null);
      load();
    }
  };
  const pushes = view?.pushes ?? [];
  const current: CiPush | null = pushes.find((p) => p.sha === selected) ?? pushes.at(-1) ?? null;
  const ciView = current?.view ?? null;
  const failing = new Set((ciView?.failing ?? []).map((f) => f.jobId).filter((x): x is number => typeof x === "number"));
  const send = async (job: { id: number; name: string }) => {
    if (!current) return;
    setSaid(null);
    const r = await run(api().ciSendFailure(s.id, current.sha, job.id));
    if (!isError(r)) setSaid(r.sent ? `Sent the failing log of "${job.name}" to the agent.` : r.waiting === "limit" ? `The failing log of "${job.name}" waits for ${s.agentLabel}'s usage limit to reset, then goes first.` : `The failing log of "${job.name}" goes to the agent after its turn.`);
  };
  return (
    <div className="tab-body ci-pane">
      <div className="row wrap" style={{ gap: 8 }}>
        <button className="btn" disabled={busy || working} title={working ? "Wait for the agent to finish its turn" : "Commit this task's work and push its branch with your own git"} onClick={() => push(false)}>
          Push branch
        </button>
        {view?.provider && pushes.length > 0 && !view.pr && (
          <button className="btn" disabled={busy || !view.connected} title={view.connected ? "Open a pull request from this branch into the default branch" : "Connect GitHub in Integrations first"} onClick={async () => { setSaid(null); await run(api().openPr(s.id)); load(); }}>
            Open pull request
          </button>
        )}
        {view?.pr?.url && <button className="link" onClick={() => openLink(view.pr!.url)}>Pull request #{view.pr.number}</button>}
        <span className="grow" />
        {view?.gate && <span title="Merges of this repo wait for CI to be green on the pushed head"><Chip tone="needs">CI gate on</Chip></span>}
        {current && <button className="btn small quiet" disabled={busy} onClick={async () => { await run(api().ciRefresh(s.id, current.sha)); load(); }}>Check now</button>}
      </div>
      {confirm && <PushConfirmCard c={confirm} busy={busy} onPush={() => push(true)} onCancel={() => setConfirm(null)} />}
      {error && <span className="error" role="alert">{error}</span>}
      {loadError && <span className="error" role="alert">{loadError}</span>}
      {said && <span className="hint" role="status">{said}</span>}
      {view && !view.provider && (
        <span className="hint">{view.remote ? `This repo's origin (${view.remote}) is not on GitHub, so its CI is not shown here. Pushing still works.` : "This repo has no origin remote to push to."}</span>
      )}
      {view?.provider && !view.connected && (
        <span className="hint">
          Connect GitHub in Integrations to see CI here. A fine-grained token for {view.provider.slug} needs {view.provider.permissions.filter((x) => !x.optional).map((x) => `${x.name}: ${x.access}`).join(", ")}
          {view.provider.permissions.some((x) => x.optional) ? `, and ${view.provider.permissions.filter((x) => x.optional).map((x) => `${x.name}: ${x.access}`).join(", ")} only to open pull requests` : ""}.
        </span>
      )}
      {view && !pushes.length && (
        <div className="empty">
          <span className="big">Nothing pushed yet</span>
          <span>Push this task's branch to run its CI; each push shows here as a pipeline.</span>
        </div>
      )}
      {pushes.length > 1 && (
        <div className="row wrap" role="group" aria-label="Pushes, newest last" style={{ gap: 4 }}>
          {pushes.map((p) => (
            <button key={p.sha} className={`btn small ${p.sha === current?.sha ? "" : "quiet"}`} aria-pressed={p.sha === current?.sha} onClick={() => setSelected(p.sha)}>
              <CiMark state={p.view?.state ?? "none"} label={false} />
              <span className="mono">{short(p.sha)}</span>
              {p.at && <span className="muted">{ago(p.at, now)} ago</span>}
              <span className="sr-only">CI {CI_LABEL[p.view?.state ?? "none"]}</span>
            </button>
          ))}
        </div>
      )}
      {current && (
        <div className="row wrap" style={{ gap: 8 }}>
          <CiMark state={ciView?.state ?? "none"} />
          <b>CI {CI_LABEL[ciView?.state ?? "none"]}</b>
          <span className="muted">on <span className="mono">{short(current.sha)}</span>{current.branch ? <> · <span className="mono">{current.branch}</span></> : null}{current.at ? ` · pushed ${ago(current.at, now)} ago` : ""}</span>
        </div>
      )}
      {ciView?.error && <span className="error" role="alert">{ciView.error}</span>}
      {ciView?.note && <span className="hint">{ciView.note}</span>}
      {current && ciView && !ciView.runs.length && !ciView.error && !ciView.note && <span className="hint">Waiting for CI to start on this commit…</span>}
      {ciView && ciView.failing.length > 0 && (
        <div className="card card-pad ci-failing" role="region" aria-label="Failing jobs">
          <b>Failed</b>
          {ciView.failing.map((f, i) => (
            <div key={`${f.jobId ?? f.job}-${i}`} className="ci-job">
              <CiMark state="failure" />
              <span className="grow ellipsis">{f.job ?? f.run ?? "a job"}{f.step ? <span className="muted"> · at “{f.step}”</span> : null}</span>
              {f.url && <button className="btn small quiet" onClick={() => openLink(f.url)}>Open on GitHub</button>}
              {f.jobId && (
                <button className="btn small" disabled={busy} title="The failing step's log, cut to its end, secrets scrubbed, fenced as CI's text, as the agent's next prompt" onClick={() => send({ id: f.jobId!, name: f.job ?? "the job" })}>
                  Send failure to agent
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {ciView?.runs.map((r) => <RunCard key={r.id} run={r} now={now} failing={failing} onSend={send} busy={busy} />)}
      {ciView && ciView.checks.length > 0 && (
        <div className="card card-pad" role="region" aria-label="Other checks">
          <b>Other checks</b>
          {ciView.checks.map((c) => (
            <div key={c.id} className="ci-job">
              <CiMark state={c.state} />
              <span className="grow ellipsis">{c.name}{c.app ? <span className="muted"> · {c.app}</span> : null}</span>
            </div>
          ))}
        </div>
      )}
      {ciView && (
        <span className="hint">
          {ciView.paused
            ? "Checked every few minutes while Sochen Board is in the background and no agent is working."
            : ciView.settled && !ciView.nextAt
              ? "Finished: not checked again."
              : `${ciView.complete && !ciView.settled ? "Finished; checking for a minute more in case another run starts. " : ""}${ciView.nextAt ? `Checked ${ago(ciView.checkedAt, now)} ago; next in ${span(Math.max(0, ciView.nextAt - now))}.` : `Checked ${ago(ciView.checkedAt, now)} ago.`}`}
        </span>
      )}
    </div>
  );
}

/** The Repos page: the latest CI runs on a repo's default branch. */
export function RepoRuns({ repo }: { repo: string }) {
  const [data, setData] = useState<CiRepoRuns | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = useNow(30_000);
  useEffect(() => {
    api().ciRepo(repo).then((r) => (isError(r) ? setError(r.error) : setData(r.ci)));
  }, [repo]);
  if (error) return <span className="error" role="alert">{error}</span>;
  if (!data) return <span className="hint">Reading CI…</span>;
  if (data.reason) return <span className="hint">{data.reason}</span>;
  if (!data.runs.length) return <span className="hint">No runs on {data.branch} yet.</span>;
  return (
    <ul className="ci-repo-runs" aria-label={`Latest ${data.provider} runs on ${data.branch}`}>
      {data.runs.map((r) => {
        const st = stateOfRun(r.status, r.conclusion);
        return (
          <li key={r.id}>
            <CiMark state={st} />
            <span className="grow ellipsis"><b>{r.name}</b>{r.title && r.title !== r.name ? <span className="muted"> · {r.title}</span> : null}</span>
            <span className="mono muted">{r.sha ? short(r.sha) : ""}</span>
            {r.attempt > 1 && <span className="muted">re-run {r.attempt}</span>}
            <span className="muted">{r.updatedAt ? `${ago(r.updatedAt, now)} ago` : ""}</span>
            {r.url && <button className="btn small quiet" onClick={() => openLink(r.url)} aria-label={`${r.name} on GitHub`}>GitHub</button>}
          </li>
        );
      })}
    </ul>
  );
}

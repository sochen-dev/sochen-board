/** Workflow runs: what each one is doing, what it asks you, and a line to start one. */
import { useEffect, useState } from "react";
import { api, folderName, type AppState, type Run, type WorkflowInfo } from "./api";

const LABEL: Record<Run["status"], string> = {
  queued: "queued",
  running: "running",
  succeeded: "done",
  failed: "stopped",
  canceled: "canceled",
};

type Result = Promise<{ ok: true } | { error: string }>;

/** Run a bridge call and keep its error, if any, for the row to show. */
function useAction() {
  const [error, setError] = useState<string | null>(null);
  const act = async (call: Result) => {
    const result = await call;
    setError("error" in result ? result.error : null);
  };
  return { error, act };
}

function RunRow({ run }: { run: Run }) {
  const [text, setText] = useState("");
  const { error, act } = useAction();
  const now = run.steps.filter((s) => s.status === "running" || (s.status === "waiting" && s.kind === "wait")).map((s) => s.name);
  const chip = run.status === "succeeded" ? "chip green" : run.status === "failed" ? "chip red" : "chip";
  return (
    <li className="run">
      <div className="run-head">
        <span className="run-name">
          {run.workflow ?? "workflow"} <span className="muted">· {folderName(run.repo)}</span>
        </span>
        <span className={chip}>{LABEL[run.status]}</span>
      </div>
      {run.status === "running" && now.length > 0 && <span className="muted">Now: {now.join(", ")}</span>}
      {run.reason && <span className="muted">{run.reason}</span>}
      {run.waiting.map((w) => (
        <div key={w.step} className="run-ask">
          <p>{w.ask}</p>
          {w.answer === "text" && (
            <input value={text} placeholder="Your answer" aria-label={`Answer to ${w.step}`} onChange={(e) => setText(e.target.value)} />
          )}
          <div className="actions">
            <button
              className="btn primary"
              disabled={w.answer === "text" && !text.trim()}
              onClick={() => act(api().answerRun(run.id, w.step, true, w.answer === "text" ? text.trim() : undefined))}
            >
              {w.answer === "text" ? "Send" : "Approve"}
            </button>
            <button className="btn" onClick={() => act(api().answerRun(run.id, w.step, false))}>Reject</button>
          </div>
        </div>
      ))}
      {run.status !== "succeeded" && (
        <div className="actions">
          {(run.status === "running" || run.status === "queued") && (
            <button className="btn quiet" onClick={() => act(api().cancelRun(run.id))}>Cancel run</button>
          )}
          {(run.status === "failed" || run.status === "canceled") && (
            <button className="btn quiet" onClick={() => act(api().retryRun(run.id))}>Retry</button>
          )}
        </div>
      )}
      {error && <span className="error">{error}</span>}
    </li>
  );
}

/** Pick a repo, one of its workflows and the workflow's inputs, then start it. */
function StartRun({ state }: { state: AppState }) {
  const repos = state.settings.repos;
  const [repo, setRepo] = useState(repos[0]?.path ?? "");
  const [found, setFound] = useState<{ workflows: WorkflowInfo[]; errors: string[] } | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const { error, act } = useAction();

  useEffect(() => {
    if (!repo) return;
    let current = true;
    api().workflows(repo).then((result) => {
      if (!current) return;
      if ("error" in result) return setFound({ workflows: [], errors: [result.error] });
      setFound(result);
      setPicked(result.workflows[0]?.id ?? null);
      setInputs({});
    });
    return () => {
      current = false;
    };
  }, [repo]);

  const workflow = found?.workflows.find((w) => w.id === picked) ?? null;
  const missing = workflow ? Object.entries(workflow.inputs).some(([key, input]) => input.required && !inputs[key]?.trim()) : true;
  const start = async () => {
    if (!workflow || missing || busy) return;
    setBusy(true);
    await act(api().startRun({ repo, workflow: workflow.id, inputs }));
    setBusy(false);
    setInputs({});
  };

  if (!repos.length) return <p className="muted">Add a repo below first; its workflows live in .sochen/workflows.</p>;
  return (
    <form
      className="run-start"
      onSubmit={(e) => {
        e.preventDefault();
        start();
      }}
    >
      <div className="pickers">
        <select aria-label="Repo folder" value={repo} onChange={(e) => setRepo(e.target.value)}>
          {repos.map((r) => (
            <option key={r.path} value={r.path} title={r.path}>{r.name}</option>
          ))}
        </select>
        <select aria-label="Workflow" value={picked ?? ""} onChange={(e) => setPicked(Number(e.target.value))} disabled={!found?.workflows.length}>
          {!found?.workflows.length && <option value="">No workflows here</option>}
          {found?.workflows.map((w) => (
            <option key={w.id} value={w.id} title={w.description ?? ""}>{w.name}</option>
          ))}
        </select>
      </div>
      {workflow?.description && <span className="muted">{workflow.description}</span>}
      {workflow && Object.keys(workflow.inputs).length > 0 && (
        <div className="then">
          {Object.entries(workflow.inputs).map(([key, input]) => (
            <input
              key={key}
              aria-label={key}
              placeholder={input.description ?? key}
              value={inputs[key] ?? input.default ?? ""}
              onChange={(e) => setInputs({ ...inputs, [key]: e.target.value })}
            />
          ))}
        </div>
      )}
      {found?.errors.slice(0, 3).map((line) => (
        <span key={line} className="error">{line}</span>
      ))}
      <div className="actions" style={{ justifyContent: "flex-end" }}>
        <button type="submit" className="btn primary" disabled={!workflow || missing || busy}>
          {busy ? "Starting…" : "Start run"}
        </button>
      </div>
      {error && <span className="error">{error}</span>}
    </form>
  );
}

export function Runs({ state }: { state: AppState }) {
  const [open, setOpen] = useState(false);
  const runs = state.runs.slice(0, 5);
  return (
    <section className="runs" aria-label="Workflow runs">
      <div className="section-head">
        <h2>Workflows{runs.length ? ` · ${state.runs.length}` : ""}</h2>
        <button className="btn quiet" style={{ height: 24 }} onClick={() => setOpen(!open)}>
          {open ? "Close" : "Start…"}
        </button>
      </div>
      {open && <StartRun state={state} />}
      {runs.length > 0 && (
        <ul className="run-list">
          {runs.map((run) => <RunRow key={run.id} run={run} />)}
        </ul>
      )}
    </section>
  );
}

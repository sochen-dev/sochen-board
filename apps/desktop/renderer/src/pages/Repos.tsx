/** Repos: the folders tasks run in, with what is live in each, whether it is muted, its CI and the CI gate. */
import { useState } from "react";
import { api, type AppState } from "../api";
import { RepoRuns } from "../Ci";
import type { Navigate } from "../Shell";
import { GitMissing, useAction } from "../ui";

export function Repos({ state, go }: { state: AppState; go: Navigate }) {
  const { error, run, busy } = useAction();
  const [ciOpen, setCiOpen] = useState<Set<string>>(new Set());
  const muted = new Set(state.settings.mutedProjects ?? []);
  const gated = new Set(state.settings.ciGate ?? []);
  const toggleMute = (path: string) => {
    const next = muted.has(path) ? [...muted].filter((p) => p !== path) : [...muted, path];
    run(api().setSettings({ mutedProjects: next }));
  };
  const toggleCi = (path: string) => {
    const next = new Set(ciOpen);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setCiOpen(next);
  };
  return (
    <div className="page">
      <div className="page-head">
        <h1>Repos</h1>
        <span className="sub">Each task gets its own worktree and its own block of ten ports, from 4100 up.</span>
        <span className="grow" />
        {state.repos.length > 0 && <button className="btn" disabled={busy} onClick={() => run(api().pickRepo())}>Add a repo…</button>}
      </div>
      <GitMissing git={state.git} />
      {error && <p className="error" role="alert" style={{ marginTop: 0 }}>{error}</p>}
      {state.repos.length > 0 && <div className="card">
        {state.repos.map((r) => (
          <div key={r.path} className="run-row" style={{ gridTemplateColumns: "1fr auto auto auto auto auto" }}>
            <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
              <b>{r.name}</b>
              <span className="mono muted ellipsis">{r.path}</span>
            </span>
            <span className="muted">
              {r.tasks} live task{r.tasks === 1 ? "" : "s"} · {r.worktrees} worktree{r.worktrees === 1 ? "" : "s"}
              {r.needs ? <span className="signal-text"> · {r.needs} need you</span> : null}
            </span>
            <label className="check">
              <input type="checkbox" checked={muted.has(r.path)} onChange={() => toggleMute(r.path)} />
              Mute notifications
            </label>
            <label className="check" title="Merges of this repo's tasks and workflow runs wait for CI to be green on the pushed head. A passkey is still asked for.">
              <input type="checkbox" checked={gated.has(r.path)} disabled={busy} onChange={() => run(api().ciGate(r.path, !gated.has(r.path)))} />
              Wait for CI before merging
            </label>
            <button className="btn small quiet" aria-expanded={ciOpen.has(r.path)} aria-controls={`ci-${r.name}`} onClick={() => toggleCi(r.path)}>CI runs</button>
            <button className="btn small" onClick={() => go({ route: "new", prefill: r.path })}>New task here</button>
            {ciOpen.has(r.path) && (
              <div id={`ci-${r.name}`} className="repo-ci">
                <RepoRuns repo={r.path} />
              </div>
            )}
          </div>
        ))}
      </div>}
      {!state.repos.length && (
        <div className="empty">
          <span className="big">No repos yet</span>
          <span>Add a folder with a git repository in it. Tasks there each get their own worktree.</span>
          <button className="btn primary" style={{ marginTop: 8 }} disabled={busy} onClick={() => run(api().pickRepo())}>Add a repo…</button>
        </div>
      )}
      {state.repos.length > 0 && (
        <p className="hint" style={{ marginTop: 12 }}>
          A muted repo never interrupts; what happens there waits in the tray's digest. Waiting for CI is off until you turn it on: then a merge waits for every CI run on the task's pushed work to pass (see the guide's CI page).
        </p>
      )}
    </div>
  );
}

/** Repos: the folders tasks run in, with what is live in each and whether it is muted. */
import { api, type AppState } from "../api";
import type { Navigate } from "../Shell";
import { useAction } from "../ui";

export function Repos({ state, go }: { state: AppState; go: Navigate }) {
  const { error, run } = useAction();
  const muted = new Set(state.settings.mutedProjects ?? []);
  const toggleMute = (path: string) => {
    const next = muted.has(path) ? [...muted].filter((p) => p !== path) : [...muted, path];
    run(api().setSettings({ mutedProjects: next }));
  };
  return (
    <div className="page">
      <div className="page-head">
        <h1>Repos</h1>
        <span className="sub">Each task gets its own worktree and its own block of ten ports, from 4100 up.</span>
        <span className="grow" />
        <button className="btn" onClick={() => run(api().pickRepo())}>Add a folder…</button>
      </div>
      {error && <span className="error">{error}</span>}
      <div className="card">
        {state.repos.map((r) => (
          <div key={r.path} className="run-row" style={{ gridTemplateColumns: "1fr auto auto auto" }}>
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
            <button className="btn small" onClick={() => go({ route: "new", prefill: r.path })}>New task here</button>
          </div>
        ))}
        {!state.repos.length && (
          <div className="empty">
            <span className="big">No repos yet</span>
            <span>Add a folder, or start a task in one; it is remembered here.</span>
          </div>
        )}
      </div>
      <p className="hint" style={{ marginTop: 12 }}>A muted repo never interrupts; what happens there waits in the tray's digest.</p>
    </div>
  );
}

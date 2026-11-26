/** Threads: every live task, then the ones the store remembers. */
import { ago, folderName, type AppState } from "../api";
import type { Navigate } from "../Shell";
import { AgentChip, Chip, StateMark } from "../ui";

export function Threads({ state, go }: { state: AppState; go: Navigate }) {
  return (
    <div className="page">
      <div className="page-head">
        <h1>Threads</h1>
        <span className="sub">{state.sessions.length} running · {state.history.length} earlier</span>
        <span className="grow" />
        <button className="btn primary" onClick={() => go({ route: "new" })}>New task <kbd>Ctrl N</kbd></button>
      </div>
      <div className="card" role="list" aria-label="Running">
        {state.sessions.map((s) => (
          <button key={s.id} role="listitem" className="run-row" onClick={() => go({ route: "task", taskId: s.id })}>
            <StateMark s={s} />
            <span className="row" style={{ minWidth: 0 }}>
              <AgentChip label={s.agentLabel} />
              <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                <b className="ellipsis">{s.name}</b>
                <span className="muted ellipsis" style={{ fontSize: 12 }}>
                  {s.agentLabel} · {folderName(s.worktree?.repo ?? s.cwd)}{s.worktree ? ` · ${s.worktree.branch}` : ""}{s.external ? " · from your terminal" : ""}
                </span>
              </span>
            </span>
            <span className="muted">{s.attention.reason}</span>
            <span className="count mono">{ago(s.attention.since ?? s.startedAt)}</span>
          </button>
        ))}
        {!state.sessions.length && <div className="empty"><span>No task is running.</span></div>}
      </div>
      {state.history.length > 0 && (
        <>
          <h2 style={{ margin: "20px 0 8px" }}>Earlier</h2>
          <div className="card" role="list" aria-label="Earlier">
            {state.history.map((t) => (
              <button key={t.id} role="listitem" className="run-row" onClick={() => go({ route: "task", taskId: t.id })}>
                <span className="mark done" aria-hidden="true" />
                <span className="row" style={{ minWidth: 0 }}>
                  <AgentChip label={t.agent} />
                  <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                    <span className="ellipsis">{t.title}</span>
                    <span className="muted ellipsis" style={{ fontSize: 12 }}>{t.agent ?? "Agent"} · {folderName(t.project)}</span>
                  </span>
                </span>
                <span>
                  {t.verdict && <Chip tone={t.verdict === "green" ? "pass" : t.verdict === "red" ? "failed" : "plain"}>tests {t.verdict}</Chip>}{" "}
                  <Chip>{t.status}</Chip>
                </span>
                <span className="count mono">{ago(t.updatedAt)}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

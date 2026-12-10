/** Threads: every live task, then the ones the store remembers. */
import { ago, folderName, repoOf, stepLine, type AppState } from "../api";
import type { Navigate } from "../Shell";
import { AgentChip, Chip, StateMark } from "../ui";

export function Threads({ state, go }: { state: AppState; go: Navigate }) {
  return (
    <div className="page">
      <div className="page-head">
        <h1>Threads</h1>
        <span className="sub">{state.sessions.length} running · {state.history.length} earlier</span>
        <span className="grow" />
        {(state.sessions.length > 0 || state.history.length > 0) && <button className="btn primary" onClick={() => go({ route: "new" })}>New task <kbd>Ctrl N</kbd></button>}
      </div>
      {!state.sessions.length && !state.history.length && (
        <div className="empty">
          <span className="big">No threads yet</span>
          <span>Every task you start keeps its thread here: what you asked, what the agent said, and what it changed.</span>
          <button className="btn primary" style={{ marginTop: 8 }} onClick={() => go({ route: "new" })}>New task <kbd>Ctrl N</kbd></button>
        </div>
      )}
      {!state.sessions.length && state.history.length > 0 && <p className="muted" style={{ margin: "0 0 4px" }}>Nothing is running now.</p>}
      {state.sessions.length > 0 && <div className="card" role="list" aria-label="Running">
        {state.sessions.map((s) => (
          <button key={s.id} role="listitem" className="run-row" onClick={() => go({ route: "task", taskId: s.id })}>
            <StateMark s={s} />
            <span className="row" style={{ minWidth: 0 }}>
              <AgentChip label={s.agentLabel} />
              <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                <b className="ellipsis">{s.name}</b>
                <span className="muted ellipsis" style={{ fontSize: 12 }}>
                  {s.helperOf ? `Helper for ${s.helperOf.name}` : (stepLine(s.step) ?? s.agentLabel)} · {folderName(repoOf(s))}{s.worktree ? ` · ${s.worktree.branch}` : ""}{s.external ? " · from your terminal" : ""}
                </span>
              </span>
            </span>
            <span className="muted ellipsis reason" title={s.attention.reason}>{s.attention.reason}</span>
            <span className="count mono">{ago(s.attention.since ?? s.startedAt)}</span>
          </button>
        ))}
      </div>}
      {state.history.length > 0 && (
        <>
          <h2 style={{ margin: state.sessions.length ? "20px 0 8px" : "8px 0" }}>Earlier</h2>
          <div className="card" role="list" aria-label="Earlier">
            {state.history.map((t) => (
              <div key={t.id} role="listitem" className="row" style={{ gap: 0 }}>
              <button className="run-row grow" onClick={() => go({ route: "task", taskId: t.id })}>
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
              {/* An agent you drive is never resumed on its own: you carry on, by hand. */}
              {t.continueWith && (
                <button className="btn small" style={{ marginRight: 8 }} title={`${t.agent} runs only when you drive it, so it is not resumed on its own`} onClick={() => go({ route: "new", prefill: t.project ?? undefined, agent: t.continueWith ?? undefined })}>
                  Continue
                </button>
              )}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

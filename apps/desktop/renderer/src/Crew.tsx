/**
 * Helpers: the line in a helper's own view that says whose it is, and the
 * list in the task that started them. A helper is a task like any other
 * (its own thread, worktree and approvals, all answered by you); these only
 * say how they belong together.
 */
import type { AppState, Session } from "./api";
import type { Navigate } from "./Shell";
import { AgentChip, Chip } from "./ui";

/** Where a helper is, in the words its parent's tools use. */
export function helperPhase(s: Session): { text: string; tone: "pass" | "failed" | "plain" | "needs" } {
  if (s.status === "error") return { text: "failed", tone: "failed" };
  if (s.status === "exited" || s.stopReason === "cancelled") return { text: "stopped", tone: "plain" };
  if (s.pendingPermission || s.status === "blocked") return { text: "needs you", tone: "needs" };
  if (s.status === "done" || (s.status === "idle" && s.turns > 0)) return { text: "done", tone: "pass" };
  return { text: "working", tone: "plain" };
}

export function CrewLines({ s, state, go }: { s: Session; state: AppState; go: Navigate }) {
  const parent = s.helperOf ? state.sessions.find((x) => x.id === s.helperOf!.id) ?? null : null;
  const helpers = state.sessions.filter((x) => x.helperOf?.id === s.id);
  if (!s.helperOf && !helpers.length) return null;
  return (
    <>
      {s.helperOf && (
        <div className="ws-overlap" role="status" aria-label="Helper for another task">
          <span className="muted">Helper for</span>
          {parent ? <button className="link ellipsis" onClick={() => go({ route: "task", taskId: parent.id })}>{parent.name}</button> : <span className="ellipsis">{s.helperOf.name}</span>}
          <span className="muted">· started by {parent?.agentLabel ?? "its task's agent"}</span>
        </div>
      )}
      {helpers.length > 0 && (
        <div className="ws-overlap" role="group" aria-label="Helpers">
          <span className="muted">Helpers</span>
          {helpers.map((h) => {
            const p = helperPhase(h);
            return (
              <button key={h.id} className="btn small" title={`Open ${h.name}`} onClick={() => go({ route: "task", taskId: h.id })}>
                <AgentChip label={h.agentLabel} /> <span className="ellipsis">{h.name}</span> <Chip tone={p.tone}>{p.text}</Chip>
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}

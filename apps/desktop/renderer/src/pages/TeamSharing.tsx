/**
 * Team sharing in Settings: which repos teammates see, off until turned
 * on, and a preview built by the same code that builds what is sent.
 */
import { api, type AppState } from "../api";
import type { Navigate } from "../Shell";
import { Chip, useAction } from "../ui";

export function TeamSharing({ state, go }: { state: AppState; go: Navigate }) {
  const { run, error } = useAction();
  const { repos, preview } = state.teamShare;
  const inTeam = Boolean(state.team?.team);
  return (
    <div className="card card-pad" aria-label="Team sharing">
      <h2>What your team sees</h2>
      <p className="hint" style={{ margin: "4px 0 8px" }}>
        {inTeam ? `Shared with ${state.team!.team!.name}, encrypted on this computer.` : "You are not in a team, so nothing is sent. "}
        {!inTeam && <button className="link" onClick={() => go({ route: "team" })}>Team</button>}
      </p>
      {repos.map((r) => (
        <div key={r.path} className="setting-row">
          <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
            <span>{r.name}</span>
            <span className="mono muted ellipsis">{r.path}</span>
          </span>
          <label className="check">
            <input type="checkbox" checked={r.shared} onChange={(e) => run(api().teamShare(r.path, e.target.checked))} />
            Share its tasks
          </label>
        </div>
      ))}
      {!repos.length && <p className="hint">No repos yet.</p>}
      <div className="box" style={{ marginTop: 8 }}>
        <span className="head">Right now, teammates see {preview.length ? `${preview.length} task${preview.length === 1 ? "" : "s"}` : "nothing"}</span>
        {preview.map((t) => (
          <div key={t.id} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span className="row wrap" style={{ gap: 6 }}>
              <b>{t.title}</b>
              <Chip>{t.agent}</Chip>
              <Chip>{t.status}</Chip>
              {t.gate && <Chip tone={t.gate.verdict === "green" ? "pass" : t.gate.verdict === "red" ? "failed" : "plain"}>{t.gate.total !== null ? `${t.gate.passed}/${t.gate.total} tests` : `tests ${t.gate.verdict}`}</Chip>}
            </span>
            <span className="mono muted">{t.owner} · {t.repo}{t.branch ? ` · ${t.branch}` : ""}{t.paths.length ? ` · ${t.paths.join(", ")}` : ""}</span>
          </div>
        ))}
        {preview.length > 0 && (
          <details>
            <summary className="hint">Exactly what is sent</summary>
            <pre className="terminal" style={{ maxHeight: 220, overflow: "auto", minHeight: 0 }}>{JSON.stringify(preview, null, 2)}</pre>
          </details>
        )}
        <span className="hint">A task's title is shared only if you named it in New task; otherwise teammates see "Untitled task", since a name made from the prompt or an issue is the start of private text. Never shared: prompts, replies, transcripts, diffs, commands, test output or folder paths. A diff or a prompt goes to one teammate only when you send it for a review or a run, or tick it in a handoff; a message goes to the one teammate it is for, and one your agent wrote only after you choose Send.</span>
      </div>
      {error && <span className="error">{error}</span>}
    </div>
  );
}

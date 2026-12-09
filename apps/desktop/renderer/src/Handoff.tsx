/**
 * Handing a task off to a teammate, both ends.
 *
 * Sending: a preview of exactly what goes, each part ticked by the person
 * (the summary, which they can edit; the diff; the repo and base commit;
 * a note; the task's first prompt, off by default). Nothing else goes.
 *
 * Accepting (in Needs you): the person picks their copy of the repo (the
 * likely clone first) and their agent, reads the whole diff (the files
 * that steer agents or run code called out first), and sees, and may
 * edit, the first prompt before anything starts. The teammate's words in
 * it are fenced; their diff is their code, applied as it is.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, isError, type AppState, type HandoffDetails, type HandoffDiff, type HandoffDraft, type Permission, type Session } from "./api";
import { LINE, diffRows, rowAt, rowTops, widest } from "../../shared/diff-rows.mjs";
import type { Navigate } from "./Shell";
import { Chip, useAction } from "./ui";

type Parts = Record<"summary" | "diff" | "repo" | "note" | "prompt", boolean>;

export function HandOffDialog({ s, state, onClose }: { s: Session; state: AppState; onClose: (sentTo?: string) => void }) {
  const mates = state.team?.team?.members.filter((m) => !m.you && m.trusted) ?? [];
  const [to, setTo] = useState(mates[0]?.key ?? "");
  const [draft, setDraft] = useState<HandoffDraft | null>(null);
  const [title, setTitle] = useState(s.name);
  const [summary, setSummary] = useState("");
  const [note, setNote] = useState("");
  const [parts, setParts] = useState<Parts>({ summary: true, diff: true, repo: true, note: true, prompt: false });
  const { run, error, busy, setError } = useAction();
  useEffect(() => {
    api().handoffDraft(s.id).then((r) => {
      if (isError(r)) return setError(r.error);
      setDraft(r.draft);
      setSummary(r.draft.summary);
      setParts((p) => ({ ...p, diff: r.draft.diff.files > 0, repo: Boolean(r.draft.repo) }));
    });
  }, [s.id, setError]);
  const tick = (k: keyof Parts) => (e: React.ChangeEvent<HTMLInputElement>) => setParts({ ...parts, [k]: e.target.checked, ...(k === "repo" && !e.target.checked ? { diff: false } : {}) });
  const name = mates.find((m) => m.key === to)?.name ?? "them";
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()} onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <form
        className="dialog wide"
        role="dialog"
        aria-label="Hand off to a teammate"
        onSubmit={async (e) => {
          e.preventDefault();
          const r = await run(api().handoffSend(s.id, { to, title, summary, note, parts }));
          if (!isError(r)) onClose(name);
        }}
      >
        <h2>Hand off "{s.name}"</h2>
        {!mates.length ? (
          <span className="hint">{state.team?.team ? "No teammates yet." : "Join or make a team in Team first."}</span>
        ) : (
          <>
            <label className="label">
              <span className="hint">To</span>
              <select className="field" aria-label="Teammate" value={to} onChange={(e) => setTo(e.target.value)} autoFocus>
                {mates.map((m) => <option key={m.key} value={m.key}>{m.name}</option>)}
              </select>
            </label>
            <span className="hint">Exactly what is ticked below goes, sealed to {name} alone. No transcript, commands or folder paths. Nothing starts on their side until they accept.</span>
            <label className="label">
              <span className="hint">Title</span>
              <input className="field" aria-label="Title" value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <div className="part">
              <label className="check"><input type="checkbox" checked={parts.summary} onChange={tick("summary")} /> <b>Summary</b> <span className="hint">the plan and the agent's last reply; edit it as you like</span></label>
              {parts.summary && draft?.held && <span className="hint" role="note">{draft.held}</span>}
              {parts.summary && <textarea className="field" rows={8} aria-label="Summary" value={summary} onChange={(e) => setSummary(e.target.value)} />}
            </div>
            <div className="part">
              <label className="check"><input type="checkbox" checked={parts.repo} disabled={!draft?.repo} onChange={tick("repo")} /> <b>The repo and base commit</b></label>
              <span className="hint mono">{draft?.repo ? `${draft.repo.name} · ${draft.repo.base.slice(0, 12)}` : "this task has no worktree"}</span>
            </div>
            <div className="part">
              <label className="check"><input type="checkbox" checked={parts.diff} disabled={!draft?.diff.files || !parts.repo} onChange={tick("diff")} /> <b>The diff</b> <span className="hint">{draft ? (draft.diff.files ? `${draft.diff.files} file${draft.diff.files === 1 ? "" : "s"}, +${draft.diff.added} −${draft.diff.removed}` : "none: nothing changed yet") : "…"}</span></label>
              {parts.diff && draft && draft.diff.paths.length > 0 && <div className="files">{draft.diff.paths.map((p) => <div key={p}>{p}</div>)}</div>}
            </div>
            <div className="part">
              <label className="check"><input type="checkbox" checked={parts.note} onChange={tick("note")} /> <b>A note</b></label>
              {parts.note && <input className="field" aria-label="A note for them" placeholder="Anything they should know (optional)" value={note} onChange={(e) => setNote(e.target.value)} />}
            </div>
            <div className="part">
              <label className="check"><input type="checkbox" checked={parts.prompt} disabled={!draft?.prompt} onChange={tick("prompt")} /> <b>The task's first prompt</b> <span className="hint">off unless you tick it</span></label>
              {parts.prompt && draft?.prompt && <div className="files" style={{ whiteSpace: "pre-wrap" }}>{draft.prompt}</div>}
            </div>
            {draft && <span className="hint">At most {draft.limitKb} KB once sealed; this is about {draft.sizeKb} KB with everything.</span>}
          </>
        )}
        {error && <span className="error" role="alert">{error}</span>}
        <span className="row">
          <button className="btn primary" type="submit" disabled={busy || !to || !draft}>Hand off to {name}</button>
          <button type="button" className="btn quiet" onClick={() => onClose()}>Cancel</button>
        </span>
      </form>
    </div>
  );
}

/**
 * A received diff, all of it, before Accept: a warning line and the files
 * that steer agents or run code, every path, then every line in a
 * scrolling box that draws only the rows in view (as the task's Diff tab
 * does), so a big diff costs no more than a small one.
 */
function PatchReview({ diff, who }: { diff: HandoffDiff; who: string }) {
  const rows = useMemo(() => diffRows(diff.parsed, null), [diff.parsed]);
  const tops = useMemo(() => rowTops(rows, 0), [rows]);
  const width = useMemo(() => widest(diff.parsed), [diff.parsed]);
  const box = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 360 });
  const measure = useCallback(() => {
    const el = box.current;
    if (el) setView({ top: el.scrollTop, height: el.clientHeight });
  }, []);
  useEffect(measure, [measure, rows]);
  const flagged = new Map(diff.flags.map((f) => [f.path, f.why]));
  const margin = 400;
  const from = rowAt(tops, view.top - margin);
  const to = rowAt(tops, view.top + view.height + margin);
  const drawn: React.ReactNode[] = [];
  for (let i = from; i <= to && i < rows.length; i++) {
    const r = rows[i];
    const style = { top: tops[i], height: tops[i + 1] - tops[i] };
    if (r.kind === "head") {
      const f = r.file;
      drawn.push(
        <div key={i} className={`dr head ${r.first ? "first" : ""}`} style={style} role="row">
          <div className="diff-file-head" role="cell">
            <span className="ellipsis">{f.oldPath ? `${f.oldPath} → ` : ""}{f.path}</span>
            {f.status !== "modified" && <Chip>{f.status}</Chip>}
            {flagged.has(f.path) && <Chip tone="needs">read this</Chip>}
            <span className="stat">+{f.added} −{f.removed}</span>
          </div>
        </div>,
      );
    } else if (r.kind === "note") drawn.push(<div key={i} className="dr note" style={style} role="row"><span className="hint" role="cell">{r.text}</span></div>);
    else if (r.kind === "hunk") drawn.push(<div key={i} className="dr dl hunk" style={style} role="row"><span /><span /><span className="code" role="cell">{r.header}</span></div>);
    else if (r.kind === "end") drawn.push(<div key={i} className="dr end" style={style} />);
    else if (r.kind === "line") {
      drawn.push(
        <div key={i} className={`dr dl ${r.line.kind}`} style={{ ...style, height: LINE }} role="row">
          <span className="num">{r.at}</span>
          <span className="sign" aria-hidden="true">{r.line.kind === "add" ? "+" : r.line.kind === "del" ? "−" : " "}</span>
          <span className="code" role="cell">{r.line.text || " "}</span>
        </div>,
      );
    }
  }
  return (
    <div className="part">
      {diff.warning && <span className="error" role="alert">{diff.warning}</span>}
      {diff.flags.length > 0 && (
        <div className="files" aria-label="Files that steer agents or run code">
          {diff.flags.map((f) => <div key={f.path}>{f.path}: {f.why.join("; ")}</div>)}
        </div>
      )}
      <span className="head hint">{who}'s diff, all of it: {diff.files} file{diff.files === 1 ? "" : "s"}, +{diff.added} −{diff.removed}. Accepting applies it as it is: it is their code.</span>
      <div className="files" aria-label="Every file in their diff">{diff.paths.map((p) => <div key={p}>{p}</div>)}</div>
      <div ref={box} className="handoff-diff-scroll" onScroll={measure} tabIndex={0} aria-label="Their diff">
        <div className="diff-list" role="table" aria-label="Their changes" aria-rowcount={rows.length} style={{ height: tops[rows.length], minWidth: `calc(${width}ch + 90px)` }}>
          <div className="diff-rows" role="rowgroup">{drawn}</div>
        </div>
      </div>
    </div>
  );
}

/** Accept a teammate's handoff: pick the clone and the agent, read the diff and the first prompt, start. */
export function HandoffAccept({ id, go, acceptRef }: { id: string; go: Navigate; acceptRef?: React.RefObject<HTMLButtonElement | null> }) {
  const [details, setDetails] = useState<HandoffDetails | null>(null);
  const [repo, setRepo] = useState("");
  const [agent, setAgent] = useState("");
  const [permission, setPermission] = useState<Permission | "">("");
  const [prompt, setPrompt] = useState("");
  const [fetchAsk, setFetchAsk] = useState<string | null>(null);
  const { run, error, busy, setError } = useAction();
  const ownRef = useRef<HTMLButtonElement>(null);
  const ref = acceptRef ?? ownRef;
  useEffect(() => {
    setDetails(null);
    setFetchAsk(null);
    api().handoffGet(id).then((r) => {
      if (isError(r)) return setError(r.error);
      setDetails(r);
      setRepo(r.repos[0]?.path ?? "");
      setAgent(r.agents.find((a) => a.id === r.defaultAgent)?.id ?? r.agents[0]?.id ?? "");
      setPrompt(r.firstPrompt);
    });
  }, [id, setError]);
  if (!details) return error ? <span className="error">{error}</span> : <span className="muted">Reading the handoff…</span>;
  const h = details.handoff;
  const picked = details.agents.find((a) => a.id === agent);
  const accept = async (fetch = false) => {
    const r = await run(api().handoffAccept(id, { repo, agent, prompt, permission: permission || null, fetch }));
    if (isError(r)) return;
    if (r.needsFetch) return setFetchAsk(r.reason ?? "The base commit is not in your copy.");
    if (r.taskId) go({ route: "task", taskId: r.taskId });
  };
  return (
    <form className="label" style={{ gap: 10 }} onSubmit={(e) => { e.preventDefault(); accept(false); }} aria-label="Accept the handoff">
      <div className="chips">
        <Chip>{h.diff.files ? `diff: ${h.diff.files} file${h.diff.files === 1 ? "" : "s"}, +${h.diff.added} −${h.diff.removed}` : "no diff"}</Chip>
        {h.base && <Chip>base {h.base.slice(0, 12)}</Chip>}
        {h.repo && <Chip>{h.repo}</Chip>}
      </div>
      {h.summary && <div className="box"><span className="head">{h.peerName}'s summary</span><span style={{ whiteSpace: "pre-wrap" }}>{h.summary}</span></div>}
      {h.note && <div className="box"><span className="head">Their note</span><span style={{ whiteSpace: "pre-wrap" }}>{h.note}</span></div>}
      {h.diff.files > 0 && <PatchReview diff={h.diff} who={h.peerName} />}
      <div className="row">
        <label className="label grow">
          <span className="hint">Your copy of the repo</span>
          <select className="field" aria-label="Your copy of the repo" value={repo} onChange={(e) => { setRepo(e.target.value); setFetchAsk(null); }}>
            {details.repos.map((r) => <option key={r.path} value={r.path}>{r.name}{r.match === "remote" ? " · same remote" : r.match === "name" ? " · same name" : ""}</option>)}
          </select>
        </label>
        <label className="label grow">
          <span className="hint">Your agent</span>
          <select className="field" aria-label="Your agent" value={agent} onChange={(e) => { setAgent(e.target.value); setPermission(""); }}>
            {details.agents.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
          </select>
        </label>
        {picked && picked.permissions.length > 1 && (
          <label className="label">
            <span className="hint">Permissions</span>
            <select className="field" aria-label="Permissions" value={permission} onChange={(e) => setPermission(e.target.value as Permission)}>
              <option value="">Your default</option>
              {picked.permissions.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </label>
        )}
      </div>
      {!details.repos.length && <span className="hint">Add your copy of {h.repo || "the repo"} in Repos first.</span>}
      <label className="label">
        <span className="hint">The first prompt, sent as yours when you accept. {h.peerName}'s words are fenced as theirs.</span>
        <textarea className="field prompt-edit" rows={10} aria-label="First prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      </label>
      {fetchAsk && (
        <div className="box" role="alert">
          <span>{fetchAsk}</span>
          <span className="row">
            <button type="button" className="btn small primary" disabled={busy} onClick={() => accept(true)}>Fetch origin and accept</button>
            <span className="hint">Runs git fetch origin in your copy, then looks again.</span>
          </span>
        </div>
      )}
      <div className="decide-row">
        <button ref={ref} type="submit" className="btn primary" style={{ height: 34 }} disabled={busy || !repo || !agent || !prompt.trim()}>Accept and start{picked ? ` · ${picked.label}` : ""}<kbd>A</kbd></button>
        <button type="button" className="btn" style={{ height: 34 }} disabled={busy} onClick={() => run(api().act(`team:${id}`, "teamDecline"))}>Decline<kbd>D</kbd></button>
        <span className="acting">A new task in its own worktree at their base commit, with their diff applied. You start it.</span>
      </div>
      {error && <span className="error" role="alert">{error}</span>}
    </form>
  );
}

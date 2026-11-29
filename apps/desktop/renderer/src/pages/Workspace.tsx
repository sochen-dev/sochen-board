/**
 * One task: the thread with its agent on the left, its worktree's diff,
 * its dev server's output and its preview on the right. Comments on a
 * diff line go to the agent. Where you were (tab, scroll, diff position,
 * unsent comments) is kept in the store and put back when you return.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { applyThread } from "../../../shared/thread-ops.mjs";
import { api, clock, folderName, isError, stepLine, type AppState, type CellView, type DiffFile, type PartView, type Session, type TaskUi, type ThreadLog, type ThreadMessage } from "../api";
import { useConfirm } from "../Confirm";
import { Caret, Code, External, Merge, Play, Stop } from "../icons";
import { QueueEditor } from "../Queue";
import type { Navigate } from "../Shell";
import { AgentChip, Chip, Evidence, ONLY_YOU, OverlapNote, forAutomation, useAction } from "../ui";

type Tab = "diff" | "terminal" | "preview";

/** Save a patch of this task's UI state (the main process coalesces writes). */
const save = (id: string, patch: Partial<Record<keyof TaskUi, unknown>>) => api().uiSet(id, patch);

/** One line for a run of tool calls: "Read 2 files, edited 1 file, ran 1 command". */
function toolsSummary(tools: NonNullable<PartView["tool"]>[]) {
  const n = (group: string) => tools.filter((t) => (t.group ?? "other") === group).length;
  const count = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  const parts: string[] = [];
  if (n("read")) parts.push(`read ${count(n("read"), "file")}`);
  if (n("edit")) parts.push(`edited ${count(n("edit"), "file")}`);
  if (n("run")) parts.push(`ran ${count(n("run"), "command")}`);
  if (n("search")) parts.push(n("search") === 1 ? "searched once" : `searched ${n("search")} times`);
  if (n("web")) parts.push(`looked up ${count(n("web"), "page")}`);
  if (n("helper")) parts.push(`asked ${count(n("helper"), "helper agent")}`);
  const other = n("other") + n("plan");
  if (other) parts.push(`${count(other, "other step")}`);
  const text = parts.join(", ");
  return text ? text[0].toUpperCase() + text.slice(1) : "Worked";
}

/**
 * One turn. Memoised: a cell is drawn again only when its own parts change
 * (the thread log keeps every other cell's identity), and only the last
 * cell is given the session.
 */
const Cell = memo(function Cell({ cell, agent, model, last, s }: { cell: CellView; agent: string; model: string | null; last: boolean; s: Session | null }) {
  // Consecutive tool calls fold into one line; text is the reply.
  const blocks: ({ kind: "text"; text: string } | { kind: "tools"; tools: NonNullable<PartView["tool"]>[] })[] = [];
  for (const part of cell.parts) {
    // The to-do list is shown as the plan, not as a tool call.
    if (part.kind === "tool" && part.tool?.name === "TodoWrite") continue;
    if (part.kind === "tool" && part.tool) {
      const prev = blocks.at(-1);
      if (prev?.kind === "tools") prev.tools.push(part.tool);
      else blocks.push({ kind: "tools", tools: [part.tool] });
    } else if (part.kind === "text" && part.text?.trim()) {
      const prev = blocks.at(-1);
      if (prev?.kind === "text") prev.text += part.text;
      else blocks.push({ kind: "text", text: part.text });
    }
  }
  const v = last ? s?.verified : null;
  return (
    <div className="cell">
      <div className="bubble">{cell.prompt}</div>
      <div className="agent-line">
        <AgentChip label={agent} />
        <span className="who">{agent}</span>
        <span className="muted">{model ?? ""}{cell.promptAt ? ` · ${clock(cell.promptAt)}` : ""}</span>
      </div>
      {blocks.map((b, i) =>
        b.kind === "text" ? (
          <div key={i} className="reply">{b.text.trim()}</div>
        ) : (
          <details key={i} className="tools">
            <summary><Caret />{toolsSummary(b.tools)}</summary>
            <ul className="tool-list">
              {b.tools.map((t) => (
                <li key={t.id} className={t.isError ? "err" : undefined}>
                  <span>{t.isError ? "✗" : t.status === "in_progress" ? "…" : "✓"}</span>
                  <span className="t" title={t.label ?? "Used a tool"}>{t.label ?? "Used a tool"}</span>
                </li>
              ))}
            </ul>
          </details>
        ),
      )}
      {v && s && ["done", "idle"].includes(s.status) && (
        <div className="box">
          <span className="head">Turn {s.turns} finished{s.doneAt ? ` · ${clock(s.doneAt)}` : ""}</span>
          <div className="chips">
            <Chip tone={v.verdict === "green" ? "pass" : v.verdict === "red" ? "failed" : "plain"}>
              {v.verdict === "green" ? "✓ " : ""}
              {v.counts ? `${v.counts.passed}/${v.counts.total} tests` : `tests ${v.verdict}`} · {v.verdict === "unknown" ? "unclear" : `exit ${v.verdict === "green" ? 0 : "non-zero"}`}
            </Chip>
          </div>
          <span>
            Sochen Board ran <code className="mono">{v.line ?? "the tests"}</code> itself, outside the agent.
          </span>
          {s.held ? (
            <span className="error">Next step held: {s.held.reason}.</span>
          ) : v.verdict === "green" && s.queue.length === 0 ? (
            <span className="muted">Green. Nothing queued after it.</span>
          ) : null}
        </div>
      )}
    </div>
  );
});

/**
 * Follow a task's thread: read it whole once, then fold in each change the
 * main process sends. A message that does not follow what is held (a gap)
 * reads it whole again rather than draw a wrong thread.
 */
function useThread(id: string) {
  const [thread, setThread] = useState<ThreadLog | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let current: ThreadLog | null = null;
    let opening = false;
    const waiting: ThreadMessage[] = [];
    const open = () => {
      if (opening) return;
      opening = true;
      current = null;
      api().threadOpen(id).then((r) => {
        opening = false;
        if (!live) return;
        if (isError(r)) return setError(r.error);
        setError(null);
        let t: ThreadLog | null = r.thread;
        for (const m of waiting.splice(0)) {
          if (m.seq <= t.seq) continue;
          t = applyThread(t, m);
          if (!t) return open();
        }
        current = t;
        setThread(t);
      });
    };
    const off = api().onThread((msg) => {
      if (!live || msg.id !== id) return;
      if (!current) {
        waiting.push(msg);
        return;
      }
      const next = applyThread(current, msg);
      if (!next) return open();
      current = next;
      setThread(next);
    });
    open();
    return () => {
      live = false;
      off();
      api().threadClose(id);
    };
  }, [id]);
  return { thread, error };
}

function ThreadPane({ id, s, ui, live }: { id: string; s: Session | null; ui: TaskUi | null; live: boolean }) {
  const { thread, error: threadError } = useThread(id);
  const [text, setText] = useState("");
  const { error, run, busy } = useAction();
  const scroller = useRef<HTMLDivElement>(null);
  const restored = useRef(false);

  useEffect(() => {
    if (ui && !restored.current) setText(ui.composer ?? "");
  }, [ui]);

  // Put the scroll back once, then follow the newest message while at the bottom.
  useEffect(() => {
    const el = scroller.current;
    if (!el || !thread || !ui) return;
    if (!restored.current) {
      restored.current = true;
      el.scrollTop = ui.scroll ?? el.scrollHeight;
      return;
    }
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) el.scrollTop = el.scrollHeight;
  }, [thread, ui]);

  const onScroll = useMemo(() => {
    let t: number | null = null;
    return () => {
      if (t) window.clearTimeout(t);
      t = window.setTimeout(() => save(id, { scroll: scroller.current?.scrollTop ?? 0 }), 400);
    };
  }, [id]);

  const plan = thread?.plan ?? s?.plan ?? null;
  const done = plan?.filter((p) => p.status === "completed").length ?? 0;
  const agent = s?.agentLabel ?? "Agent";
  const working = s && ["working", "checking", "blocked", "starting"].includes(s.status);
  const send = async () => {
    if (!text.trim()) return;
    const r = await run(api().prompt(id, text));
    if (!isError(r)) {
      setText("");
      save(id, { composer: null });
    }
  };

  return (
    <section className="thread-col" aria-label="Thread">
      <div className="thread" ref={scroller} onScroll={onScroll} tabIndex={0} aria-label="Messages">
        {!thread && !threadError && <p className="muted" role="status">Reading the thread…</p>}
        {threadError && <p className="error" role="alert">Could not read the thread: {threadError}</p>}
        {thread?.stored && <p className="hint">This task is not running now. Its prompts and the agent's replies are kept in the local store.</p>}
        {thread && thread.total > thread.cells.length && <p className="hint">{thread.total - thread.cells.length} earlier turns are not shown.</p>}
        {thread?.cells.map((c, i) => {
          const last = i === thread.cells.length - 1;
          // Keyed by the cell's place in the whole task, so a cell keeps its element as the window moves.
          return <Cell key={thread.offset + i} cell={c} agent={agent} model={thread.model} last={last} s={last ? s : null} />;
        })}
        {plan && plan.length > 0 && (
          <div className="box">
            <span className="head">Its plan · step {Math.min(done + 1, plan.length)} of {plan.length}</span>
            <ul className="plan">
              {plan.map((p, i) => (
                <li key={i}>
                  {p.status === "completed" ? <span className="tick-ok">✓</span> : <span className={`mark ${p.status === "in_progress" ? "working" : "idle"} tick-now`} />}
                  <span>{p.content}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {s?.status === "blocked" && s.pendingPermission && (
          <div className="box" style={{ borderColor: "var(--signal)" }}>
            <span className="head signal-text">Waiting for you</span>
            <span>{agent} wants to: <code className="mono">{s.pendingPermission.toolCall?.title ?? "continue"}</code></span>
            <div className="row">
              {s.pendingPermission.answer !== "text" &&
                s.pendingPermission.options.map((o) => (
                  <button key={o.optionId} className={`btn small ${/allow/i.test(o.kind ?? o.optionId) ? "primary" : ""}`} onClick={() => run(api().answer(id, o.optionId))}>
                    {/allow/i.test(o.kind ?? o.optionId) ? "Allow once" : "Deny"}
                  </button>
                ))}
            </div>
          </div>
        )}
        {working && s?.activity && <p className="muted" role="status">{agent} is {s.activity.text}…</p>}
      </div>
      {s && (
        <div className="composer">
          <QueueEditor s={s} />
          <form
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
            className="label"
          >
            <textarea
              className="field"
              aria-label={`Reply to ${agent}`}
              placeholder={working ? `Line up a reply for ${agent}; it goes after this turn…` : `Reply to ${agent}…`}
              value={text}
              rows={2}
              onChange={(e) => {
                setText(e.target.value);
                save(id, { composer: e.target.value || null });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  send();
                }
              }}
            />
            <div className="row">
              <Chip>{agent}{s.model ? ` · ${s.model}` : ""}</Chip>
              <Chip>{s.agent === "codex" ? "edits in its sandbox" : s.permission === "edits" ? "edits in worktree" : s.permission === "read-only" ? "read-only" : "asks before edits"}</Chip>
              <span className="grow" />
              {working && <button type="button" className="btn" onClick={() => run(api().cancel(id))}><Stop /> Stop</button>}
              <button type="submit" className="btn primary" disabled={!text.trim() || busy || !live} title="Ctrl Enter">Send</button>
            </div>
            {s.agent === "codex" && <span className="hint">Codex runs in its sandbox and can't ask mid-run; Sochen Board checks the tests after each turn.</span>}
            {error && <span className="error">{error}</span>}
          </form>
        </div>
      )}
    </section>
  );
}

function DiffPane({ id, s, ui }: { id: string; s: Session; ui: TaskUi | null }) {
  const [files, setFiles] = useState<DiffFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null); // "path:line" with its comment box open
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const { run, error: sendError, busy } = useAction();
  const scroller = useRef<HTMLDivElement>(null);
  const restored = useRef(false);
  const stamp = `${s.turns}:${s.status === "done" || s.status === "idle"}`;

  const load = useCallback(async () => {
    const r = await api().diff(id);
    if (isError(r)) {
      setError(r.error);
      setFiles([]);
    } else {
      setError(null);
      setFiles(r.files);
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load, stamp]);

  useEffect(() => {
    if (!ui || restored.current || !files) return;
    restored.current = true;
    setDrafts(ui.drafts ?? {});
    const first = Object.keys(ui.drafts ?? {})[0];
    if (first) setOpen(first);
    else if (ui.diffFile && ui.diffLine) setOpen(`${ui.diffFile}:${ui.diffLine}`);
    requestAnimationFrame(() => {
      if (scroller.current && ui.diffScroll) scroller.current.scrollTop = ui.diffScroll;
    });
  }, [ui, files]);

  const setDraft = (key: string, value: string) => {
    const next = { ...drafts };
    if (value) next[key] = value;
    else delete next[key];
    setDrafts(next);
    save(id, { drafts: Object.keys(next).length ? next : null });
  };

  const onScroll = useMemo(() => {
    let t: number | null = null;
    return () => {
      if (t) window.clearTimeout(t);
      t = window.setTimeout(() => save(id, { diffScroll: scroller.current?.scrollTop ?? 0 }), 400);
    };
  }, [id]);

  if (!files) return <div className="tab-body"><span className="muted">Reading the diff…</span></div>;
  return (
    <div className="tab-body" ref={scroller} onScroll={onScroll}>
      <div className="row">
        <span className="muted">{s.worktree ? "Against the commit it started from, in its own worktree." : s.step ? "Against the commit the run started from, in its own worktree." : "Against HEAD, in your checkout."}</span>
        <span className="grow" />
        <button className="btn small" onClick={load}>Refresh</button>
      </div>
      {error && <span className="error">{error}</span>}
      {!error && !files.length && <div className="empty"><span>No changes yet.</span></div>}
      {files.map((f) => (
        <section key={f.path} className="diff-file" aria-label={f.path}>
          <div className="diff-file-head">
            <span>{f.oldPath ? `${f.oldPath} → ` : ""}{f.path}</span>
            {f.status !== "modified" && <Chip>{f.status}</Chip>}
            <span className="stat">+{f.added} −{f.removed}</span>
          </div>
          {f.binary ? (
            <div className="hint" style={{ padding: "8px 12px" }}>A binary file; not shown.</div>
          ) : (
            <div className="diff-lines">
              {f.hunks.map((h, hi) => (
                <div key={hi}>
                  <div className="dl hunk"><span /><span /><span className="code">{h.header}</span></div>
                  {h.lines.map((l, li) => {
                    const line = l.new ?? l.old;
                    const key = `${f.path}:${line}`;
                    const isOpen = open === key;
                    return (
                      <div key={li}>
                        <div className={`dl ${l.kind} ${isOpen ? "focus" : ""}`}>
                          <button
                            className="num"
                            aria-label={`Comment on ${f.path} line ${line}`}
                            onClick={() => {
                              setOpen(isOpen ? null : key);
                              save(id, { diffFile: f.path, diffLine: line });
                            }}
                          >
                            {line}
                          </button>
                          <span className="sign" aria-hidden="true">{l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}</span>
                          <span className="code">{l.text || " "}</span>
                        </div>
                        {isOpen && (
                          <div className="comment-box">
                            <span className="hint">Your comment on {f.path}:{line}{drafts[key] ? " · kept until you send it" : ""}</span>
                            <textarea
                              className="field"
                              autoFocus
                              rows={2}
                              aria-label={`Comment on ${f.path} line ${line}`}
                              value={drafts[key] ?? ""}
                              onChange={(e) => setDraft(key, e.target.value)}
                              onKeyDown={(e) => e.key === "Escape" && setOpen(null)}
                            />
                            <div className="row">
                              <button
                                className="btn"
                                disabled={!drafts[key]?.trim() || busy}
                                onClick={async () => {
                                  const r = await run(api().comment(id, { path: f.path, line, text: drafts[key], code: l.text }));
                                  if (!isError(r)) {
                                    setDraft(key, "");
                                    setOpen(null);
                                  }
                                }}
                              >
                                Send to {s.agentLabel}
                              </button>
                              <button className="btn quiet" onClick={() => setOpen(null)}>Close</button>
                              {sendError && <span className="error">{sendError}</span>}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </section>
      ))}
      {files.length > 0 && <Evidence s={s} extra={false} />}
    </div>
  );
}

function TerminalPane({ s }: { s: Session }) {
  const r = s.run;
  return (
    <div className="tab-body">
      <span className="hint">
        {r?.line ? <>Run: <code className="mono">{r.line}</code> · {r.status}{r.port ? ` · port ${r.port}` : ""}</> : s.ports ? `Run starts this task's dev server on port ${s.ports.base} (its own block, ${s.ports.base}–${s.ports.last}); its output shows here.` : "This task has no dev server."}
      </span>
      <pre className="terminal" tabIndex={0} aria-label="Dev server output">{r?.tail?.trim() || (r ? "No output yet." : "Not running.")}</pre>
      {r?.error && <span className="error">{r.error}</span>}
      {s.verified?.outputTail && (
        <>
          <span className="hint">The last test run, by Sochen Board: <code className="mono">{s.verified.line ?? ""}</code></span>
          <pre className="terminal" tabIndex={0} aria-label="Test output">{s.verified.outputTail.trim()}</pre>
        </>
      )}
    </div>
  );
}

function PreviewPane({ s, onRun }: { s: Session; onRun: () => void }) {
  const url = s.run?.status === "running" ? s.run.url : null;
  if (!url) {
    return (
      <div className="tab-body">
        <div className="empty">
          <span className="big">Nothing to preview yet</span>
          <span>Run starts this task's dev server on its own port, and its page shows here.</span>
          {s.ports && <button className="btn" onClick={onRun}><Play /> Run</button>}
        </div>
      </div>
    );
  }
  return (
    <div className="tab-body">
      <div className="row">
        <code className="mono">{url}</code>
        <span className="grow" />
        <button className="btn small" onClick={() => api().openPreview(s.id)}><External /> Open in your browser</button>
      </div>
      <iframe className="preview-frame" title={`Preview of ${s.name}`} src={url} sandbox="allow-scripts allow-forms allow-same-origin" />
    </div>
  );
}

/**
 * Ask for a review: another kind of agent on this computer (read-only, in
 * this task's worktree), or a teammate, who gets this task's diff and
 * nothing else, and runs it with their own agent only if they accept.
 */
function ReviewMenu({ s, state, go, finished }: { s: Session; state: AppState; go: Navigate; finished: boolean }) {
  const [open, setOpen] = useState(false);
  const [mate, setMate] = useState<{ key: string; name: string } | null>(null);
  const [note, setNote] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const { error, run, busy } = useAction();
  // A second agent of another kind: not the same CLI through another transport.
  const family = (id: string) => id.replace(/-acp$/, "");
  // Reviewing another agent's work is being handed work: only agents that may run on their own.
  const { allowed, refused } = forAutomation(state.agents.filter((a) => !a.assistant && family(a.id) !== family(s.agent)));
  const agents = allowed;
  const mates = state.team?.team?.members.filter((m) => !m.you && m.trusted) ?? [];
  const close = () => {
    setOpen(false);
    setMate(null);
    setNote("");
  };
  return (
    <div style={{ position: "relative" }}>
      <button className="btn" aria-haspopup="menu" aria-expanded={open} disabled={!finished} title={finished ? "Have another agent, or a teammate, look at this task's changes" : "Wait for the agent to finish first"} onClick={() => (open ? close() : setOpen(true))}>
        {sent ?? "Ask for a review"}
      </button>
      {open && (
        <div role="menu" className="card review-menu" onKeyDown={(e) => e.key === "Escape" && close()}>
          {mate ? (
            <form
              style={{ display: "flex", flexDirection: "column", gap: 8, padding: 6, maxWidth: 320 }}
              onSubmit={async (e) => {
                e.preventDefault();
                const r = await run(api().teamRequestReview(s.id, { to: mate.key, note }));
                if (!isError(r)) {
                  setSent(`Review asked of ${mate.name}`);
                  close();
                }
              }}
            >
              <span>This sends {s.name}'s diff{s.changes ? ` (${s.changes.files} file${s.changes.files === 1 ? "" : "s"})` : ""} to {mate.name}, encrypted, and nothing else. Their agent runs only if they accept.</span>
              <input className="field" autoFocus placeholder="A note for them (optional)" aria-label="A note for them" value={note} onChange={(e) => setNote(e.target.value)} />
              <span className="row">
                <button className="btn primary" type="submit" disabled={busy}>Send to {mate.name}</button>
                <button type="button" className="btn quiet" onClick={() => setMate(null)}>Back</button>
              </span>
            </form>
          ) : (
            <>
              <span className="menu-head">Here, read-only, on your plan</span>
              {agents.map((a) => (
                <button
                  key={a.id}
                  role="menuitem"
                  className="btn quiet"
                  style={{ justifyContent: "flex-start" }}
                  disabled={busy}
                  onClick={async () => {
                    const r = await run(api().reviewLocal(s.id, a.id));
                    if (!isError(r)) {
                      close();
                      go({ route: "task", taskId: r.taskId });
                    }
                  }}
                >
                  {a.label} reviews it
                </button>
              ))}
              {refused.map((a) => (
                <button key={a.id} role="menuitem" className="btn quiet" style={{ justifyContent: "flex-start" }} disabled title={a.why}>
                  {a.label} · {ONLY_YOU.toLowerCase()}
                </button>
              ))}
              {!agents.length && <span className="hint" style={{ padding: "4px 8px" }}>No other agent that may review is set up here.</span>}
              <span className="menu-head">A teammate, on their computer</span>
              {mates.map((m) => (
                <button key={m.key} role="menuitem" className="btn quiet" style={{ justifyContent: "flex-start" }} onClick={() => setMate({ key: m.key, name: m.name })}>
                  Ask {m.name}…
                </button>
              ))}
              {!mates.length && <span className="hint" style={{ padding: "4px 8px" }}>{state.team?.team ? "No teammates yet." : "Join or make a team in Team."}</span>}
            </>
          )}
          {error && <span className="error" style={{ padding: "4px 8px" }}>{error}</span>}
        </div>
      )}
    </div>
  );
}

function Header({ s, state, go }: { s: Session; state: AppState; go: Navigate }) {
  const { error, run, busy } = useAction();
  const confirm = useConfirm();
  const [editorsOpen, setEditorsOpen] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const r = s.run;
  const running = r?.status === "starting" || r?.status === "running";
  const finished = !["working", "checking", "blocked", "starting"].includes(s.status);
  const merge = async () => {
    try {
      const proof = await confirm({ action: "merge", id: s.id });
      if (!proof) return;
      const result = await run(api().merge(s.id, proof));
      if (!isError(result)) go({ route: "timeline" });
    } catch (err) {
      run(Promise.resolve({ error: (err as Error).message }));
    }
  };
  return (
    <header className="ws-head">
      <div className="ws-title">
        <AgentChip label={s.agentLabel} />
        <h1 className="ellipsis" title={s.name}>{s.name}</h1>
        {s.worktree && <span className="mono muted ellipsis" style={{ flex: "0 1 auto" }}>{s.worktree.branch}</span>}
        {s.step && (
          <button className="link step-link ellipsis" onClick={() => go({ route: "workflows", runId: s.step!.runId })} title="Open the run">{stepLine(s.step)}</button>
        )}
        {s.external && <Chip>from your terminal</Chip>}
        <div className="ws-actions">
          <div style={{ position: "relative" }}>
            <button className="btn" aria-haspopup="menu" aria-expanded={editorsOpen} onClick={() => setEditorsOpen(!editorsOpen)}><Code /> Open in editor</button>
            {editorsOpen && (
              <div role="menu" className="card" style={{ position: "absolute", right: 0, top: 34, zIndex: 5, padding: 4, minWidth: 190, display: "flex", flexDirection: "column" }} onKeyDown={(e) => e.key === "Escape" && setEditorsOpen(false)}>
                {[...state.editors, { id: "folder", label: "The folder" }].map((ed) => (
                  <button key={ed.id} role="menuitem" className="btn quiet" style={{ justifyContent: "flex-start" }} autoFocus={ed === state.editors[0]} onClick={() => { setEditorsOpen(false); run(api().openIn(s.id, ed.id)); }}>
                    {ed.label}
                  </button>
                ))}
              </div>
            )}
          </div>
          {s.ports && !s.external && (
            running ? (
              <button className="btn" onClick={() => run(api().stopRun(s.id))}><Stop /> Stop run</button>
            ) : (
              <button className="btn" onClick={() => run(api().run(s.id))}><Play /> Run</button>
            )
          )}
          {r?.url && r.status === "running" && <button className="link mono" onClick={() => api().openPreview(s.id)}>{r.url.replace(/^https?:\/\//, "")}</button>}
          {s.worktree && !s.external && <ReviewMenu s={s} state={state} go={go} finished={finished} />}
          {s.worktree && (
            discarding ? (
              <>
                <button className="btn danger" disabled={busy} onClick={async () => { const x = await run(api().discard(s.id)); if (!isError(x)) go({ route: "timeline" }); }}>Yes, discard the worktree</button>
                <button className="btn quiet" onClick={() => setDiscarding(false)}>Keep it</button>
              </>
            ) : (
              <button className="btn" onClick={() => setDiscarding(true)}>Discard</button>
            )
          )}
          {s.worktree && (
            <button className="btn primary" disabled={!finished || busy} title={finished ? "Squash this task's work onto your branch as one commit" : "Wait for the agent to finish first"} onClick={merge}>
              <Merge /> Merge as one commit
            </button>
          )}
        </div>
      </div>
      <Evidence s={s} />
      {state.conflicts[s.id]?.length ? <div className="ws-overlap"><OverlapNote overlaps={state.conflicts[s.id]} long /></div> : null}
      {error && <span className="error" role="alert">{error}</span>}
    </header>
  );
}

export function Workspace({ state, taskId, go }: { state: AppState; taskId: string; go: Navigate }) {
  const s = state.sessions.find((x) => x.id === taskId) ?? null;
  const stored = state.history.find((h) => h.id === taskId) ?? null;
  const [ui, setUi] = useState<TaskUi | null>(null);
  const [tab, setTab] = useState<Tab>("diff");

  useEffect(() => {
    api().uiEnter(taskId).then((r) => {
      const st = isError(r) ? {} : r.state;
      setUi(st);
      if (st.tab) setTab(st.tab);
    });
    if (s?.attention.tier === 1) api().seen(taskId, s.turns);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId]);

  const pick = (t: Tab) => {
    setTab(t);
    save(taskId, { tab: t });
  };

  if (!s) {
    return (
      <div style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: "1 1 auto" }}>
        <header className="ws-head">
          <div className="ws-title">
            <AgentChip label={stored?.agent ?? "Agent"} />
            <h1>{stored?.title ?? "This task has ended"}</h1>
            <Chip>{stored?.status ?? "gone"}</Chip>
            {stored?.verdict && <Chip tone={stored.verdict === "green" ? "pass" : stored.verdict === "red" ? "failed" : "plain"}>tests {stored.verdict} · checked by Sochen Board</Chip>}
          </div>
          <span className="muted">{folderName(stored?.project)} · last active {stored ? clock(stored.updatedAt) : ""}</span>
        </header>
        <div className="ws-body" style={{ gridTemplateColumns: "1fr" }}>
          <ThreadPane id={taskId} s={null} ui={ui} live={false} />
        </div>
      </div>
    );
  }

  const diffCount = s.changes ? `+${s.changes.added} −${s.changes.removed}` : null;
  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: "1 1 auto" }}>
      <Header s={s} state={state} go={go} />
      <div className="ws-body">
        <ThreadPane id={taskId} s={s} ui={ui} live />
        <section style={{ display: "flex", flexDirection: "column", minHeight: 0 }} aria-label="Changes, output and preview">
          <div className="tabs" role="tablist" aria-label="Task views">
            {([
              ["diff", "Diff", diffCount],
              ["terminal", "Terminal", s.run?.status === "running" ? "running" : null],
              ["preview", "Preview", s.run?.port ? `:${s.run.port}` : null],
            ] as const).map(([id, label, count]) => (
              <button key={id} role="tab" aria-selected={tab === id} aria-controls={`panel-${id}`} id={`tab-${id}`} onClick={() => pick(id)}>
                {label}
                {count && <span className="count">{count}</span>}
              </button>
            ))}
          </div>
          <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: "1 1 auto" }}>
            {tab === "diff" && (s.external ? <div className="tab-body"><span className="muted">A session from your terminal works in your own checkout; its diff is in your editor.</span></div> : <DiffPane id={taskId} s={s} ui={ui} />)}
            {tab === "terminal" && <TerminalPane s={s} />}
            {tab === "preview" && <PreviewPane s={s} onRun={() => api().run(s.id)} />}
          </div>
        </section>
      </div>
    </div>
  );
}

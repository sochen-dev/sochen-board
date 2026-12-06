/**
 * New task: what to do, where (repo, own worktree, branch name), which
 * agent with which model and permission, attachments, and the "Then…"
 * steps; or a workflow from the repo's .sochen/workflows instead. "From…"
 * starts either from an issue, error or ticket in a connected service.
 */
import { useEffect, useMemo, useState } from "react";
import { api, folderName, isError, type AppState, type Permission, type WorkflowInfo } from "../api";
import { FromPicker, type Picked } from "../From";
import { Clip, Close } from "../icons";
import { AttachThread, type Attached } from "../Slack";
import type { Navigate } from "../Shell";
import { AgentUseNote, ONLY_YOU, useAction } from "../ui";

type Inspect = { repo: string | null; branch: string | null; test: { line: string; source: string } | null; workflows: WorkflowInfo[]; errors: string[] };

export function NewTask({ state, go, prefill, agent: preferred, from: openFrom = false }: { state: AppState; go: Navigate; prefill?: string; agent?: string; from?: boolean }) {
  const repos = state.settings.repos;
  const ready = state.agents.filter((a) => a.available);
  const [mode, setMode] = useState<"task" | "workflow">("task");
  const [prompt, setPrompt] = useState("");
  const [name, setName] = useState("");
  const [repo, setRepo] = useState(prefill ?? repos[0]?.path ?? "");
  const [agent, setAgent] = useState(ready.find((a) => a.id === preferred)?.id ?? ready.find((a) => a.id === state.settings.defaultAgent)?.id ?? ready[0]?.id ?? "claude");
  const [model, setModel] = useState("");
  const [worktree, setWorktree] = useState(true);
  const [branch, setBranch] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [then, setThen] = useState<string[]>([]);
  const [thenText, setThenText] = useState("");
  const [info, setInfo] = useState<Inspect | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [workflow, setWorkflow] = useState<number | null>(null);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [from, setFrom] = useState<Picked | null>(null);
  const [picking, setPicking] = useState(openFrom);
  // A Slack thread the person ticked in the preview: only its id is here; the text stays in the main process.
  const [thread, setThread] = useState<Attached | null>(null);
  const { error, run, busy } = useAction();

  const entry = state.agents.find((a) => a.id === agent);
  const perms = entry?.permissions ?? [];
  // An agent you drive takes only what you type: no Then… steps for it.
  const onlyYou = entry?.use === "interactive";
  const [permission, setPermission] = useState<Permission>(state.settings.defaultPermission?.[agent] ?? perms[0]?.id ?? "ask");
  useEffect(() => {
    const preferred = state.settings.defaultPermission?.[agent];
    setPermission(perms.some((p) => p.id === preferred) ? preferred! : (perms[0]?.id ?? "ask"));
    setModel(agent === "codex" ? (state.settings.codexModel ?? "") : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent]);

  useEffect(() => {
    if (!repo) return setInfo(null);
    let current = true;
    setInspecting(true);
    api().inspectRepo(repo).then((r) => {
      if (!current) return;
      setInspecting(false);
      setInfo(isError(r) ? null : r);
      if (!isError(r)) setWorkflow(r.workflows[0]?.id ?? null);
    });
    return () => {
      current = false;
    };
  }, [repo]);

  const wf = info?.workflows.find((w) => w.id === workflow) ?? null;
  // The input an issue fills: the first that says where it can come from, else the first.
  const fromInput = wf ? (Object.entries(wf.inputs).find(([, i]) => i.from?.length)?.[0] ?? Object.keys(wf.inputs)[0] ?? null) : null;
  const picked = (p: Picked) => {
    setFrom(p);
    setPicking(false);
    if (mode === "task") setPrompt(p.prompt);
    else if (fromInput) setInputs({ ...inputs, [fromInput]: p.prompt });
  };
  const canStart = mode === "task" ? Boolean(repo && prompt.trim() && entry?.available) : Boolean(repo && wf && Object.entries(wf.inputs).every(([k, i]) => !i.required || (inputs[k] ?? i.default ?? "").trim()));
  const isRepo = Boolean(info?.repo);

  const start = async () => {
    if (!canStart || busy) return;
    if (mode === "workflow" && wf) {
      const values = Object.fromEntries(Object.entries(wf.inputs).map(([k, i]) => [k, inputs[k] ?? i.default ?? ""]));
      const r = await run(api().startRun({ repo, workflow: wf.id, inputs: values, source: from?.source ?? null }));
      if (!isError(r)) go({ route: "workflows", runId: r.runId });
      return;
    }
    const r = await run(
      api().start({ agent, cwd: repo, prompt, name: name.trim() || null, queue: onlyYou ? [] : then, worktree: worktree && isRepo, branch: worktree && branch.trim() ? branch.trim() : null, model: model.trim() || null, permission, attachments: files, source: from?.source ?? null, slackAttach: thread?.id ?? null }),
    );
    if (!isError(r)) go({ route: "task", taskId: r.session.id });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && e.ctrlKey) {
        e.preventDefault();
        start();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const permLabel = perms.find((p) => p.id === permission);
  const where = useMemo(() => {
    if (!repo) return null;
    if (!isRepo) return { line: `${folderName(repo)}, in place`, sub: "Not a git repo, so no worktree: the agent works in the folder itself." };
    if (worktree) return { line: "This computer, in its own worktree", sub: branch.trim() || `sochen/<task id>, from ${info?.branch ?? "HEAD"}` };
    return { line: `This computer, in your checkout of ${folderName(repo)}`, sub: "It edits your working files directly; Merge and Discard are not offered." };
  }, [repo, isRepo, worktree, branch, info]);

  return (
    <div className="page" style={{ display: "flex", gap: 24, alignItems: "flex-start" }}>
      <form
        className="grow"
        style={{ display: "flex", flexDirection: "column", gap: 16 }}
        onSubmit={(e) => {
          e.preventDefault();
          start();
        }}
      >
        <div className="page-head" style={{ marginBottom: 0 }}>
          <h1>New task</h1>
          <span className="grow" />
          <div className="segmented" role="group" aria-label="What to start">
            <button type="button" aria-pressed={mode === "task"} onClick={() => setMode("task")}>One task</button>
            <button type="button" aria-pressed={mode === "workflow"} onClick={() => setMode("workflow")}>A workflow</button>
          </div>
        </div>

        <div className="form-grid">
          <label className="label">
            <span>Repo</span>
            <select
              className="field"
              value={repo}
              onChange={async (e) => {
                if (e.target.value === "__pick") {
                  const r = await run(api().pickRepo());
                  if (!isError(r) && r.picked) setRepo(r.picked);
                } else setRepo(e.target.value);
              }}
            >
              {!repos.length && <option value="">Pick a repo…</option>}
              {repos.map((r) => <option key={r.path} value={r.path} title={r.path}>{r.name}</option>)}
              <option value="__pick">Another repo…</option>
            </select>
          </label>
          <label className="label">
            <span>Base branch</span>
            <input className="field mono" readOnly value={inspecting ? "…" : (info?.branch ?? (repo && !isRepo ? "not a git repo" : ""))} aria-describedby="base-hint" />
            <span id="base-hint" className="hint">The worktree starts from what is checked out.</span>
          </label>
          <label className="label">
            <span>Branch name</span>
            <input className="field mono" value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="sochen/<task id>" disabled={!worktree || !isRepo || mode === "workflow"} />
          </label>
        </div>

        <div className="row wrap">
          <button type="button" className="btn" aria-expanded={picking} onClick={() => setPicking(!picking)} disabled={mode === "workflow" && !fromInput}>From…</button>
          {from ? (
            <span className="chip">
              From {from.label}
              <button type="button" className="icon-btn" style={{ width: 18, height: 18 }} aria-label="Forget where it came from" onClick={() => setFrom(null)}><Close size={8} /></button>
            </span>
          ) : (
            <span className="hint">Start from an issue, an error or a ticket in a service you connected.</span>
          )}
        </div>
        {picking && (
          <FromPicker
            only={mode === "workflow" && fromInput ? wf?.inputs[fromInput]?.from : undefined}
            onPick={picked}
            onClose={() => setPicking(false)}
            onSetUp={() => go({ route: "integrations" })}
          />
        )}

        {mode === "task" ? (
          <>
            <label className="label">
              <span>Name (optional)</span>
              <input className="field" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder={from?.source?.title ?? "Named from the prompt if empty"} aria-describedby="name-hint" />
              <span id="name-hint" className="hint">If the repo is shared with your team, they see this name; without one they see "Untitled task".</span>
            </label>
            <label className="label">
              <span>What should it do?</span>
              <div className="card" style={{ display: "flex", flexDirection: "column" }}>
                <textarea
                  className="field"
                  style={{ border: 0, background: "transparent", minHeight: 96 }}
                  autoFocus
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder="Describe the change. Name files by path; the agent reads them itself."
                />
                <div className="row" style={{ padding: "6px 8px", borderTop: "1px solid var(--line)" }}>
                  <button type="button" className="icon-btn outlined" aria-label="Attach files" title="Attach files" onClick={async () => { const r = await api().pickFiles(); if (!isError(r)) setFiles([...new Set([...files, ...r.files])]); }}>
                    <Clip />
                  </button>
                  {files.map((f) => (
                    <span key={f} className="chip">
                      {folderName(f)}
                      <button type="button" className="icon-btn" style={{ width: 18, height: 18 }} aria-label={`Remove ${folderName(f)}`} onClick={() => setFiles(files.filter((x) => x !== f))}><Close size={8} /></button>
                    </span>
                  ))}
                  <span className="grow" />
                  <span className="hint">Attachments reach the agent as file paths it reads itself</span>
                </div>
              </div>
            </label>
            <AttachThread text={prompt} attached={thread} onAttach={setThread} onDetach={() => setThread(null)} />

            <fieldset className="label" style={{ border: 0, padding: 0, margin: 0 }}>
              <legend style={{ marginBottom: 6 }}>Agent</legend>
              <div className="agent-picks">
                {state.agents.filter((a) => a.available || a.id === "claude" || a.id === "codex").map((a) => (
                  <label key={a.id} className="agent-pick" title={a.use === "interactive" ? `${ONLY_YOU}: ${a.why}` : undefined}>
                    <input type="radio" name="agent" value={a.id} checked={agent === a.id} disabled={!a.available} onChange={() => setAgent(a.id)} />
                    <span style={{ display: "flex", flexDirection: "column" }}>
                      <b>{a.label}</b>
                      <span className="hint">{a.available ? `This computer · ${a.permissions.length === 1 ? "asks through ACP" : "your own login"}` : "Not installed"}</span>
                      <AgentUseNote a={a} />
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>

            <div className="form-grid" style={{ gridTemplateColumns: "1fr 2fr" }}>
              <label className="label">
                <span>Model</span>
                <span id="model-hint" className="sr-only">A model name or alias the agent's CLI accepts; blank leaves its own choice.</span>
                {agent === "claude" ? (
                  <input className="field" value={model} onChange={(e) => setModel(e.target.value)} placeholder="Claude Code's default" aria-describedby="model-hint" />
                ) : agent === "codex" ? (
                  <input className="field" value={model} onChange={(e) => setModel(e.target.value)} placeholder="From ~/.codex/config.toml" />
                ) : (
                  <input className="field" disabled value="" placeholder="This agent picks its own" />
                )}
              </label>
              <fieldset className="label" style={{ border: 0, padding: 0, margin: 0 }}>
                <legend style={{ marginBottom: 6 }}>What it may do</legend>
                <div className="radios">
                  {perms.map((p) => (
                    <label key={p.id} title={p.hint}>
                      <input type="radio" name="permission" value={p.id} checked={permission === p.id} onChange={() => setPermission(p.id)} />
                      {p.label}
                    </label>
                  ))}
                </div>
              </fieldset>
            </div>

            <label className="check">
              <input type="checkbox" checked={worktree && isRepo} disabled={!isRepo} onChange={(e) => setWorktree(e.target.checked)} />
              Give it its own worktree <span className="muted">· your checkout stays untouched until you merge</span>
            </label>

            {onlyYou ? (
              <div className="label">
                <span>Then…</span>
                <span className="hint">{entry?.label} runs only when you drive it, so nothing is queued for it: send each next prompt yourself. {entry?.why}</span>
              </div>
            ) : (
            <div className="label">
              <span>Then… <span className="muted">· each step is sent only after the tests pass</span></span>
              <ol className="queue-list">
                {then.map((t, i) => (
                  <li key={`${i}:${t}`} className="queue-item">
                    <span className="n">{i + 1}</span>
                    <span className="grow">{t}</span>
                    <button type="button" className="icon-btn outlined" aria-label={`Remove step ${i + 1}`} onClick={() => setThen(then.filter((_, j) => j !== i))}><Close /></button>
                  </li>
                ))}
              </ol>
              <div className="row">
                <input className="field grow" aria-label="Add a step for after the tests pass" placeholder="Then…" value={thenText} onChange={(e) => setThenText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.ctrlKey) { e.preventDefault(); if (thenText.trim()) { setThen([...then, thenText.trim()]); setThenText(""); } } }} />
                <button type="button" className="btn" disabled={!thenText.trim()} onClick={() => { setThen([...then, thenText.trim()]); setThenText(""); }}>+ Then…</button>
              </div>
            </div>
            )}
          </>
        ) : (
          <div className="label">
            <span>Workflow from {folderName(repo)}/.sochen/workflows</span>
            <select className="field" value={workflow ?? ""} onChange={(e) => setWorkflow(Number(e.target.value))} disabled={!info?.workflows.length}>
              {!info?.workflows.length && <option value="">No workflows in this repo</option>}
              {info?.workflows.map((w) => <option key={w.id} value={w.id}>{w.name} · v{w.version}</option>)}
            </select>
            {wf?.description && <span className="hint">{wf.description}</span>}
            {wf && Object.entries(wf.inputs).map(([k, i]) => (
              <label key={k} className="label">
                <span>{k}{i.required ? "" : " (optional)"}</span>
                <textarea className="field" rows={2} placeholder={i.description ?? k} value={inputs[k] ?? i.default ?? ""} onChange={(e) => setInputs({ ...inputs, [k]: e.target.value })} />
              </label>
            ))}
            {info?.errors.slice(0, 4).map((e) => <span key={e} className="error mono">{e}</span>)}
          </div>
        )}

        <div className="row" style={{ borderTop: "1px solid var(--line)", paddingTop: 14 }}>
          <button type="submit" className="btn primary" style={{ height: 34 }} disabled={!canStart || busy}>
            {mode === "task" ? "Start task" : "Start run"} <kbd>Ctrl Enter</kbd>
          </button>
          <button type="button" className="btn" style={{ height: 34 }} onClick={() => go({ route: "timeline" })}>Cancel</button>
          {error && <span className="error" role="alert">{error}</span>}
          <span className="grow" />
          <span className="muted">{mode === "task" ? `Runs on this computer with your ${entry?.label ?? "agent"} login` : "Runs in its own worktree; it survives the app closing"}</span>
        </div>
      </form>

      <aside className="aside">
        <div className="card card-pad facts">
          <h2>Before it starts</h2>
          {where && (
            <div><div className="k">Where</div><div>{where.line}</div><div className="mono muted">{where.sub}</div></div>
          )}
          <div><div className="k">Login</div><div>Your {entry?.label ?? "agent"} login, in its own CLI</div>{entry && <div className="muted">{entry.billing}</div>}</div>
          {onlyYou && <div><div className="k">{ONLY_YOU}</div><div>{entry?.why} Every prompt comes from you; after a restart it waits for you to continue.</div></div>}
          <div>
            <div className="k">Test gate</div>
            {inspecting ? (
              <div className="muted">Looking for the repo's tests…</div>
            ) : info?.test ? (
              <div><code className="mono">{info.test.line}</code>, found in {info.test.source}. Sochen Board runs it after every turn; red holds the next step.</div>
            ) : (
              <div>{repo ? "No test command found, so the next step waits for you after every turn." : "Pick a repo."}</div>
            )}
          </div>
          {mode === "task" && permLabel && <div><div className="k">It may</div><div>{permLabel.label}: {permLabel.hint}</div></div>}
          <div><div className="k">When it's done</div><div>{worktree && isRepo ? "Merge as one commit (your passkey or security key), or Discard." : "Its changes are in your checkout already."}</div></div>
        </div>
        {(agent === "codex" || entry?.permissionNote) && (
          <div className="card card-pad facts">
            <h2>{agent === "codex" ? "With Codex" : `With ${entry?.label}`}</h2>
            <span>{agent === "codex" ? "Codex runs headless in its sandbox and can't ask you mid-run. It can be read-only or edit inside its sandbox; the test gate still checks every turn." : entry?.permissionNote}</span>
          </div>
        )}
      </aside>
    </div>
  );
}

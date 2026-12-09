/**
 * Switch agent: move a task to another agent on this computer, in the same
 * folder and branch, with a handoff the board wrote from what it recorded.
 *
 * The preview shows the handoff exactly as it will be sent, in a box the
 * person can edit; nothing is sent until they press Switch. A turn under
 * way is stopped only on a second, explicit click. The Codex note (it does
 * not ask before editing) is shown with the choice, not after it.
 *
 * The offers (a limit hit, the first agent back) are lines on the task;
 * nothing here switches on its own.
 */
import { useEffect, useRef, useState } from "react";
import { api, isError, type Permission, type Session, type SwitchMode, type SwitchPreview } from "./api";
import { AgentChip, useAction } from "./ui";

/** A switch asked for from elsewhere (Needs you): the task page opens its preview when it shows. */
let pending: { taskId: string; to: string | null } | null = null;
export const requestSwitch = (taskId: string, to: string | null = null) => {
  pending = { taskId, to };
};
const takePending = (taskId: string) => {
  const p = pending && pending.taskId === taskId ? pending : null;
  if (p) pending = null;
  return p;
};

/** The quiet line on a task: "<Agent> is out until 15:45 · Continue with Codex", or "<Agent> is back · Switch back". */
export function SwitchOffer({ s }: { s: Session }) {
  const o = s.switchOffer;
  const { run } = useAction();
  if (!o) return null;
  const open = () => window.dispatchEvent(new CustomEvent("sochen:switch", { detail: { taskId: s.id, to: o.to } }));
  return (
    <div className="ws-overlap" role="status" aria-label={o.kind === "out" ? "Usage limit reached" : "Agent is back"}>
      <span className="muted">{o.text.split(" · ")[0]}</span>
      <button className="btn small" onClick={open}>{o.kind === "out" ? `Continue with ${o.choices.find((c) => c.id === o.to)?.label ?? o.to}` : "Switch back"}</button>
      {o.kind === "back" && <button className="btn small quiet" onClick={() => run(api().switchDismiss(s.id, o.to))}>Not now</button>}
    </div>
  );
}

/** The Header's button and the dialog it, and the offer's button, open. */
export function SwitchAgent({ s }: { s: Session }) {
  const [open, setOpen] = useState<{ to: string | null } | null>(null);
  // Needs you can send the person here with the preview already asked for.
  useEffect(() => {
    const p = takePending(s.id);
    if (p) setOpen({ to: p.to });
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ taskId: string; to: string }>).detail;
      if (d.taskId === s.id) setOpen({ to: d.to });
    };
    window.addEventListener("sochen:switch", on);
    return () => window.removeEventListener("sochen:switch", on);
  }, [s.id]);
  const can = !s.external && !s.step && !s.assistant && s.status !== "exited" && s.status !== "error";
  if (!can) return null;
  return (
    <>
      <button className="btn" title="Move this task to another agent: the same folder and branch, with a handoff you read first" onClick={() => setOpen({ to: null })}>Switch agent…</button>
      {open && <SwitchDialog s={s} initialTo={open.to} onClose={() => setOpen(null)} />}
    </>
  );
}

const MODE_WORD: Record<Permission, string> = { ask: "asks before editing", edits: "edits in its worktree", "read-only": "read-only" };

export function SwitchDialog({ s, initialTo, onClose }: { s: Session; initialTo: string | null; onClose: () => void }) {
  const [preview, setPreview] = useState<SwitchPreview | null>(null);
  const [to, setTo] = useState<string | null>(initialTo);
  const [mode, setMode] = useState<Permission | null>(null);
  const [text, setText] = useState("");
  const edited = useRef(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const { run, error, busy, setError } = useAction();
  const [fixing, setFixing] = useState(false);

  const load = (target: string | null, permission: Permission | null, keepText: boolean) =>
    api().switchPreview(s.id, { ...(target ? { to: target } : {}), ...(permission ? { permission } : {}) }).then((r) => {
      if (isError(r)) return setError(r.error);
      setError(null);
      setPreview(r.preview);
      setTo(r.preview.to);
      setMode(r.preview.permission);
      if (!keepText || !edited.current) {
        setText(r.preview.handoff.text);
        edited.current = false;
      }
    });
  useEffect(() => {
    load(initialTo, null, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.id]);

  const target = preview?.targets.find((t) => t.id === to) ?? null;
  const modes: SwitchMode[] = target?.options ?? [];
  const chosen = modes.find((m) => m.id === mode) ?? null;
  const toLabel = target?.label ?? "the other agent";
  const working = preview?.mustStop ?? false;

  const pickTarget = (id: string) => {
    setTo(id);
    setMode(null);
    load(id, null, false);
  };
  const pickMode = (m: SwitchMode) => {
    setMode(m.id);
  };
  const submit = async (stop: boolean) => {
    if (!preview || !to || !mode) return;
    const r = await run(api().switchTask(s.id, { to, permission: mode, text, stop, ack: Boolean(chosen?.noAsk) }));
    if (!isError(r)) onClose();
  };
  const addLine = async () => {
    setFixing(true);
    const r = await run(api().steeringApply(s.id));
    setFixing(false);
    if (!isError(r)) load(to, mode, true);
  };

  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()} onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <form
        className="dialog wide"
        role="dialog"
        aria-label="Switch agent"
        onSubmit={(e) => {
          e.preventDefault();
          if (working) return setConfirmStop(true);
          submit(false);
        }}
      >
        <h2 className="row" style={{ gap: 8 }}>
          <AgentChip label={s.agentLabel} /> Switch "{s.name}" to {preview ? <><AgentChip label={toLabel} /> {toLabel}</> : "another agent"}
        </h2>
        {!preview && !error && <span className="muted" role="status">Reading the task's record…</span>}
        {preview && (
          <>
            <span className="hint">
              {toLabel} goes on in the same folder and branch. Nothing is copied, reset or stashed: uncommitted changes stay. It starts a new conversation, and learns the task from the handoff below, which Sochen Board wrote from its own record, not from {s.agentLabel}'s own summary. The task keeps its history; each turn says which agent took it.
            </span>
            {preview.targets.length > 1 && (
              <label className="label">
                <span className="hint">Continue with</span>
                <select className="field" aria-label="Agent to continue with" value={to ?? ""} onChange={(e) => pickTarget(e.target.value)}>
                  {preview.targets.map((t) => <option key={t.id} value={t.id}>{t.label}{t.limited ? " (also at its limit)" : ""}</option>)}
                </select>
              </label>
            )}
            <fieldset className="part" style={{ margin: 0 }}>
              <legend className="hint">This task {MODE_WORD[preview.current]}. It stays that strict or stricter.</legend>
              {modes.map((m) => (
                <label key={m.id} className="check" style={{ alignItems: "flex-start" }}>
                  <input type="radio" name="mode" checked={mode === m.id} onChange={() => pickMode(m)} />
                  <span>
                    <b>{m.label}</b>
                    {m.note && <span className={m.noAsk ? "signal-text" : "hint"}> {m.note}</span>}
                  </span>
                </label>
              ))}
              {chosen?.noAsk && <span className="hint" role="note">Pick read-only if you want {toLabel} to look and not edit. Sochen Board checks the tests after each turn either way.</span>}
            </fieldset>
            <label className="label">
              <span className="hint">The handoff, as it will be sent. Edit anything, or add a note at the end.</span>
              <textarea
                className="field"
                style={{ font: "12px/18px var(--mono)", minHeight: 220 }}
                rows={12}
                aria-label="Handoff"
                value={text}
                onChange={(e) => {
                  edited.current = true;
                  setText(e.target.value);
                }}
              />
            </label>
            <span className="hint">
              {text.length.toLocaleString("en-US")} of {preview.handoff.cap.toLocaleString("en-US")} characters.
              {preview.handoff.cut ? ` ${preview.handoff.cut}` : ""}
            </span>
            {preview.steering && (
              <div className="part" aria-label="One set of instructions">
                <span><b>One set of instructions.</b> Claude Code reads {preview.steering.file}, not AGENTS.md, so it and Codex would follow different instructions here. {preview.steering.action === "create" ? "This adds a CLAUDE.md that only imports AGENTS.md" : "This adds one line to the top of your CLAUDE.md"}.</span>
                <pre className="files" style={{ whiteSpace: "pre-wrap", margin: 0 }}>{preview.steering.diff}</pre>
                <span className="row">
                  <button type="button" className="btn small" disabled={busy || fixing} onClick={addLine}>Write it in the worktree</button>
                  <span className="hint">Written on {preview.steering.where} only when you click; never committed. It then shows in this task's diff.</span>
                </span>
              </div>
            )}
            {working && !confirmStop && <span className="hint" role="note">{s.agentLabel} is working. Switching stops its turn first; you confirm that on the next click.</span>}
            {confirmStop && (
              <span className="signal-text" role="alert">Stop {s.agentLabel}'s turn now and switch to {toLabel}? What it has written to the folder so far stays; the turn under way ends.</span>
            )}
          </>
        )}
        {error && <span className="error" role="alert">{error}</span>}
        <span className="row">
          {confirmStop ? (
            <>
              <button type="button" className="btn primary" disabled={busy} onClick={() => submit(true)}>Yes, stop and switch</button>
              <button type="button" className="btn quiet" onClick={() => setConfirmStop(false)}>Not yet</button>
            </>
          ) : (
            <>
              <button type="submit" className="btn primary" disabled={busy || !preview || !mode || !text.trim()}>{working ? "Stop and switch…" : `Switch to ${toLabel}`}</button>
              <button type="button" className="btn quiet" onClick={onClose}>Cancel</button>
            </>
          )}
        </span>
      </form>
    </div>
  );
}

/**
 * Handing one signed-in tab to a task, and what was done in your name.
 *
 * Everything that matters is drawn here, in the app's own page, never inside the tab: the state of the handover, the
 * buttons that start, arm, take back and stop it, and the record. Starting and arming each ask for your passkey or
 * security key; main checks the answer. Nothing here can approve what the agent asks to do: those questions are in
 * Needs you.
 */
import { useEffect, useState } from "react";
import { api, clock, isError, type HandoverInfo, type HandoverRecord, type HandoverView } from "./api";
import { useConfirm } from "./Confirm";
import { useAction } from "./ui";

const STATE: Record<HandoverInfo["state"], string> = {
  starting: "Opening",
  signin: "Sign in, then arm it",
  armed: "Armed",
  paused: "Paused",
  ending: "Ending",
  ended: "Ended",
};

/** Minutes and seconds until `iso`, or null. */
function useLeft(iso: string | null): string | null {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!iso) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [iso]);
  if (!iso) return null;
  const s = Math.max(0, Math.round((new Date(iso).getTime() - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** The bar above a handed-over tab: its state, and the person's buttons. Stop works from here, from Esc in the tab and from Ctrl+Alt+Shift+S. */
export function HandoverBar({ info, taskName }: { info: HandoverInfo; taskName: string }) {
  const { run, error, busy, setError } = useAction();
  const confirm = useConfirm();
  const left = useLeft(info.state === "armed" ? info.endsAt : null);
  const idle = useLeft(info.state === "armed" ? info.idleAt : null);
  const signOutLeft = useLeft(info.signOut?.until ?? null);
  const arm = async () => {
    const proof = await confirm({ action: "handoverArm", id: info.id }).catch((e) => ({ error: String(e?.message ?? e) }));
    if (!proof) return;
    if ("error" in proof) return void setError(proof.error);
    await run(api().handoverArm({ id: info.id, proof }));
  };
  const stop = () => run(api().handoverDo({ action: "stop", id: info.id }));
  return (
    <div className="browser-bar agent" role="group" aria-label={`A tab handed to ${taskName}`}>
      <span className="browser-agent-badge">{STATE[info.state]}</span>
      <span className="grow">
        {info.state === "signin" && <><b>{taskName}</b> has nothing yet. Sign in to <b className="mono">{info.origin ?? info.startUrl}</b> in this tab yourself. When you are done, arm it.</>}
        {info.state === "armed" && <><b>{taskName}</b> can read <b className="mono">{info.origin}</b> as you. Each click, text, Enter, choice and address asks you first. Ends in {left}; pauses after {idle} without you.</>}
        {info.state === "paused" && <>Paused: {info.pauseReason ?? "paused"}. <b>{taskName}</b> has nothing until you arm it again.</>}
        {info.state === "ending" && info.signOut && <>Closing in {signOutLeft}. Sign out of <b className="mono">{info.origin}</b> first? This opens <b className="mono">{info.signOut.url}</b>, an address taken from a link on that page.</>}
        {info.state === "ending" && !info.signOut && <>Closing.</>}
        <span className="hint"> · This tab holds your account on that site. Your keys and mouse work in it, and pause the agent while you use it.</span>
      </span>
      {info.state === "ending" && info.signOut ? (
        <>
          <button className="btn small" disabled={busy} onClick={() => run(api().handoverDo({ action: "signOut", id: info.id, yes: true }))}>Sign out</button>
          <button className="btn small quiet" disabled={busy} onClick={() => run(api().handoverDo({ action: "signOut", id: info.id, yes: false }))}>Close without</button>
        </>
      ) : (
        <>
          {(info.state === "signin" || info.state === "paused") && <button className="btn small" disabled={busy} onClick={arm}>Arm with my key</button>}
          {info.state !== "ending" && <button className="btn small" disabled={busy} onClick={() => run(api().handoverDo({ action: "takeBack", id: info.id }))}>Take it back</button>}
          <button className="btn small danger" disabled={busy} onClick={stop}>Stop <kbd>Esc</kbd></button>
        </>
      )}
      {error && <span className="error" role="alert">{error}</span>}
    </div>
  );
}

/** A note left by a handover that ended: what to do on the site's side. */
export function HandoverNotes({ view }: { view: HandoverView | null }) {
  const notes = (view?.ended ?? []).filter((h) => h.note);
  if (!notes.length) return null;
  return (
    <div className="hint" role="status" style={{ padding: "4px 12px" }}>
      {notes.map((h) => <div key={h.id}>{h.note}</div>)}
    </div>
  );
}

/** On a task's Browser tab: hand it a tab, and what the agent did in your name. */
export function HandoverPanel({ taskId, tick }: { taskId: string; tick: number }) {
  const [view, setView] = useState<HandoverView | null>(null);
  const [rec, setRec] = useState<HandoverRecord | null>(null);
  const [url, setUrl] = useState("");
  const { run, error, busy, setError } = useAction();
  const confirm = useConfirm();
  useEffect(() => {
    let alive = true;
    api().browserState().then((r) => alive && !isError(r) && setView(r.view.agent.handover));
    api().handoverRecord(taskId).then((r) => alive && !isError(r) && setRec(r.record));
    return () => {
      alive = false;
    };
  }, [taskId, tick]);
  // A system that cannot do it shows one sentence and nothing else.
  if (view && !view.available) return <p className="hint">{view.refusal ?? "Handovers are turned off."}</p>;
  const offer = view?.offers.find((o) => o.taskId === taskId) ?? null;
  const mine = view?.live.find((h) => h.taskId === taskId) ?? null;
  const start = async () => {
    const proof = await confirm({ action: "handoverStart", id: taskId, url }).catch((e) => ({ error: String(e?.message ?? e) }));
    if (!proof) return;
    if ("error" in proof) return void setError(proof.error);
    const r = await run(api().handoverStart({ taskId, url, proof }));
    if (!isError(r)) setUrl("");
  };
  return (
    <div style={{ marginTop: 12 }}>
      <h3 style={{ margin: "0 0 4px" }}>Hand a tab to this task</h3>
      {mine ? (
        <p className="hint">A tab is handed to this task ({STATE[mine.state].toLowerCase()}). It is in the browser (Ctrl B), with the buttons for it.</p>
      ) : offer?.refusal ? (
        <p className="hint">{offer.refusal}</p>
      ) : !offer ? (
        <p className="hint">Only a Claude Code task you started yourself, in "Ask before edits" or "Read-only", can be handed a tab.</p>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); start(); }} className="row">
          <input className="field grow" aria-label="Address of the site to hand over" placeholder="https://… the site you want it to use as you" value={url} onChange={(e) => setUrl(e.target.value)} />
          <button type="submit" className="btn" disabled={!url.trim() || busy || (view?.keys ?? 0) < 1}>Hand over a tab</button>
        </form>
      )}
      {view && view.keys < 1 && !mine && <p className="hint">Register a passkey or security key in Settings first: a handover asks for it twice.</p>}
      {error && <span className="error" role="alert">{error}</span>}
      <p className="hint">You sign in inside the tab yourself, then arm it. Nothing is copied from your own browser. It hands over your account on that site: whatever you can see there, the agent can read, and what it reads goes on to its vendor. Page text can try to steer the agent. Do not hand over mail, password managers, banks or cloud consoles. Until the task ends it cannot be set to run on its own, and its messages to other tasks and teammates wait for you. {view ? "A short list of sites known to block or ban automated use is switched off. For every other site, checking its terms is up to you. The site sees your account doing this, and may limit or lock it." : ""}</p>
      {rec && !rec.empty && (
        <>
          <h3 style={{ margin: "8px 0 4px" }}>What was done in your name</h3>
          <ul className="plain" aria-label="What was done in your name">
            {rec.entries!.slice(0, 80).map((e, i) => (
              <li key={i} className="mono hint">{clock(e.at)} · {e.op}{e.target ? ` · ${e.target}` : ""}{e.url ? ` · ${e.url}` : ""}{e.typed ? ` · ${e.typed} characters typed` : ""} · {e.ok ? "done" : "not done"} · {e.approvedBy}{e.why ? ` · ${e.why}` : ""}</li>
            ))}
          </ul>
          <p className="hint">{rec.vendor}</p>
        </>
      )}
    </div>
  );
}

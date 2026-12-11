/**
 * Needs you: every item waiting on the person in one queue, answered in
 * place. J and K move, A takes the main action, D the other one, R puts
 * the cursor in the reply, Enter opens the task. Merging, and approving
 * a workflow step that merges, asks for a passkey first.
 */
import { useEffect, useRef, useState } from "react";
import { ago, api, isError, type AppState, type NeedItem } from "../api";
import { useAct } from "../act";
import type { Navigate } from "../Shell";
import { AgentChip, Chip } from "../ui";
import { QuestionForm } from "../Cards";
import { HandoffAccept } from "../Handoff";
import { SlackStart, useSlackCheck } from "../SlackMentions";
import { requestSwitch } from "../Switch";

/** Where an item opens: its run, Team, the inbox or its task. */
const openOf = (item: NeedItem): Parameters<Navigate>[0] =>
  item.source === "run" ? { route: "workflows", runId: item.id } : item.source === "team" ? { route: "team" } : item.source === "inbox" ? { route: "inbox" } : item.source === "crew" && item.taskId ? { route: "task", taskId: item.taskId } : item.source === "testcmd" || item.source === "slack" ? { route: "needs" } : { route: "task", taskId: item.id };

function Decision({ item, user, go, replyRef, acceptRef }: { item: NeedItem; user: string | null; go: Navigate; replyRef: React.RefObject<HTMLInputElement | null>; acceptRef: React.RefObject<HTMLButtonElement | null> }) {
  const { act, error, busy } = useAct();
  const [text, setText] = useState("");
  useEffect(() => setText(""), [item.key]);
  // A question about a tab the person handed over: its buttons wake after a moment, nothing is focused, and no letter key answers it.
  const [woke, setWoke] = useState(!item.guarded);
  useEffect(() => {
    setWoke(!item.guarded);
    if (!item.guarded) return;
    const t = setTimeout(() => setWoke(true), 1200);
    return () => clearTimeout(t);
  }, [item.key, item.guarded]);
  const agent = item.agentLabel ?? item.meta.split(" · ")[0];
  const risky = item.actions.some((a) => a.risky);
  const needsText = item.actions.some((a) => a.needsText);
  // A question asked with a form: its fields are filled in here, and sent as the answer (Cards.tsx).
  const formAction = item.actions.find((a) => a.form) ?? null;
  const open = () => go(openOf(item));
  // A Slack message held for Deliver is looked at once in Slack, to say if it was edited since it came in.
  useSlackCheck(item.slack ? item.id : null);
  // A mention that would start a task: the thread to tick, a repo and an agent, and the prompt, all in view.
  if (item.kind === "slack-start") {
    return (
      <section className="decision" aria-label="Decision" aria-live="polite">
        <div className="row">
          <AgentChip label="Slack" />
          <span className="muted">{item.meta}{item.since ? ` · ${ago(item.since)} ago` : ""}</span>
        </div>
        <h2>{item.title}</h2>
        {item.chips.length > 0 && <div className="chips">{item.chips.map((c) => <Chip key={c.text} tone={c.tone}>{c.text}</Chip>)}</div>}
        {item.note && <p className="muted" style={{ margin: 0 }}>{item.note}</p>}
        <SlackStart id={item.id} go={go} acceptRef={acceptRef} />
      </section>
    );
  }
  // A handoff is accepted with a choice of repo and agent, and its first prompt in view.
  if (item.kind === "team-handoff") {
    return (
      <section className="decision" aria-label="Decision" aria-live="polite">
        <div className="row">
          <AgentChip label={item.agentLabel ?? item.meta.split(" · ")[0]} />
          <span className="muted">{item.meta}{item.since ? ` · ${ago(item.since)} ago` : ""}</span>
        </div>
        <h2>{item.title}</h2>
        {item.note && <p className="muted" style={{ margin: 0 }}>{item.note}</p>}
        <HandoffAccept id={item.id} go={go} acceptRef={acceptRef} />
      </section>
    );
  }
  return (
    <section className="decision" aria-label="Decision" aria-live="polite">
      <div className="row">
        <AgentChip label={agent} />
        <span className="muted">{item.meta}{item.since ? ` · ${ago(item.since)} ago` : ""}</span>
      </div>
      <h2>{item.title}</h2>
      {item.chips.length > 0 && (
        <div className="chips">{item.chips.map((c) => <Chip key={c.text} tone={c.tone}>{c.tone === "pass" ? "✓ " : ""}{c.text}</Chip>)}</div>
      )}
      {item.failing.length > 0 && (
        <div className="failing" aria-label="Failing tests">
          <span className="muted" style={{ fontFamily: "var(--sans)" }}>Failing, from Sochen Board's own test run</span>
          {item.failing.map((f) => <span key={f}><span className="x" aria-hidden="true">✗</span>{f}</span>)}
        </div>
      )}
      {(item.kind === "permission" || item.kind === "testcmd" || item.kind === "browserform" || item.kind === "crew-start") && <div className="cmdline" style={{ whiteSpace: "pre-wrap" }}>{item.command}</div>}
      {item.detail && item.kind !== "held" && <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{item.detail}</p>}
      {item.queue.length > 0 && (
        <div className="label">
          <span className="hint">{item.kind === "held" ? "Held until you choose" : "Queued after it"}</span>
          <ol className="queue-list">
            {item.queue.map((q, i) => <li key={i} className="queue-item"><span className="n">{i + 1}</span><span>{q}</span></li>)}
          </ol>
        </div>
      )}
      {item.note && <p className="muted" style={{ margin: 0 }}>{item.note}</p>}
      {item.kind === "testcmd" && <p className="muted" style={{ margin: 0 }}>Run it lets this exact command run after each turn in this repo. Don't run keeps your tests off; you are asked again only if the command changes.</p>}
      {item.kind === "permission" && <p className="muted" style={{ margin: 0 }}>One click is enough: this only lets your own agent carry on in its own folder.</p>}
      {(item.reply || needsText) && (
        <form
          className="row"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!text.trim()) return;
            const action = item.actions.find((a) => a.needsText) ?? { id: "reply", label: "Reply" };
            if (await act(item, action, text)) setText("");
          }}
        >
          <input
            ref={replyRef}
            className="field grow"
            aria-label={needsText ? "Your answer" : `Reply to ${agent}`}
            placeholder={needsText ? "Your answer" : `Reply to ${agent}, for example: fix the failing tests first`}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <button type="submit" className="btn" disabled={!text.trim() || busy}>{needsText ? "Send" : "Reply"}</button>
        </form>
      )}
      {formAction?.form && <QuestionForm form={formAction.form} messageId={item.id} agent={agent} note={false} />}
      <div className="decide-row">
        {item.kind === "switch" && item.switch && (
          <button className="btn primary" style={{ height: 34 }} onClick={() => { requestSwitch(item.id, item.switch!.to); open(); }}>Continue with {item.switch.toLabel}</button>
        )}
        {item.actions.filter((a) => !a.needsText && !a.form).map((a) => (
          <button key={a.id} className={`btn ${a.primary ? "primary" : ""}`} style={{ height: 34 }} disabled={busy || !woke} tabIndex={item.guarded ? -1 : undefined} onClick={() => act(item, a)}>
            {a.label}
            {a.primary && !item.guarded && <kbd>A</kbd>}
          </button>
        ))}
        {item.source !== "testcmd" && item.source !== "slack" && item.source !== "browserform" && item.source !== "cloudjob" && <button className="btn quiet" onClick={open}>Open {item.source === "run" ? "the run" : item.source === "team" ? "Team" : item.source === "inbox" ? "the inbox" : "the thread"}</button>}
        <span className="acting">{user ? `${risky ? "Approving" : "Answering"} as ${user} · ` : ""}{risky ? "passkey or security key, checked by Sochen Board" : item.source === "team" || item.source === "inbox" || item.source === "testcmd" || item.source === "slack" || item.source === "browserform" || item.source === "cloudjob" || item.source === "crew" ? "nothing runs or is sent without you" : "one click, your own agent"}</span>
      </div>
      {error && <span className="error" role="alert">{error}</span>}
    </section>
  );
}

export function NeedsYou({ state, go }: { state: AppState; go: Navigate }) {
  // The window is sent the top of the queue; past it, the page asks for the rest.
  const [rest, setRest] = useState<NeedItem[] | null>(null);
  const cut = state.counts.needs > state.needs.length;
  useEffect(() => {
    if (!cut) return setRest(null);
    let live = true;
    api().needsAll().then((r) => live && !isError(r) && setRest(r.needs));
    return () => {
      live = false;
    };
  }, [cut, state.needs, state.counts.needs]);
  const items = cut && rest ? rest : state.needs;
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const index = Math.max(0, items.findIndex((i) => i.key === pickedKey));
  const current = items[index] ?? null;
  const { act } = useAct();
  const replyRef = useRef<HTMLInputElement>(null);
  const acceptRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector(".scrim")) return;
      if (!items.length) return;
      // No key answers a question about a handed-over tab: a stray press must not approve it.
      const guarded = Boolean(current?.guarded);
      const move = (d: number) => {
        const next = items[Math.min(items.length - 1, Math.max(0, index + d))];
        setPickedKey(next.key);
        (listRef.current?.querySelector(`[data-key="${CSS.escape(next.key)}"]`) as HTMLElement | null)?.focus();
      };
      const key = e.key.toLowerCase();
      if (key === "j") move(1);
      else if (key === "k") move(-1);
      else if (guarded && (key === "a" || key === "d")) return;
      else if (key === "a" && (current?.kind === "team-handoff" || current?.kind === "slack-start")) acceptRef.current?.click();
      else if (key === "a" && current) {
        const a = current.actions.find((x) => x.primary && !x.needsText && !x.form);
        if (a) act(current, a);
      } else if (key === "d" && current) {
        // A form is filled in, never sent by a key: D is the item's own Dismiss.
        const a = current.actions.find((x) => !x.primary && !x.needsText && !x.form);
        if (a) act(current, a);
      } else if (key === "r") {
        e.preventDefault();
        replyRef.current?.focus();
      } else if (e.key === "Enter" && current && target.closest(".q-list")) {
        go(openOf(current));
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items, index, current, act, go]);

  if (!items.length) {
    return (
      <div className="page">
        <div className="page-head">
          <h1>Needs you</h1>
          <span className="sub">Agents never approve. You do{state.me.name ? `, as ${state.me.name},` : ""} on this computer.</span>
        </div>
        <div className="empty">
          <span className="big">Nothing needs you.</span>
          <span>{state.counts.working ? `${state.counts.working} agent${state.counts.working === 1 ? " is" : "s are"} working.` : "Your agents are idle."} When one asks, it shows here, in the tray and on the pill.</span>
          <span style={{ maxWidth: 560 }}>Only your move interrupts you: a permission, a question, a held step, red tests, a stopped agent, or a workflow asking. Finished work waits in the tray's digest.</span>
        </div>
      </div>
    );
  }

  return (
    <div className="needs-page">
      <section className="queue-col" aria-label="Queue">
        <div className="page-head">
          <h1>Needs you</h1>
          <span className="sub">Agents never approve. You do{state.me.name ? `, as ${state.me.name},` : ""} on this computer.</span>
        </div>
        <div className="q-list" role="listbox" aria-label="Waiting on you" ref={listRef}>
          {items.map((item) => (
            <button
              key={item.key}
              data-key={item.key}
              role="option"
              aria-selected={item === current}
              className="q-item"
              onClick={() => setPickedKey(item.key)}
              onDoubleClick={() => go(openOf(item))}
            >
              <span className={`mark ${["held", "red", "stopped"].includes(item.kind) ? "failed" : item.source === "stored" ? "idle" : "needs"}`} aria-hidden="true" />
              <span className="grow" style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                <span className="t ellipsis">{item.kind === "permission" || item.kind === "testcmd" ? `${item.name}: ${item.command}` : item.name}</span>
                <span className="m ellipsis">{item.meta}</span>
              </span>
              <span className={`st ${item.state}`}>{item.state}</span>
            </button>
          ))}
        </div>
        <div className="keys" aria-label="Keys"><span>J K move</span><span>A approve</span><span>D deny</span><span>R reply</span><span>Enter open</span></div>
      </section>
      {current && <Decision item={current} user={state.me.name} go={go} replyRef={replyRef} acceptRef={acceptRef} />}
    </div>
  );
}

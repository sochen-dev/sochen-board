/**
 * The inbox: one thread per address (a task, a teammate and their tasks),
 * with unread counts. You write as yourself; your agents write through
 * the inbox tools. Anything that would make an agent act, and anything an
 * agent wants to send a teammate, waits here and in Needs you for your
 * Deliver (or Send) or Drop. J and K move between threads, R writes, D
 * delivers or sends the oldest waiting message in the thread, X drops it.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ago, api, isError, type AppState, type InboxMessage, type InboxThread } from "../api";
import type { Navigate } from "../Shell";
import { AgentChip, Chip, useAction } from "../ui";

const STATE: Record<InboxMessage["state"], { text: string; tone: "plain" | "pass" | "failed" }> = {
  held: { text: "waiting for your OK", tone: "failed" },
  queued: { text: "for its next turn", tone: "plain" },
  delivered: { text: "delivered", tone: "pass" },
  dropped: { text: "dropped", tone: "plain" },
  refused: { text: "refused", tone: "failed" },
  failed: { text: "not delivered", tone: "failed" },
  sending: { text: "sending…", tone: "plain" },
  sent: { text: "sent, sealed", tone: "pass" },
  unread: { text: "new", tone: "plain" },
  asked: { text: "asks you", tone: "failed" },
  answered: { text: "answered", tone: "pass" },
};

function Message({ m }: { m: InboxMessage }) {
  const { run, error, busy } = useAction();
  const mine = m.from.address === "me";
  const state = STATE[m.state] ?? { text: m.state, tone: "plain" as const };
  const out = m.direction === "out";
  return (
    <article className={`box inbox-msg ${mine ? "mine" : ""}`} aria-label={`From ${m.who}`}>
      <span className="row" style={{ gap: 8 }}>
        <AgentChip label={m.from.kind === "agent" ? m.from.name : m.who} />
        <b className="ellipsis">{mine ? "You" : m.who}</b>
        <span className="muted">to {m.to.name} · {ago(m.at)} ago</span>
        <span className="grow" />
        <Chip tone={state.tone}>{state.text}</Chip>
      </span>
      <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{m.text}</span>
      {m.reason && m.state !== "held" && <span className="hint">{m.reason}</span>}
      {m.state === "held" && (
        <span className="row">
          <button className="btn small primary" disabled={busy} onClick={() => run(api().act(`inbox:${m.id}`, "inboxApprove"))}>{out ? `Send to ${m.to.name}` : "Deliver"}</button>
          <button className="btn small" disabled={busy} onClick={() => run(api().act(`inbox:${m.id}`, "inboxDrop"))}>Drop</button>
          <span className="hint">{out ? "Nothing an agent writes leaves this computer until you send it." : "Delivered, it becomes the task's next prompt once its turn ends, fenced as their words."}</span>
        </span>
      )}
      {error && <span className="error">{error}</span>}
    </article>
  );
}

function Composer({ to, name, autoFocus }: { to: string; name: string; autoFocus?: boolean }) {
  const [text, setText] = useState("");
  const { run, error, busy } = useAction();
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus, to]);
  const send = async () => {
    if (!text.trim()) return;
    const r = await run(api().inboxSend({ to, text }));
    if (!isError(r)) setText("");
  };
  return (
    <form className="inbox-compose" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <textarea
        ref={ref}
        id="inbox-reply"
        className="field"
        rows={3}
        aria-label={`Message ${name}`}
        placeholder={`Message ${name}… (Ctrl Enter sends)`}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            send();
          }
        }}
      />
      <span className="row">
        <button className="btn primary" type="submit" disabled={busy || !text.trim()}>Send</button>
        <span className="hint">{to.startsWith("mate:") ? "Sealed to them alone." : "It reaches the agent as its next prompt, after its turn ends."}</span>
        {error && <span className="error">{error}</span>}
      </span>
    </form>
  );
}

function NewMessage({ state, onPick }: { state: AppState; onPick: (address: string) => void }) {
  const book = state.inbox?.addresses ?? [];
  return (
    <label className="label" style={{ padding: "0 16px 8px" }}>
      <span className="hint">New message to</span>
      <select className="field" aria-label="New message to" value="" onChange={(e) => e.target.value && onPick(e.target.value)}>
        <option value="">Pick a task or a teammate…</option>
        {book.map((a) => <option key={a.address} value={a.address}>{a.kind === "task" ? `Task: ${a.name}` : a.kind === "teammate" ? `${a.name} (teammate)` : a.name}</option>)}
      </select>
    </label>
  );
}

export function InboxPage({ state, go, address }: { state: AppState; go: Navigate; address?: string | null }) {
  const view = state.inbox;
  const [picked, setPicked] = useState<string | null>(address ?? null);
  const listRef = useRef<HTMLDivElement>(null);
  const threads = useMemo<InboxThread[]>(() => {
    const list = view?.threads ?? [];
    // A thread asked for that has no messages yet: shown, empty, to write in.
    if (picked && !list.some((t) => t.address === picked)) {
      const a = view?.addresses.find((x) => x.address === picked);
      return [{ address: picked, name: a?.name ?? picked, kind: picked.startsWith("mate:") ? "mate" : "task", unread: 0, held: 0, count: 0, last: null }, ...list];
    }
    return list;
  }, [view, picked]);
  const current = threads.find((t) => t.address === picked) ?? threads[0] ?? null;
  const messages = (view?.messages ?? []).filter((m) => m.thread === current?.address);
  const taskId = current?.address.startsWith("task:") ? current.address.slice(5) : null;
  const live = taskId ? state.sessions.find((s) => s.id === taskId) : null;
  const auto = taskId ? (view?.auto ?? []).includes(taskId) : false;
  const { run } = useAction();

  useEffect(() => {
    if (current?.unread) api().inboxRead(current.address);
  }, [current?.address, current?.unread]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector(".scrim") || !threads.length) return;
      const index = Math.max(0, threads.findIndex((t) => t.address === current?.address));
      const key = e.key.toLowerCase();
      const waiting = messages.find((m) => m.state === "held");
      if (key === "j" || key === "k") {
        const next = threads[Math.min(threads.length - 1, Math.max(0, index + (key === "j" ? 1 : -1)))];
        setPicked(next.address);
        (listRef.current?.querySelector(`[data-key="${CSS.escape(next.address)}"]`) as HTMLElement | null)?.focus();
      } else if (key === "r") {
        document.getElementById("inbox-reply")?.focus();
      } else if (key === "d" && waiting) {
        run(api().act(`inbox:${waiting.id}`, "inboxApprove"));
      } else if (key === "x" && waiting) {
        run(api().act(`inbox:${waiting.id}`, "inboxDrop"));
      } else if (e.key === "Enter" && taskId && live) {
        go({ route: "task", taskId });
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [threads, current, messages, taskId, live, go, run]);

  const sub = "Your agents, your teammates and you. Nothing reaches an agent mid-turn, and nothing another agent or a teammate writes makes one act until you say so.";
  if (!view) return <div className="page"><div className="page-head"><h1>Inbox</h1></div><p className="muted">The inbox needs the local store, which could not open.</p></div>;
  return (
    <div className="needs-page">
      <section className="queue-col" aria-label="Threads">
        <div className="page-head">
          <h1>Inbox</h1>
          <span className="sub">{sub}</span>
        </div>
        <NewMessage state={state} onPick={setPicked} />
        <div className="q-list" role="listbox" aria-label="Threads" ref={listRef}>
          {threads.map((t) => (
            <button key={t.address} data-key={t.address} role="option" aria-selected={t === current} className="q-item" onClick={() => setPicked(t.address)}>
              <span className={`mark ${t.held ? "needs" : t.unread ? "working" : "idle"}`} aria-hidden="true" />
              <span className="grow" style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                <span className="t ellipsis">{t.name}</span>
                <span className="m ellipsis">{t.last ? `${t.last.from}: ${t.last.text}` : "No messages yet"}</span>
              </span>
              {t.held > 0 && <span className="badge" aria-label={`${t.held} waiting for you`}>{t.held}</span>}
              {t.unread > 0 && !t.held && <span className="count" aria-label={`${t.unread} unread`}>{t.unread}</span>}
            </button>
          ))}
          {!threads.length && <p className="hint" style={{ padding: "8px 6px" }}>No messages yet. Write to a task from its workspace (Message…), or to a teammate on the Team page.</p>}
        </div>
        <div className="keys" aria-label="Keys"><span>J K move</span><span>R write</span><span>D deliver</span><span>X drop</span><span>Enter open the task</span></div>
      </section>
      {current ? (
        <section className="decision" aria-label={`Thread with ${current.name}`}>
          <div className="row">
            <h2 className="grow ellipsis">{current.name}</h2>
            {live && <button className="btn small" onClick={() => go({ route: "task", taskId: live.id })}>Open the task</button>}
            {current.kind === "mate" && <Chip>teammate · sealed to them alone</Chip>}
          </div>
          {live && (
            <label className="check" title="Messages from teammates, and from their agents, always wait for you.">
              <input type="checkbox" checked={auto} disabled={live.use === "interactive"} onChange={(e) => run(api().inboxAuto(live.id, e.target.checked))} />
              <span>{live.use === "interactive" ? `${live.agentLabel} runs only when you drive it: other agents cannot write to it` : "Deliver messages from my own agents to this task without asking"}</span>
            </label>
          )}
          <div className="inbox-thread">
            {messages.map((m) => <Message key={m.id} m={m} />)}
            {!messages.length && <span className="muted">No messages yet.</span>}
          </div>
          {(live || current.address.startsWith("mate:")) && <Composer to={current.address} name={current.name} autoFocus={Boolean(address)} />}
        </section>
      ) : (
        <div className="empty"><span className="big">Nothing here yet.</span></div>
      )}
    </div>
  );
}

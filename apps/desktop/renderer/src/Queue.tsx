/** The "Then…" queue: next steps, each sent only after the tests pass. Editable in place. */
import { useEffect, useState } from "react";
import { api, type Session } from "./api";
import { Close, Down, Up } from "./icons";
import { useAction, useNow } from "./ui";
import { left, resetText } from "./pages/Limits";

function QueuedStep({ s, index, text }: { s: Session; index: number; text: string }) {
  const [value, setValue] = useState(text);
  const { run } = useAction();
  useEffect(() => setValue(text), [text]);
  const commit = () => {
    if (value.trim() && value.trim() !== text) run(api().editQueued(s.id, index, value));
    else setValue(text);
  };
  const last = index === s.queue.length - 1;
  return (
    <li className="queue-item">
      <span className="n" aria-hidden="true">{index + 1}</span>
      <input
        aria-label={`Step ${index + 1} after the tests pass`}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") {
            setValue(text);
            (e.target as HTMLInputElement).blur();
          }
        }}
      />
      {s.queue.length > 1 && (
        <>
          <button className="icon-btn" aria-label={`Move step ${index + 1} up`} disabled={index === 0} onClick={() => run(api().moveQueued(s.id, index, index - 1))}><Up /></button>
          <button className="icon-btn" aria-label={`Move step ${index + 1} down`} disabled={last} onClick={() => run(api().moveQueued(s.id, index, index + 1))}><Down /></button>
        </>
      )}
      <button className="icon-btn outlined" aria-label={`Remove step ${index + 1}`} onClick={() => run(api().dequeue(s.id, index))}><Close /></button>
    </li>
  );
}

/** The queue waits for the agent's usage limit (or the person's cap): until when, counting down, and Resume now. */
function LimitHold({ s }: { s: Session }) {
  const now = useNow(15_000);
  const { run, busy } = useAction();
  const held = s.held;
  const until = held?.until ?? null;
  // A time is shown only as what it is: the reset the agent named, or the app's own retry.
  const when = !until
    ? " · goes on when you resume it (no reset time from the agent)"
    : held?.retry
      ? ` · retrying at ${resetText(until, now)}${held.kind === "throttle" ? " (a short throttle; no reset time from the agent)" : " (it hit the limit again right after its reset)"}`
      : ` · goes on by itself at the reset ${s.agentLabel} named (${resetText(until, now)})`;
  const countdown = until ? left(until, now) : null;
  return (
    <div className="row wrap" style={{ gap: 8 }}>
      {/* Announced once when it changes; the countdown beside it is for the eye only. */}
      <span className="limit-paused grow">
        <span role="status">Waiting: {held?.reason}{when}</span>
        {until && <span aria-hidden="true">{countdown ? ` · in ${countdown}` : " · now"}</span>}
      </span>
      {held?.kind !== "cap" && (
        <button className="btn small" disabled={busy} title={`Everything waiting for ${s.agentLabel} goes on: every task, workflow step and factory station on it.`} onClick={() => run(api().limitsResume(s.agent))}>
          Resume {s.agentLabel} now
        </button>
      )}
    </div>
  );
}

export function QueueEditor({ s, label = true }: { s: Session; label?: boolean }) {
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState("");
  const { error, run } = useAction();
  const editable = !s.external;
  // An agent you drive takes each prompt from you, when it is free: no Then… line.
  if (s.use === "interactive") {
    return <span className="hint">{s.agentLabel} runs only when you drive it: send each prompt yourself, once it is free. The tests still run after every turn.</span>;
  }
  return (
    <div className="label" style={{ gap: 8 }}>
      {label && <span className="hint">Then… sent one at a time, only after the tests pass{s.held && !s.held.limit ? ` · held: ${s.held.reason}` : ""}</span>}
      {s.held?.limit && <LimitHold s={s} />}
      {(s.waitingForLimit?.length ?? 0) > 0 && (
        <span className="hint">
          {s.waitingForLimit!.length === 1 ? "A message you sent" : `${s.waitingForLimit!.length} messages you sent`} (such as CI's failure) {s.waitingForLimit!.length === 1 ? "waits" : "wait"} for the limit to reset, then {s.waitingForLimit!.length === 1 ? "goes" : "go"} first.
        </span>
      )}
      {s.queue.length > 0 && (
        <ol className="queue-list" aria-label="Then… steps">
          {s.queue.map((q, i) =>
            editable ? (
              <QueuedStep key={`${i}:${q}`} s={s} index={i} text={q} />
            ) : (
              <li key={`${i}:${q}`} className="queue-item"><span className="n">{i + 1}</span><span>{q}</span></li>
            ),
          )}
        </ol>
      )}
      {adding ? (
        <form
          className="row"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!text.trim()) return;
            const result = await run(api().enqueue(s.id, text));
            if (!("error" in result)) {
              setText("");
              setAdding(false);
            }
          }}
        >
          <input className="field grow" autoFocus aria-label="Next step, sent after the tests pass" placeholder="Then…" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setAdding(false)} />
          <button type="submit" className="btn" disabled={!text.trim()}>Add</button>
        </form>
      ) : (
        <div>
          <button className="btn" onClick={() => setAdding(true)}>+ Then…</button>
        </div>
      )}
      {error && <span className="error">{error}</span>}
    </div>
  );
}

/** The "Then…" queue: next steps, each sent only after the tests pass. Editable in place. */
import { useEffect, useState } from "react";
import { api, type Session } from "./api";
import { Close, Down, Up } from "./icons";
import { useAction, useNow } from "./ui";
import { left } from "./pages/Limits";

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
  const until = s.held?.until ?? null;
  return (
    <div className="row wrap" role="status" style={{ gap: 8 }}>
      <span className="limit-paused grow">
        Waiting: {s.held?.reason}
        {until ? (left(until, now) ? ` · goes on by itself in ${left(until, now)}` : " · going on now") : " · goes on when you resume it"}
      </span>
      {s.held?.kind !== "cap" && <button className="btn small" disabled={busy} onClick={() => run(api().limitsResume(s.agent))}>Resume now</button>}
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

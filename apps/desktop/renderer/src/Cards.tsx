/**
 * Cards in a task's thread: what its agent showed with show_ui, and the
 * forms it asks with.
 *
 * The page is sent a tree of the board's own components (the main process
 * read it from what the agent wrote: main/cards.mjs) and draws each one
 * here, from the classes the rest of the app uses. Text is drawn as text.
 * Nothing in a card is a control of the agent's making: a link opens only
 * after its full address is shown and confirmed, and the live components
 * (a task's tests, a helper's state, helpers side by side) are drawn from
 * the board's own state, with the board's own buttons.
 *
 * A card that cannot be drawn shows its one-line summary instead.
 */
import { Component, createContext, useContext, useEffect, useMemo, useState } from "react";
import { api, isError, type CardNode, type FormField, type FormSpec, type FormValue, type Session, type ThreadCard } from "./api";
import { useConfirm } from "./Confirm";
import { helperPhase } from "./Crew";
import { External } from "./icons";
import type { Navigate } from "./Shell";
import { AgentChip, Chip, useAction } from "./ui";

/** What the live components are drawn from: the task whose thread this is, and the board's tasks as they are now. */
export type CardScope = { taskId: string; sessions: Session[]; go: Navigate };
export const CardScopeContext = createContext<CardScope | null>(null);

type Node<T extends CardNode["t"]> = Extract<CardNode, { t: T }>;

const TONE = { info: { tone: "plain", word: "Note" }, ok: { tone: "pass", word: "Good" }, warn: { tone: "needs", word: "Careful" }, bad: { tone: "failed", word: "Problem" } } as const;

function LinkLine({ n }: { n: Node<"Link"> }) {
  const { run, error } = useAction();
  let host = "";
  try {
    host = new URL(n.url).host;
  } catch {
    // main refuses it too
  }
  return (
    <span className="row" style={{ flexWrap: "wrap" }}>
      <button type="button" className="link" title={n.url} onClick={() => run(api().cardOpenLink(n.url))}>{n.label}</button>
      <span className="hint">{host} · opens in your browser, after you confirm <External /></span>
      {error && <span className="error" role="alert">{error}</span>}
    </span>
  );
}

/** A task's tests as Sochen Board itself ran them: never the agent's own count. */
function TestsChip({ s, short = false }: { s: Session; short?: boolean }) {
  const v = s.verified;
  // `short`: where the heading above already says whose record this is.
  if (v?.verdict === "green" || v?.verdict === "red") return <Chip tone={v.verdict === "green" ? "pass" : "failed"}>{v.verdict === "green" ? "✓ " : ""}{v.counts ? `${v.counts.passed}/${v.counts.total} tests` : `tests ${v.verdict}`}{short ? "" : " · checked by Sochen Board"}</Chip>;
  if (v?.verdict === "unapproved") return <Chip>tests not run · needs your OK</Chip>;
  if (v) return <Chip>tests unclear · {v.reason}</Chip>;
  return <Chip>{s.status === "checking" ? "running the repo's tests…" : "no test run yet"}</Chip>;
}

/** Whether this thread's task may show that task: itself, or a helper it started. Main checked it when the card came; the page checks again. */
function visible(scope: CardScope | null, id: string, { helper = false } = {}): Session | null {
  const s = scope?.sessions.find((x) => x.id === id) ?? null;
  if (!s || !scope) return null;
  if (s.helperOf?.id === scope.taskId) return s;
  return !helper && s.id === scope.taskId ? s : null;
}

const Gone = ({ what }: { what: string }) => <span className="hint">{what} is not open any more.</span>;

/**
 * The board's own part inside an agent's card: a box of its own, headed Sochen Board. An agent's card has no
 * way to draw a box (a Section is a heading and its lines), and its text may not name the board (shared/genui.mjs),
 * so this chrome is the board's alone: what is in it was measured by the board, never written by the agent.
 */
const Measured = ({ what, children }: { what: string; children: React.ReactNode }) => (
  <div className="box" role="group" aria-label={`Sochen Board: ${what}`}>
    <span className="head">Sochen Board · {what}</span>
    {children}
  </div>
);

function TaskTests({ n }: { n: Node<"TaskTests"> }) {
  const scope = useContext(CardScopeContext);
  const s = visible(scope, n.task);
  if (!s) return <Gone what="That task" />;
  return (
    <Measured what={s.id === scope!.taskId ? "this task's tests, as it ran them" : `tests of ${s.name}, as it ran them`}>
      <span className="chips"><TestsChip s={s} short /></span>
    </Measured>
  );
}

function HelperStatus({ n }: { n: Node<"HelperStatus"> }) {
  const scope = useContext(CardScopeContext);
  const s = visible(scope, n.task, { helper: true });
  if (!s) return <Gone what="That helper" />;
  const p = helperPhase(s);
  return (
    <Measured what="a helper, as it is now">
      <div className="row" style={{ flexWrap: "wrap" }}>
        <button type="button" className="btn small" title={`Open ${s.name}`} onClick={() => scope!.go({ route: "task", taskId: s.id })}>
          <AgentChip label={s.agentLabel} /> <span className="ellipsis">{s.name}</span> <Chip tone={p.tone}>{p.text}</Chip>
        </button>
        {p.text === "working" && s.activity?.text && <span className="hint">{s.activity.text}</span>}
        {p.text === "done" && <TestsChip s={s} short />}
      </div>
    </Measured>
  );
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/**
 * Helpers side by side, from the board's own state: who, where it is, the board's own test verdict, what it
 * changed, its branch, and its agent's last words (marked as that). Where the board placed it itself (`board`:
 * FinishedHelpers), "Use this one" starts the merge of that helper's branch into this task, behind the same
 * confirmation as any merge. In an agent's card it only shows: no merge button sits among an agent's words.
 */
export function Compare({ tasks, parentId, board = false }: { tasks: string[]; parentId: string; board?: boolean }) {
  const scope = useContext(CardScopeContext);
  const confirm = useConfirm();
  const { run, error, busy } = useAction();
  const [used, setUsed] = useState<{ id: string; name: string; sha: string } | null>(null);
  const parent = scope?.sessions.find((x) => x.id === parentId) ?? null;
  const helpers = tasks.map((id) => scope?.sessions.find((x) => x.id === id && x.helperOf?.id === parentId) ?? null);
  const use = async (h: Session) => {
    try {
      const proof = await confirm({ action: "merge", id: h.id, into: parentId });
      if (!proof) return;
      const result = await run(api().merge(h.id, proof, { into: parentId }));
      if (!isError(result)) setUsed({ id: h.id, name: h.name, sha: result.sha });
    } catch (err) {
      run(Promise.resolve({ error: (err as Error).message }));
    }
  };
  const parentBusy = parent ? ["starting", "working", "blocked", "checking"].includes(parent.status) : true;
  return (
    <div className="label" role="group" aria-label="Helpers side by side">
      {board && <span className="hint">From Sochen Board's own record, tests as it ran them</span>}
      <div className="ftiles">
        {helpers.map((h, i) => {
          if (!h) return <div key={tasks[i]} className="card ftile">{used?.id === tasks[i] ? <span className="hint">"{used.name}" is merged into this task as {used.sha}. Its thread is closed.</span> : <Gone what="This helper" />}</div>;
          const p = helperPhase(h);
          const done = p.text === "done";
          return (
            <div key={h.id} className="card ftile" role="group" aria-label={h.name}>
              <span className="row"><AgentChip label={h.agentLabel} /><strong className="ellipsis" title={h.name}>{h.name}</strong></span>
              <span className="chips"><Chip tone={p.tone}>{p.text}</Chip><TestsChip s={h} short /></span>
              <span className="hint">{h.changes?.files ? `+${h.changes.added} −${h.changes.removed} · ${h.changes.files} file${h.changes.files === 1 ? "" : "s"} changed` : h.worktree ? "no files changed" : "shared this task's folder, read-only"}</span>
              {h.worktree && <span className="mono muted ellipsis" title={h.worktree.branch}>{h.worktree.branch}</span>}
              {h.lastReply && <span className="hint" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{h.agentLabel} says: {clip(h.lastReply, 320)}</span>}
              <span className="row" style={{ flexWrap: "wrap", marginTop: "auto", paddingTop: 4 }}>
                <button type="button" className="btn small" onClick={() => scope!.go({ route: "task", taskId: h.id })}>Open thread</button>
                {board && h.worktree && (
                  <button type="button" className="btn small" disabled={busy || !done || parentBusy} title={!done ? "Once this helper has finished" : parentBusy ? "Once this task's own turn has ended" : `Merge ${h.worktree.branch} into this task, after you confirm`} onClick={() => use(h)}>
                    Use this one
                  </button>
                )}
              </span>
            </div>
          );
        })}
      </div>
      {used ? (
        <span className="hint" role="status">Merged "{used.name}" into this task as {used.sha}. Its tests run again on what is there now.</span>
      ) : !board ? (
        <span className="hint">Once they finish, Sochen Board puts them side by side below this thread, where you can pick one.</span>
      ) : parent && !parent.worktree ? (
        // This task works in the person's own checkout: its helper's work goes there, as any merge does.
        <span className="hint">This task works in your checkout, so Use this one merges that helper's branch into your branch, as one commit, after your passkey or its typed name.</span>
      ) : (
        <span className="hint">Use this one merges that helper's branch into this task's branch, as one commit, after your passkey or its typed name. Your own branch does not change.</span>
      )}
      {error && <span className="error" role="alert">{error}</span>}
    </div>
  );
}

/**
 * In a task's own thread, once two or more of its helpers have finished: the board puts them side by side
 * itself, whether or not the agent asked for it, and this is the one place "Use this one" is offered. Nothing
 * here comes from an agent's card.
 */
export function FinishedHelpers() {
  const scope = useContext(CardScopeContext);
  const done = (scope?.sessions ?? []).filter((x) => x.helperOf?.id === scope!.taskId && helperPhase(x).text === "done");
  if (!scope || done.length < 2) return null;
  return (
    <Measured what={`${done.length} of this task's helpers have finished`}>
      <Compare tasks={done.slice(0, 4).map((x) => x.id)} parentId={scope.taskId} board />
    </Measured>
  );
}

/** Stats in a row share one grid; everything else is its own line. */
function Children({ nodes }: { nodes: CardNode[] }) {
  const out: React.ReactNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].t !== "Stat") {
      out.push(<NodeView key={i} n={nodes[i]} />);
      continue;
    }
    const from = i;
    const stats: Node<"Stat">[] = [];
    while (i < nodes.length && nodes[i].t === "Stat") stats.push(nodes[i++] as Node<"Stat">);
    i--;
    out.push(
      // The same tiles as elsewhere, in narrower columns: a thread is half a window wide.
      <div key={from} className="ftiles" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(132px, 1fr))" }}>
        {stats.map((st, k) => (
          <div key={k} className="card ftile">
            <span className="ftile-label">{st.label}</span>
            <span className="ftile-value" style={{ overflowWrap: "anywhere" }}>{st.value}</span>
            {st.note && <span className="hint">{st.note}</span>}
          </div>
        ))}
      </div>,
    );
  }
  return <>{out}</>;
}

const More = ({ n, what }: { n?: number; what: string }) => (n ? <span className="hint">and {n.toLocaleString()} more {what}, not shown</span> : null);

function NodeView({ n }: { n: CardNode }) {
  const scope = useContext(CardScopeContext);
  switch (n.t) {
    case "Section":
      return (
        <div className="label" role="group" aria-label={n.title}>
          <span className="hint">{n.title}</span>
          <Children nodes={n.children} />
        </div>
      );
    case "Text":
      return <span className="reply">{n.text}</span>;
    case "Stat":
      return <Children nodes={[n]} />;
    case "Table":
      return (
        <div style={{ overflowX: "auto" }}>
          <table className="ci-list">
            <thead><tr>{n.columns.map((c, i) => <th key={i} scope="col">{c}</th>)}</tr></thead>
            <tbody>{n.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j} style={{ overflowWrap: "anywhere" }}>{cell}</td>)}</tr>)}</tbody>
          </table>
          <More n={n.more} what="rows" />
        </div>
      );
    case "Steps":
      return (
        <ul className="plan">
          {n.items.map((s, i) => (
            <li key={i}>
              {s.status === "done" ? <span className="tick-ok" aria-label="done">✓</span> : <span className={`mark ${s.status === "doing" ? "working" : "idle"} tick-now`} role="img" aria-label={s.status === "doing" ? "under way" : "to do"} />}
              <span className={s.status === "todo" ? "muted" : undefined}>{s.text}</span>
            </li>
          ))}
          <More n={n.more} what="steps" />
        </ul>
      );
    case "Callout":
      return (
        <div className="row" style={{ alignItems: "flex-start" }}>
          <Chip tone={TONE[n.tone].tone}>{TONE[n.tone].word}</Chip>
          <span className="reply grow">{n.text}</span>
        </div>
      );
    case "Diff": {
      const added = n.files.reduce((a, f) => a + f.added, 0);
      const removed = n.files.reduce((a, f) => a + f.removed, 0);
      return (
        <div className="failing" aria-label="Changed files, by the agent's own count">
          <span className="muted" style={{ fontFamily: "var(--sans)" }}>Changed files, by the agent's own count · +{added} −{removed}</span>
          {n.files.map((f, i) => <span key={i} className="row"><span className="grow" style={{ overflowWrap: "anywhere" }}>{f.path}</span><span className="muted">+{f.added} −{f.removed}</span></span>)}
          <More n={n.more} what="files" />
        </div>
      );
    }
    case "Tests": {
      const count = (st: string) => n.items.filter((x) => x.status === st).length;
      return (
        <div className="failing" aria-label="Tests, by the agent's own account">
          <span className="muted" style={{ fontFamily: "var(--sans)" }}>Tests, by the agent's own account · {count("pass")} passed{count("fail") ? `, ${count("fail")} failed` : ""}{count("skip") ? `, ${count("skip")} skipped` : ""}</span>
          {n.items.map((x, i) => (
            <span key={i}>
              {x.status === "fail" ? <span className="x" aria-label="failed">✗</span> : <span className={x.status === "pass" ? "status-ok" : "muted"} style={{ marginRight: 8 }} aria-label={x.status === "pass" ? "passed" : "skipped"}>{x.status === "pass" ? "✓" : "–"}</span>}
              {x.name}{x.note ? <span className="muted"> · {x.note}</span> : null}
            </span>
          ))}
          <More n={n.more} what="tests" />
        </div>
      );
    }
    case "Code":
      return <pre className="terminal" style={{ minHeight: 0, overflowX: "auto" }} aria-label={n.lang ? `Code, ${n.lang}` : "Code"}>{n.text}</pre>;
    case "Link":
      return <LinkLine n={n} />;
    case "TaskTests":
      return <TaskTests n={n} />;
    case "HelperStatus":
      return <HelperStatus n={n} />;
    case "Compare":
      return scope ? <Measured what="helpers side by side, from its own record"><Compare tasks={n.tasks} parentId={scope.taskId} /></Measured> : null;
    default:
      // A component this page does not know (an older page, a newer main): nothing of it is drawn.
      return null;
  }
}

/** Drawing a card must never take the thread down with it: on any error, its summary line. */
class Fallback extends Component<{ summary: React.ReactNode; children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.summary : this.props.children;
  }
}

// ── Forms ────────────────────────────────────────────────────────────

type Values = Record<string, FormValue>;

function FieldInput({ f, value, set, id }: { f: FormField; value: FormValue; set: (v: FormValue) => void; id: string }) {
  if (f.type === "text") {
    return f.long ? (
      <textarea id={id} className="field" rows={3} maxLength={f.max} value={(value as string) ?? ""} onChange={(e) => set(e.target.value)} />
    ) : (
      <input id={id} className="field" maxLength={f.max} value={(value as string) ?? ""} onChange={(e) => set(e.target.value)} />
    );
  }
  if (f.type === "number") return <input id={id} className="field" type="number" inputMode="decimal" min={f.min} max={f.max} step={f.whole ? 1 : "any"} style={{ maxWidth: 200 }} value={value === null || value === undefined ? "" : String(value)} onChange={(e) => set(e.target.value)} />;
  if (f.type === "date") return <input id={id} className="field" type="date" min={f.min} max={f.max} style={{ maxWidth: 200 }} value={(value as string) ?? ""} onChange={(e) => set(e.target.value)} />;
  if (f.multi) {
    const picked = Array.isArray(value) ? value : [];
    return (
      <div className="radios" role="group" aria-labelledby={`${id}-label`}>
        {f.options.map((o) => (
          <label key={o} className="check">
            <input type="checkbox" checked={picked.includes(o)} disabled={!picked.includes(o) && f.max !== undefined && picked.length >= f.max} onChange={(e) => set(e.target.checked ? [...picked, o] : picked.filter((x) => x !== o))} />
            {o}
          </label>
        ))}
      </div>
    );
  }
  return (
    <div className="radios" role="radiogroup" aria-labelledby={`${id}-label`}>
      {f.options.map((o) => (
        <label key={o}>
          <input type="radio" name={id} checked={value === o} onChange={() => set(o)} />
          {o}
        </label>
      ))}
    </div>
  );
}

const rule = (f: FormField) => {
  const bits: string[] = [];
  if (!f.required) bits.push("optional");
  if (f.type === "number" && (f.min !== undefined || f.max !== undefined)) bits.push(f.min !== undefined && f.max !== undefined ? `${f.min} to ${f.max}` : f.min !== undefined ? `${f.min} or more` : `${f.max} or less`);
  if (f.type === "number" && f.whole) bits.push("a whole number");
  if (f.type === "choice" && f.multi) bits.push(f.max ? `pick up to ${f.max}` : "pick any");
  return bits.join(" · ");
};

/**
 * A question's fields. What is sent is the values, by field name; the main process checks them against the form it
 * kept with the question, and they go to the agent as your message. `messageId` is the question's id in the inbox.
 */
export function QuestionForm({ form, messageId, agent, note = true, onSent }: { form: FormSpec; messageId: string; agent: string; note?: boolean; onSent?: () => void }) {
  const [values, setValues] = useState<Values>({});
  const { run, error, busy } = useAction();
  useEffect(() => setValues({}), [messageId]);
  const missing = useMemo(() => form.fields.filter((f) => f.required && (values[f.name] === undefined || values[f.name] === null || values[f.name] === "" || (Array.isArray(values[f.name]) && !(values[f.name] as string[]).length))), [form, values]);
  return (
    <form
      className="label"
      aria-label="Your answer"
      onSubmit={async (e) => {
        e.preventDefault();
        if (missing.length) return;
        const result = await run(api().act(`inbox:${messageId}`, "inboxForm", { values }));
        if (!isError(result)) onSent?.();
      }}
    >
      {form.fields.map((f) => {
        const id = `q-${messageId}-${f.name}`;
        return (
          <div key={f.name} className="label">
            <label id={`${id}-label`} htmlFor={f.type === "choice" ? undefined : id}>{f.label}{rule(f) && <span className="hint"> · {rule(f)}</span>}</label>
            <FieldInput f={f} id={id} value={values[f.name] ?? null} set={(v) => setValues((old) => ({ ...old, [f.name]: v }))} />
          </div>
        );
      })}
      <div className="decide-row">
        <button type="submit" className="btn" disabled={busy || missing.length > 0}>Send answer</button>
        {note && <span className="acting">Goes to {agent} as your message, after its turn ends. It approves nothing.</span>}
      </div>
      {error && <span className="error" role="alert">{error}</span>}
    </form>
  );
}

// ── A card in the thread ─────────────────────────────────────────────

export function CardBlock({ card, agent }: { card: ThreadCard; agent: string }) {
  if (card.kind === "form") {
    return (
      <div className="box" role="group" aria-label={`${agent} asks you`}>
        <span className="head">{agent} asks you · also in Needs you</span>
        <span className="reply">{card.text}</span>
        <Fallback summary={<span className="hint">Answer it in Needs you.</span>}>
          <QuestionForm form={card.form} messageId={card.message} agent={agent} />
        </Fallback>
      </div>
    );
  }
  if (card.kind === "answer") {
    return (
      <div className="box" role="group" aria-label="Your answer">
        <span className="head">{card.dropped ? `You dismissed this question from ${agent}` : `You answered ${agent}`}</span>
        <span className="muted" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{card.text}</span>
        {card.rows.length > 0 && (
          <dl className="details-dl">
            {card.rows.map((r, i) => <div key={i}><dt>{r.label}</dt><dd style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{r.value || <span className="muted">left empty</span>}</dd></div>)}
          </dl>
        )}
      </div>
    );
  }
  const summary = (
    <div className="box" role="group" aria-label={`Card from ${agent}`}>
      <span className="head">From {agent} · its card could not be drawn, so this is its summary</span>
      <span className="reply">{card.text}</span>
    </div>
  );
  if (!card.root || card.root.t !== "Card") return summary;
  return (
    <Fallback summary={summary}>
      <div className="box" role="group" aria-label={`Card from ${agent}: ${card.root.title}`}>
        <span className="head">Card from {agent} · its own words and figures; a box headed Sochen Board is the board's own</span>
        <strong style={{ overflowWrap: "anywhere" }}>{card.root.title}</strong>
        <Children nodes={card.root.children} />
      </div>
    </Fallback>
  );
}

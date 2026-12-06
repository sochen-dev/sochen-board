/**
 * Slack threads in a task. When a prompt or a reply holds a Slack thread
 * link, "Attach this thread" reads it and shows what is in it before
 * anything goes anywhere: the channel, whether another organisation shares
 * it, and each message with its author, their kind and a tick. Bots, apps,
 * guests and people from other organisations start unticked. The text of the
 * thread stays in the main process; the page holds only the id of the
 * confirmed attach, and it goes to the agent with the prompt the person sends.
 *
 * After the task ends, "Post result to the thread" shows the fixed line the
 * board would post (the status, the test counts, a push or pull request
 * link), and the agent's own summary can be posted only from a click on a
 * preview of exactly that text.
 */
import { useEffect, useState } from "react";
import { api, isError, type SlackKind, type SlackPreview, type SlackTask } from "./api";
import { Close } from "./icons";
import { Chip, useAction } from "./ui";

/** The first Slack thread link in some text, as typed. The main process parses it strictly before reading anything. */
export const slackLinkIn = (text: string): string | null => /https:\/\/[A-Za-z0-9-]+\.slack\.com\/archives\/[A-Za-z0-9]+\/p\d+[^\s<>|)"']*/.exec(text)?.[0] ?? null;

const KIND: Record<SlackKind, string> = {
  member: "workspace member",
  guest: "guest",
  external: "external, another organisation",
  bot: "bot or app",
  unknown: "unknown author",
};

export type Attached = { id: string; count: number };

/**
 * Offers "Attach this thread" while the text holds a link; shows the preview
 * on click; and, once confirmed, a chip for what is attached. `disabled`:
 * the agent is busy, so a thread cannot be held to asking for its turn yet.
 */
export function AttachThread({ text, attached, onAttach, onDetach, disabled = false }: { text: string; attached: Attached | null; onAttach: (a: Attached) => void; onDetach: () => void; disabled?: boolean }) {
  const link = slackLinkIn(text);
  const [preview, setPreview] = useState<SlackPreview | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const { error, busy, run } = useAction();

  if (attached) {
    return (
      <div className="row wrap">
        <span className="chip">
          Slack thread attached · {attached.count} message{attached.count === 1 ? "" : "s"}
          <button type="button" className="icon-btn" style={{ width: 18, height: 18 }} aria-label="Remove the Slack thread" onClick={onDetach}><Close size={8} /></button>
        </span>
        <span className="hint">Goes to the agent with your prompt, which then asks before it edits.</span>
      </div>
    );
  }
  if (!link && !preview) return null;

  const open = async () => {
    if (!link) return;
    const r = await run(api().slackPreview(link));
    if (isError(r)) return;
    setPreview(r.preview);
    setTicked(new Set(r.preview.messages.filter((m) => m.tick).map((m) => m.ts)));
  };
  const confirm = async () => {
    if (!preview) return;
    const r = await run(api().slackConfirm(preview.id, [...ticked]));
    if (isError(r)) return;
    setPreview(null);
    onAttach({ id: r.attachId, count: r.count });
  };

  if (!preview) {
    return (
      <div className="row wrap">
        <button type="button" className="btn" disabled={busy || disabled} onClick={open}>{busy ? "Reading the thread…" : "Attach this thread"}</button>
        <span className="hint">{disabled ? "Wait for the agent to finish; a thread is attached only to a turn that asks before it edits." : "Shows the thread and who wrote it first; nothing is sent until you tick and confirm."}</span>
        {error && <span className="error" role="alert">{error}</span>}
      </div>
    );
  }

  const { channel } = preview;
  return (
    <div className="card card-pad label" style={{ gap: 10 }} role="dialog" aria-label="Attach a Slack thread">
      <div className="row wrap">
        <b className="grow" style={{ color: "var(--ink)" }}>Slack thread{channel.name ? ` · #${channel.name}` : ""}</b>
        {channel.shared === true && <Chip tone="needs">Shared with another organisation</Chip>}
        {channel.shared === null && <Chip>Sharing not checked</Chip>}
        <Chip>{preview.messages.length} message{preview.messages.length === 1 ? "" : "s"}{preview.truncated ? ", the rest cut" : ""}</Chip>
        <button type="button" className="icon-btn" aria-label="Close" onClick={() => setPreview(null)}><Close /></button>
      </div>
      {channel.shared === null && <span className="hint">Add channels:read and groups:read to the Slack app to see the channel's name and whether it is shared.</span>}
      <span className="hint">This thread holds other people's words, and what you tick goes to your agent's vendor. Bots, apps, guests and people from other organisations start unticked.</span>
      <ul className="from-list" aria-label="Messages" style={{ maxHeight: 300 }}>
        {preview.messages.map((m) => (
          <li key={m.ts}>
            <label className="check" style={{ alignItems: "flex-start", padding: "8px 10px", width: "100%", boxSizing: "border-box" }}>
              <input
                type="checkbox"
                checked={ticked.has(m.ts)}
                aria-label={`${m.name}, ${KIND[m.kind]}`}
                onChange={(e) => {
                  const next = new Set(ticked);
                  if (e.target.checked) next.add(m.ts);
                  else next.delete(m.ts);
                  setTicked(next);
                }}
              />
              <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                <span className="row wrap" style={{ gap: 6 }}>
                  <b style={{ color: "var(--ink)" }}>{m.name}</b>
                  <Chip tone={m.kind === "member" ? "plain" : "needs"}>{KIND[m.kind]}</Chip>
                  {m.files.length > 0 && <span className="hint">files, names only: {m.files.join(", ")}</span>}
                </span>
                <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{m.text.length > 400 ? `${m.text.slice(0, 400)}…` : m.text}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      <div className="row">
        <button type="button" className="btn primary" disabled={busy || !ticked.size} onClick={confirm}>Attach {ticked.size} message{ticked.size === 1 ? "" : "s"}</button>
        <button type="button" className="btn" onClick={() => setPreview(null)}>Cancel</button>
        {error && <span className="error" role="alert">{error}</span>}
      </div>
    </div>
  );
}

/** The post back, for a task with an attached thread: the fixed line, on a click; the tick for doing it on its own; the agent's summary, previewed. */
export function SlackPostBack({ id, status, doneAt }: { id: string; status: string; doneAt: string | null }) {
  const [info, setInfo] = useState<SlackTask | null>(null);
  const [posted, setPosted] = useState<string | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const { error, busy, run } = useAction();

  const load = async () => {
    const r = await api().slackTask(id);
    if (!isError(r)) setInfo(r.slack);
  };
  useEffect(() => {
    setPosted(null);
    setSummary(null);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, status, doneAt]);

  if (!info?.attached) return null;
  const where = info.channel ? `#${info.channel}` : "a channel";
  return (
    <div className="box" aria-label="Slack thread">
      <span className="head row wrap" style={{ gap: 6 }}>
        <span>Slack thread · {where} · {info.count} message{info.count === 1 ? "" : "s"} attached</span>
        {info.shared === true && <Chip tone="needs">Shared with another organisation</Chip>}
        {info.shared === null && <Chip>Sharing not checked</Chip>}
      </span>
      {info.result ? (
        <>
          <span>This line, and nothing the agent wrote, would be posted in that thread (links do not unfurl):</span>
          <code className="mono" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{info.result.text}</code>
          <div className="row wrap">
            <button type="button" className="btn" disabled={busy || Boolean(posted)} onClick={async () => { const r = await run(api().slackPostResult(id)); if (!isError(r)) setPosted(r.text); }}>
              {posted ? "Posted to the thread" : "Post result to the thread"}
            </button>
            <button type="button" className="btn" aria-expanded={summary !== null} onClick={() => setSummary(summary === null ? (info.summary ?? "") : null)}>The agent's summary…</button>
          </div>
        </>
      ) : (
        <span className="hint">When the task finishes you can post its result to that thread.</span>
      )}
      {summary !== null && (
        <div className="label">
          <span className="hint">The agent's own words. Edit them if you like: exactly this text is posted to the thread, only when you click.</span>
          <textarea className="field" rows={4} value={summary} onChange={(e) => setSummary(e.target.value)} aria-label="The agent's summary to post" />
          <div className="row">
            <button type="button" className="btn" disabled={busy || !summary.trim()} onClick={async () => { const r = await run(api().slackPostSummary(id, summary)); if (!isError(r)) setSummary(null); }}>Post this text</button>
          </div>
        </div>
      )}
      <label className="check" title={info.autoAllowed ? undefined : "Only for a channel that is not shared with another organisation"}>
        <input
          type="checkbox"
          checked={Boolean(info.auto)}
          disabled={busy || !info.autoAllowed}
          onChange={async (e) => { const r = await run(api().slackAuto(id, e.target.checked)); if (!isError(r)) load(); }}
        />
        Post the result back automatically <span className="muted">· the fixed line above, when a turn ends</span>
      </label>
      {error && <span className="error" role="alert">{error}</span>}
    </div>
  );
}

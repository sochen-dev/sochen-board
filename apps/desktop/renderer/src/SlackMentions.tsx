/**
 * @Sochen in Slack, on the board's side.
 *
 *   SlackStart      Needs you: "Start a task from Slack?" The thread as the
 *                   S1 preview shows it (authors, kinds, ticks, a note on
 *                   a channel shared with another organisation), a repo and
 *                   an agent, and the first prompt, written by you. Nothing
 *                   starts until you click Start. Claude Code asks before
 *                   it edits; any other agent is read-only.
 *   SlackListener   Settings: the app-level token, the switch that makes
 *                   the board listen, the warning when another board is
 *                   connected to the same Slack app, and your own Slack
 *                   user id (confirmed with a code the bot sends you).
 *   SlackStatusBox  A task's switch for its one edited status message.
 */
import { useEffect, useState } from "react";
import { api, isError, type SlackApp, type SlackKind, type SlackOffer, type SlackStatusView } from "./api";
import type { Navigate } from "./Shell";
import { Chip, useAction } from "./ui";

const KIND: Record<SlackKind, string> = {
  member: "workspace member",
  guest: "guest",
  external: "external, another organisation",
  bot: "bot or app",
  unknown: "unknown author",
};

/** Asks the main process, once per held Slack message, to look at it in Slack and say if it was edited since it came in. */
export function useSlackCheck(messageId: string | null) {
  useEffect(() => {
    if (messageId) void api().slackCheck(messageId);
  }, [messageId]);
}

const modeWord = (perm: string) => (perm === "ask" ? "Asks before it edits" : perm === "read-only" ? "Read-only" : perm);

export function SlackStart({ id, go, acceptRef }: { id: string; go: Navigate; acceptRef?: React.RefObject<HTMLButtonElement | null> }) {
  const [offer, setOffer] = useState<SlackOffer | null>(null);
  const [repo, setRepo] = useState("");
  const [agent, setAgent] = useState("");
  const [permission, setPermission] = useState("");
  const [prompt, setPrompt] = useState("");
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const { run, error, busy, setError } = useAction();
  useEffect(() => {
    setOffer(null);
    setPrompt("");
    api().slackOffer(id).then((r) => {
      if (isError(r)) return setError(r.error);
      setOffer(r);
      setRepo(r.repos[0]?.path ?? "");
      const first = r.agents.find((a) => a.id === r.defaultAgent) ?? r.agents[0];
      setAgent(first?.id ?? "");
      setPermission(first?.permissions[0] ?? "");
      setTicked(new Set(r.offer.thread.messages.filter((m) => m.tick).map((m) => m.ts)));
    });
  }, [id, setError]);
  if (!offer) return error ? <span className="error" role="alert">{error}</span> : <span className="muted">Reading the thread…</span>;
  const { thread } = offer.offer;
  const picked = offer.agents.find((a) => a.id === agent);
  const start = async () => {
    const r = await run(api().slackOfferStart({ id, repo, agent, prompt, permission: permission || null, ticked: [...ticked] }));
    if (!isError(r)) go({ route: "task", taskId: r.taskId });
  };
  return (
    <form className="label" style={{ gap: 10 }} onSubmit={(e) => { e.preventDefault(); void start(); }} aria-label="Start a task from Slack">
      <div className="chips">
        {thread.channel.shared === true && <Chip tone="needs">Shared with another organisation</Chip>}
        {thread.channel.shared === null && <Chip>Sharing not checked</Chip>}
        {thread.truncated && <Chip>the rest of the thread is cut</Chip>}
      </div>
      <span className="hint">This thread holds other people's words, and what you tick goes to your agent's vendor. Bots, apps, guests and people from other organisations start unticked.</span>
      <ul className="from-list" aria-label="Messages" style={{ maxHeight: 260 }}>
        {thread.messages.map((m) => (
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
                  {m.ts === offer.offer.mentionTs && <Chip>mentioned the app</Chip>}
                </span>
                <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{m.text.length > 400 ? `${m.text.slice(0, 400)}…` : m.text}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      <div className="row">
        <label className="label grow">
          <span className="hint">Repo</span>
          <select className="field" aria-label="Repo" value={repo} onChange={(e) => setRepo(e.target.value)}>
            {offer.repos.map((r) => <option key={r.path} value={r.path}>{r.name}</option>)}
          </select>
        </label>
        <label className="label grow">
          <span className="hint">Agent</span>
          <select className="field" aria-label="Agent" value={agent} onChange={(e) => { setAgent(e.target.value); setPermission(offer.agents.find((a) => a.id === e.target.value)?.permissions[0] ?? ""); }}>
            {offer.agents.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
          </select>
        </label>
        <label className="label">
          <span className="hint">Mode</span>
          <select className="field" aria-label="Mode" value={permission} onChange={(e) => setPermission(e.target.value)}>
            {(picked?.permissions ?? []).map((p) => <option key={p} value={p}>{modeWord(p)}</option>)}
          </select>
        </label>
      </div>
      <span className="hint">{agent === "claude" ? "Claude Code asks before it edits for the turn that carries the thread." : "Only Claude Code can be held to asking for a turn, so a task from Slack for any other agent is read-only."}</span>
      {!offer.repos.length && <span className="hint">Add a repo in Repos first.</span>}
      {!offer.agents.length && <span className="hint">No agent of yours can be started from Slack: it needs Claude Code, or an agent with a read-only mode.</span>}
      <label className="label">
        <span className="hint">What the agent should do, in your words. The Slack messages go below it, fenced as theirs.</span>
        <textarea className="field prompt-edit" rows={5} aria-label="Prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      </label>
      <div className="decide-row">
        <button ref={acceptRef} type="submit" className="btn primary" style={{ height: 34 }} disabled={busy || !repo || !agent || !prompt.trim() || !ticked.size}>Start{picked ? ` · ${picked.label}` : ""}<kbd>A</kbd></button>
        <button type="button" className="btn" style={{ height: 34 }} disabled={busy} onClick={() => run(api().act(`slack:${id}`, "slackDismiss"))}>Dismiss<kbd>D</kbd></button>
        <span className="acting">A new task in its own worktree, bound to this thread. You start it.</span>
      </div>
      {error && <span className="error" role="alert">{error}</span>}
    </form>
  );
}

/** Settings: listen for @mentions, with the app-level token, one listener per Slack app. */
export function SlackListener() {
  const [app, setApp] = useState<SlackApp | null>(null);
  const [token, setToken] = useState("");
  const [userId, setUserId] = useState("");
  const [code, setCode] = useState("");
  const { run, error, busy } = useAction();
  const load = () => api().slackApp().then((r) => !isError(r) && setApp(r.app));
  useEffect(() => {
    void load();
    const t = window.setInterval(load, 4000);
    return () => window.clearInterval(t);
  }, []);
  if (!app) return null;
  const apply = async (p: ReturnType<ReturnType<typeof api>["slackAppListen"]>) => {
    const r = await run(p);
    if (!isError(r)) setApp(r.app);
    return r;
  };
  const { socket } = app;
  return (
    <div className="box" aria-label="Slack mentions">
      <span className="head">@Sochen in Slack</span>
      <span>Mention the app in a thread and it shows in Needs you. Nothing starts and nothing reaches an agent without your click. The board must be open: mentions from while it was closed are not replayed.</span>
      {!app.bot && <span className="hint">Connect Slack above with a bot token (xoxb-) first.</span>}
      {!app.keyring.ok && <span className="error" role="alert">{app.keyring.reason}</span>}
      <form className="row wrap" onSubmit={async (e) => { e.preventDefault(); if (token.trim() && !isError(await apply(api().slackAppToken(token)))) setToken(""); }}>
        <input className="field grow" type="password" autoComplete="off" spellCheck={false} aria-label="App-level token" placeholder={app.hasToken ? "App-level token saved; paste another to replace it" : "App-level token, xapp-…"} value={token} onChange={(e) => setToken(e.target.value)} />
        <button type="submit" className="btn" disabled={busy || !token.trim() || !app.keyring.ok}>{app.hasToken ? "Replace" : "Save"}</button>
        {app.hasToken && <button type="button" className="btn" disabled={busy} onClick={() => apply(api().slackAppRemove())}>Remove</button>}
      </form>
      <label className="check">
        <input type="checkbox" checked={app.listen} disabled={busy || !app.hasToken || !app.bot} onChange={(e) => apply(api().slackAppListen(e.target.checked))} />
        Listen for @mentions <span className="muted">· {socket.status === "connected" ? "connected" : socket.status === "connecting" ? "connecting…" : socket.status === "refused" ? "not listening" : socket.status === "error" ? "reconnecting…" : "off"}</span>
      </label>
      {socket.status === "refused" && socket.reason && <span className="error" role="alert">{socket.reason}</span>}
      {socket.status === "error" && socket.reason && <span className="hint">{socket.reason}</span>}
      <details>
        <summary className="muted" style={{ cursor: "pointer" }}>Your Slack user id, for "waiting on you" in status messages</summary>
        <div className="label" style={{ gap: 8, marginTop: 8 }}>
          {app.link.userId ? (
            <span className="row wrap">Linked to <span className="mono">{app.link.userId}</span><button type="button" className="btn small" disabled={busy} onClick={async () => { await run(api().slackLinkClear()); void load(); }}>Unlink</button></span>
          ) : (
            <span className="hint">The bot sends a short code to the Slack user id you name (Slack: your profile, ⋮, Copy member ID); type it here. The id is used only to write "waiting on" you in a status message.</span>
          )}
          <form className="row wrap" onSubmit={async (e) => { e.preventDefault(); await run(api().slackLinkBegin(userId.trim())); void load(); }}>
            <input className="field" aria-label="Your Slack user id" placeholder="U0123ABCD" value={userId} onChange={(e) => setUserId(e.target.value)} />
            <button type="submit" className="btn" disabled={busy || !userId.trim() || !app.hasToken}>Send me a code</button>
          </form>
          {app.link.pending && (
            <form className="row wrap" onSubmit={async (e) => { e.preventDefault(); const r = await run(api().slackLinkConfirm(code)); if (!isError(r)) setCode(""); void load(); }}>
              <input className="field" aria-label="The code from Slack" placeholder="The code" value={code} onChange={(e) => setCode(e.target.value)} />
              <button type="submit" className="btn" disabled={busy || !code.trim()}>Link</button>
            </form>
          )}
        </div>
      </details>
      {error && <span className="error" role="alert">{error}</span>}
    </div>
  );
}

/** A task's one status message in its Slack thread: off until switched on here, and never in a shared channel. */
export function SlackStatusBox({ id }: { id: string }) {
  const [view, setView] = useState<SlackStatusView | null>(null);
  const { run, error, busy } = useAction();
  const load = () => api().slackStatus(id).then((r) => !isError(r) && setView(r.status));
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  if (!view?.attached) return null;
  return (
    <div className="box" aria-label="Slack status message">
      <label className="check" title={view.allowed ? undefined : "Only for a channel that is not shared with another organisation"}>
        <input type="checkbox" checked={Boolean(view.on)} disabled={busy || !view.allowed} onChange={async (e) => { const r = await run(api().slackStatusSet(id, e.target.checked)); if (!isError(r)) void load(); }} />
        Keep one status message in the thread <span className="muted">· working, waiting, done; steps, test counts, the pull request. Edited in place, never the agent's words.</span>
      </label>
      {!view.allowed && <span className="hint">This channel is shared with another organisation, or could not be checked, so no status message is kept here.</span>}
      {error && <span className="error" role="alert">{error}</span>}
    </div>
  );
}

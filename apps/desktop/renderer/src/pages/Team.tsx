/**
 * Team: make one or join one with a code, see who is in it, invite,
 * remove, leave; teammates' requests and what came back; and asking a
 * teammate to run something with their own agent. What each repo shares
 * is chosen in Settings, which shows exactly what your team sees.
 */
import { useState } from "react";
import { ago, api, clock, isError, type AppState, type TeamRequest, type TeamView, type Teammate } from "../api";
import type { Navigate } from "../Shell";
import { AgentChip, Chip, CopyLine, useAction } from "../ui";

const STATE_WORDS: Record<TeamRequest["state"], string> = {
  waiting: "waiting for an answer",
  accepted: "accepted",
  declined: "declined",
  done: "came back",
  sent: "sent back",
  kept: "kept here",
};

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="label">
      <span>{label}</span>
      {children}
      {hint && <span className="hint">{hint}</span>}
    </label>
  );
}

function RelaySees() {
  return (
    <div className="card card-pad label" style={{ color: "var(--ink)" }}>
      <h2>What the relay sees</h2>
      <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 6 }}>
        <li>A random team id, each member's public keys, and when and how much each sends.</li>
        <li>Not names, tasks, files, prompts or code: everything is encrypted on your computer with a team key the relay never gets.</li>
        <li>Reviews, handoffs and messages for one teammate are sealed to that teammate's own key: the others cannot read them either.</li>
        <li>Run your own: <code className="mono">node apps/sync/src/main.mjs</code>, or its Dockerfile, on any machine your team can reach.</li>
      </ul>
    </div>
  );
}

/** In a team from 0.1.0: who still has to update before the team turns post-quantum. */
function pqLine(t: NonNullable<TeamView["team"]>): string {
  const n = `${t.needUpdate} member${t.needUpdate === 1 ? "" : "s"}`;
  if (t.version === 2) {
    if (t.needUpdate > 0) return `Post-quantum, but ${n} here ${t.needUpdate === 1 ? "has" : "have"} no post-quantum keys and cannot read the team until they update.`;
    return "Post-quantum: team keys and messages use ML-KEM-768 with X25519, and ML-DSA-65 with Ed25519.";
  }
  if (t.needUpdate > 0) return `${n} ${t.needUpdate === 1 ? "needs" : "need"} to update for post-quantum protection.`;
  return "Everyone has updated: switching to post-quantum protection.";
}

function PqNotice({ view }: { view: TeamView }) {
  const t = view.team!;
  if (t.version === 2 && t.needUpdate === 0) return null;
  return (
    <div className="box" role="status" style={{ marginBottom: 12 }}>
      <span>
        {pqLine(t)}{" "}
        {t.version === 1 && t.needUpdate > 0 && "They need Sochen Board 0.1.1 or later. Until then this team's keys and broadcasts stay classical (X25519, Ed25519); messages between members who have updated are post-quantum already."}
        {t.version === 2 && "They need Sochen Board 0.1.1 or later; the team's owner can also remove them."}
      </span>
    </div>
  );
}

/** Something the app has to tell you about the team: you were removed, or this computer missed a key change. */
function Notice({ view }: { view: TeamView }) {
  if (!view.notice) return null;
  return (
    <div className="box" role="status" style={{ marginBottom: 12 }}>
      <span>{view.notice}</span>
      <span><button className="btn small" onClick={() => api().teamClearNotice()}>OK</button></span>
    </div>
  );
}

function NoTeam({ view, user }: { view: TeamView; user: string }) {
  const [name, setName] = useState(view.name ?? user);
  const [teamName, setTeamName] = useState("");
  const [server, setServer] = useState("");
  const [code, setCode] = useState("");
  const make = useAction();
  const join = useAction();
  const plain = useAction();
  const blocked = !view.available.ok;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Team</h1>
        <span className="sub">See teammates' tasks next to yours, and ask each other for reviews. Each of you runs your own agents, on your own plan.</span>
      </div>
      <Notice view={view} />
      {blocked && <p className="error" role="alert">{view.available.reason}</p>}
      {blocked && view.available.fallback && (
        <div className="box" style={{ marginBottom: 12 }}>
          <span>You can keep them with a fixed key instead. Anyone who can read your files could then read your team keys and what teammates share, and your integration tokens, which use the same choice. Installing a keyring is safer.</span>
          <span className="row">
            <button className="btn" onClick={() => plain.run(api().teamUsePlainVault())}>Use a fixed key on this computer</button>
            {plain.error && <span className="error">{plain.error}</span>}
          </span>
        </div>
      )}
      {view.available.weak && <p className="hint">{view.available.reason}</p>}
      <div style={{ display: "flex", gap: 24, alignItems: "flex-start" }}>
        <div className="grow" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 16 }}>
          <form
            className="card card-pad"
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
            onSubmit={(e) => {
              e.preventDefault();
              make.run(api().teamCreate({ server, teamName, name }));
            }}
          >
            <h2>Make a team</h2>
            <Field label="Your name" hint="What teammates see next to your tasks."><input className="field" value={name} onChange={(e) => setName(e.target.value)} /></Field>
            <Field label="Team name"><input className="field" value={teamName} placeholder="Payments" onChange={(e) => setTeamName(e.target.value)} /></Field>
            <Field label="Relay address" hint="A relay you or your team run. It only passes on encrypted messages.">
              <input className="field mono" value={server} placeholder="https://relay.example.org" onChange={(e) => setServer(e.target.value)} />
            </Field>
            <div className="row">
              <button className="btn primary" type="submit" disabled={blocked || make.busy || !server.trim() || !name.trim()}>Make the team</button>
              {make.error && <span className="error">{make.error}</span>}
            </div>
          </form>
          <form
            className="card card-pad"
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
            onSubmit={(e) => {
              e.preventDefault();
              join.run(api().teamJoin({ code, name }));
            }}
          >
            <h2>Join with a code</h2>
            <Field label="Your name"><input className="field" value={name} onChange={(e) => setName(e.target.value)} /></Field>
            <Field label="Code" hint="A teammate makes one in Team. It works once.">
              <textarea className="field mono" rows={4} value={code} placeholder="sochen-team-2.…" onChange={(e) => setCode(e.target.value)} />
            </Field>
            <div className="row">
              <button className="btn primary" type="submit" disabled={blocked || join.busy || !code.trim() || !name.trim()}>Join</button>
              {join.error && <span className="error">{join.error}</span>}
            </div>
          </form>
        </div>
        <aside className="aside">
          <RelaySees />
        </aside>
      </div>
    </div>
  );
}

function Members({ view, go }: { view: TeamView; go: Navigate }) {
  const t = view.team!;
  const [removing, setRemoving] = useState<string | null>(null);
  const { run, error, busy } = useAction();
  return (
    <section className="card card-pad" aria-label="Members">
      <h2>Members</h2>
      {t.members.map((m) => (
        <div key={m.key} className="setting-row">
          <span className="row" style={{ minWidth: 0 }}>
            <AgentChip label={m.name} />
            <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
              <span className="row" style={{ gap: 6 }}>
                <b>{m.name}</b>
                {m.you && <Chip>you</Chip>}
                {m.owner && <Chip>owner</Chip>}
              </span>
              <span className="mono muted" title="Compare this with them to be sure it is really their key">
                {m.fingerprint}
                {m.pq && m.classicFingerprint ? ` · on 0.1.0: ${m.classicFingerprint}` : ""}
                {m.joinedAt ? ` · joined ${ago(m.joinedAt)} ago` : ""}
                {!m.trusted ? " · not heard from yet, gets no team key until then" : ""}
                {m.trusted && m.pq === false ? " · needs to update for post-quantum protection" : ""}
              </span>
            </span>
          </span>
          {!m.you && m.trusted && <button className="btn small" onClick={() => go({ route: "inbox", address: `mate:${m.key}` })}>Message…</button>}
          {t.owner && !m.you && (
            removing === m.key ? (
              <span className="row">
                <button className="btn danger" disabled={busy} onClick={async () => { const r = await run(api().teamRemove(m.key)); if (!isError(r)) setRemoving(null); }}>Remove {m.name}</button>
                <button className="btn quiet" onClick={() => setRemoving(null)}>Keep</button>
              </span>
            ) : (
              <button className="btn small" onClick={() => setRemoving(m.key)}>Remove…</button>
            )
          )}
        </div>
      ))}
      {removing && <p className="hint" style={{ margin: 0 }}>Their data on the relay is deleted and the team gets a new key. Invites made before stop working.</p>}
      {error && <span className="error">{error}</span>}
    </section>
  );
}

function Invite({ view }: { view: TeamView }) {
  const t = view.team!;
  const [made, setMade] = useState<{ code: string; expiresAt: string } | null>(null);
  const { run, error, busy } = useAction();
  return (
    <section className="card card-pad label" style={{ color: "var(--ink)" }} aria-label="Invite">
      <h2>Invite someone</h2>
      <span className="hint">One code per person. It works once, and they are let in the next time this app is open. Send it yourself, somewhere you trust.</span>
      {made ? (
        <>
          <CopyLine text={made.code} />
          <span className="hint">Works once, until {clock(made.expiresAt)} {new Date(made.expiresAt).toLocaleDateString()}.</span>
          <span><button className="btn small" onClick={() => setMade(null)}>Done</button></span>
        </>
      ) : (
        <span><button className="btn" disabled={busy} onClick={async () => { const r = await run(api().teamInvite()); if (!isError(r)) setMade({ code: r.code, expiresAt: r.expiresAt }); }}>Make a code</button></span>
      )}
      {t.invites.length > 0 && (
        <span className="hint">
          {t.invites.length} unused code{t.invites.length === 1 ? "" : "s"} ·{" "}
          <button className="link" onClick={() => t.invites.forEach((i) => api().teamRevokeInvite(i.id))}>revoke {t.invites.length === 1 ? "it" : "them"}</button>
        </span>
      )}
      {error && <span className="error">{error}</span>}
    </section>
  );
}

function RequestRow({ r, go }: { r: TeamRequest; go: Navigate }) {
  const { run, error, busy } = useAction();
  const [saved, setSaved] = useState<string | null>(null);
  // An accepted handoff has nothing more to come: it can go from the list too.
  const finished = ["declined", "sent", "kept", "done"].includes(r.state) || (r.kind === "handoff" && r.state === "accepted");
  return (
    <div className="setting-row" style={{ alignItems: "flex-start" }}>
      <span style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }} className="grow">
        <span className="row" style={{ gap: 6 }}>
          <Chip>{r.kind === "review" ? "Review" : r.kind === "handoff" ? "Handoff" : "Run"}</Chip>
          <b className="ellipsis">{r.title}</b>
        </span>
        <span className="muted">
          {r.direction === "in" ? `From ${r.peerName}` : `To ${r.peerName}`} · {r.repo || "a repo"} · {STATE_WORDS[r.state]} · {ago(r.at)} ago
        </span>
        {r.direction === "out" && r.result && (
          <div className="box">
            <span className="head">{r.peerName} sent back{r.result.branch ? ` · branch ${r.result.branch}` : ""}{r.result.patchLines ? ` · a patch of ${r.result.patchLines} lines` : ""}</span>
            {r.result.text && <span style={{ whiteSpace: "pre-wrap" }}>{r.result.text}</span>}
            <span className="row">
              {r.result.patchLines > 0 && <button className="btn small" disabled={busy} onClick={async () => { const x = await run(api().teamSavePatch(r.id)); if (!isError(x) && x.saved) setSaved(x.saved); }}>Save the patch…</button>}
              <button className="btn small" onClick={() => run(api().teamCopyResult(r.id))}>Copy</button>
              {saved && <span className="hint mono ellipsis">{saved}</span>}
            </span>
          </div>
        )}
        {error && <span className="error">{error}</span>}
      </span>
      <span className="row">
        {r.direction === "in" && (r.state === "waiting" || (r.state === "accepted" && r.kind !== "handoff")) && <button className="btn small" onClick={() => go({ route: "needs" })}>Answer in Needs you</button>}
        {r.taskId && <button className="btn small" onClick={() => go({ route: "task", taskId: r.taskId })}>Open the task</button>}
        {finished && <button className="btn small quiet" onClick={() => run(api().teamDismiss(r.id))}>Dismiss</button>}
      </span>
    </div>
  );
}

function AskToRun({ state, view }: { state: AppState; view: TeamView }) {
  const mates = view.team!.members.filter((m) => !m.you && m.trusted);
  const [to, setTo] = useState("");
  const [repo, setRepo] = useState("");
  const [prompt, setPrompt] = useState("");
  const { run, error, busy } = useAction();
  const who = to || mates[0]?.key || "";
  const where = repo || state.repos[0]?.path || "";
  if (!mates.length) return null;
  return (
    <form
      className="card card-pad"
      style={{ display: "flex", flexDirection: "column", gap: 10 }}
      onSubmit={async (e) => {
        e.preventDefault();
        const r = await run(api().teamRequestRun({ to: who, repo: where, prompt }));
        if (!isError(r)) setPrompt("");
      }}
    >
      <h2>Ask a teammate to run a task</h2>
      <span className="hint">Only this prompt is sent, to them alone. Their agent runs it on their plan if they accept, and the work comes back as a patch if they choose.</span>
      <div className="row">
        <select className="field" aria-label="Teammate" value={who} onChange={(e) => setTo(e.target.value)}>
          {mates.map((m) => <option key={m.key} value={m.key}>{m.name}</option>)}
        </select>
        <select className="field grow" aria-label="Repo" value={where} onChange={(e) => setRepo(e.target.value)}>
          {state.repos.map((r) => <option key={r.path} value={r.path}>{r.name}</option>)}
        </select>
      </div>
      <textarea className="field" rows={3} aria-label="What their agent should do" placeholder="What their agent should do" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      <div className="row">
        <button className="btn" type="submit" disabled={busy || !prompt.trim() || !where}>Send the request</button>
        {error && <span className="error">{error}</span>}
      </div>
    </form>
  );
}

function TeammateTasks({ mates, go }: { mates: Teammate[]; go: Navigate }) {
  if (!mates.length) return <p className="hint">Teammates' tasks show here and on the timeline once they share a repo.</p>;
  return (
    <section className="card card-pad" aria-label="Teammates' tasks">
      <h2>Teammates' tasks</h2>
      {mates.map((m) => (
        <div key={m.key} style={{ display: "flex", flexDirection: "column" }}>
          <span className="muted" style={{ padding: "8px 0 2px" }}>{m.name} · updated {ago(m.at)} ago</span>
          {m.tasks.length === 0 && <span className="hint">Nothing shared right now.</span>}
          {m.tasks.map((x) => (
            <div key={x.id} className="setting-row" style={{ padding: "8px 0" }}>
              <span className="row" style={{ minWidth: 0 }}>
                <span className={`mark ${x.gate?.verdict === "red" ? "failed" : ["working", "checking", "starting"].includes(x.status) ? "working" : "idle"}`} aria-hidden="true" />
                <AgentChip label={x.agent} />
                <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                  <span className="ellipsis">{x.title}</span>
                  <span className="mono muted ellipsis">{x.repo}{x.branch ? ` · ${x.branch}` : ""} · {x.paths.length} file{x.paths.length === 1 ? "" : "s"}</span>
                </span>
              </span>
              <span className="row">
                {x.gate && <Chip tone={x.gate.verdict === "green" ? "pass" : x.gate.verdict === "red" ? "failed" : "plain"}>{x.gate.total !== null ? `${x.gate.passed}/${x.gate.total} tests` : `tests ${x.gate.verdict}`}</Chip>}
                <span className="muted">{x.status}</span>
                <button className="btn small" title={`Write to ${m.name}'s task: it waits for ${m.name}'s OK before their agent sees it`} onClick={() => go({ route: "inbox", address: `mate:${m.key}/task:${x.id}` })}>Message…</button>
              </span>
            </div>
          ))}
        </div>
      ))}
    </section>
  );
}

const CONNECTION: Record<TeamView["connection"]["state"], string> = {
  idle: "Not connected",
  connecting: "Connecting…",
  online: "Connected",
  offline: "Can't reach the relay; trying again",
};

function InTeam({ state, view, go }: { state: AppState; view: TeamView; go: Navigate }) {
  const t = view.team!;
  const [leaving, setLeaving] = useState(false);
  const [name, setName] = useState(view.name ?? "");
  const { run, error, busy } = useAction();
  const shared = state.teamShare.repos.filter((r) => r.shared).length;
  const local = state.team?.requests ?? [];
  return (
    <div className="page">
      <div className="page-head">
        <h1>{t.name}</h1>
        <span className="sub">{t.members.length} member{t.members.length === 1 ? "" : "s"} · {CONNECTION[view.connection.state]}</span>
      </div>
      <Notice view={view} />
      <PqNotice view={view} />
      <div style={{ display: "flex", gap: 24, alignItems: "flex-start" }}>
        <div className="grow" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <Members view={view} go={go} />
          <section className="card card-pad" aria-label="Requests">
            <h2>Reviews, runs and handoffs</h2>
            {local.length ? local.map((r) => <RequestRow key={r.id} r={r} go={go} />) : <p className="hint" style={{ margin: 0 }}>Ask a teammate for a review, or hand a task off, from its workspace; ask them to run something below. Requests to you wait in Needs you.</p>}
          </section>
          <AskToRun state={state} view={view} />
          <TeammateTasks mates={view.teammates} go={go} />
        </div>
        <aside className="aside">
          <Invite view={view} />
          <section className="card card-pad label" style={{ color: "var(--ink)" }} aria-label="This team">
            <h2>This team</h2>
            <span className="row" style={{ gap: 6 }}>
              {view.connection.state === "online" && <span className="status-dot" aria-hidden="true" />}
              <span>{CONNECTION[view.connection.state]}</span>
            </span>
            {view.connection.error && view.connection.state === "offline" && <span className="hint">{view.connection.error}</span>}
            <span className="mono muted ellipsis" title={t.server}>{t.server}</span>
            {view.available.weak && <span className="hint">Team keys on this computer are kept with a fixed key, not a keyring.</span>}
            {t.plainHttp && <span className="hint">This relay is reached without TLS. Contents stay encrypted, but anyone on the network can see who talks to it and when.</span>}
            <span className="hint">Your key <span className="mono">{t.fingerprint}</span> · team key {t.generation}</span>
            {t.classicFingerprint && <span className="hint">Teammates still on 0.1.0 see your key as <span className="mono">{t.classicFingerprint}</span></span>}
            <span className="hint">{pqLine(t)}</span>
            <form className="row" onSubmit={(e) => { e.preventDefault(); run(api().teamName(name)); }}>
              <input className="field grow" aria-label="Your name" value={name} onChange={(e) => setName(e.target.value)} />
              <button className="btn small" type="submit" disabled={!name.trim() || name === view.name}>Rename</button>
            </form>
            <span>
              {shared ? `You share ${shared} repo${shared === 1 ? "" : "s"}.` : "You share no repos yet."}{" "}
              <button className="link" onClick={() => go({ route: "settings" })}>What your team sees</button>
            </span>
            {leaving ? (
              <span className="row">
                <button className="btn danger" disabled={busy} onClick={() => run(api().teamLeave())}>Leave {t.name}</button>
                <button className="btn quiet" onClick={() => setLeaving(false)}>Stay</button>
              </span>
            ) : (
              <span><button className="btn" onClick={() => setLeaving(true)}>Leave the team…</button></span>
            )}
            {leaving && <span className="hint">The relay deletes what you sent. Teammates get a new key.</span>}
            {error && <span className="error">{error}</span>}
          </section>
          <RelaySees />
        </aside>
      </div>
    </div>
  );
}

export function TeamPage({ state, go }: { state: AppState; go: Navigate }) {
  const view = state.team;
  if (!view) return <div className="page"><p className="muted">Teams are not available.</p></div>;
  return view.team ? <InTeam state={state} view={view} go={go} /> : <NoTeam view={view} user={state.me.name ?? state.me.suggested} />;
}

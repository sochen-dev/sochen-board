/**
 * Agents and settings. Each agent as its own CLI reports it (path,
 * version, sign-in where the CLI says), the commands to sign in with in
 * your own terminal, what each agent may do, and the app's settings:
 * notifications, approvals, appearance.
 */
import { useEffect, useRef, useState } from "react";
import { api, isError, type AgentInfo, type AppState, type ContextStatus, type Permission, type Settings } from "../api";
import type { Navigate } from "../Shell";
import { AgentChip, AgentUseNote, CopyLine, InstallHelp, ONLY_YOU, useAction } from "../ui";
import { TeamSharing } from "./TeamSharing";
import { PlansAndLimits } from "./Limits";
import { UpdatesRow } from "../Updates";
import { TourButton } from "../Tour";
import { SochenAccountCard } from "../SochenAccount";
import { useAddPasskey } from "../Confirm";

/** What the app read about how Antigravity is signed in. */
const DETECTED: Record<AgentInfo["auth"], string> = {
  plan: "Signed in with a personal Google plan, as far as its settings say. To use it in workflows, set it up with a Gemini API key.",
  "api-key": "API-key mode, read from its own settings: it may run in workflows and queues.",
  enterprise: "An enterprise account, read from its environment: it may run in workflows and queues.",
};

function AgentCard({ a, apiKey, onApiKey }: { a: AgentInfo; apiKey: boolean; onApiKey: (on: boolean) => void }) {
  const ready = a.available;
  const signedOut = ready && a.signIn?.state === "signed-out";
  return (
    <div className="card card-pad" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="row" style={{ alignItems: "flex-start" }}>
        <AgentChip label={a.label} />
        <span className="grow" style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
          <b>{a.label}</b>
          <span className="mono muted ellipsis" title={a.path ?? undefined}>
            {ready ? `${a.path ?? "found"}${a.version ? ` · ${a.version}` : ""}` : (a.reason ?? "not installed")}
          </span>
        </span>
        {signedOut ? (
          <span className="muted">{a.login ? "Not signed in" : "No API key"}</span>
        ) : ready ? (
          <span className="row" style={{ gap: 6 }}><span className="status-dot" aria-hidden="true" />Ready</span>
        ) : (
          <span className="muted">Not installed</span>
        )}
      </div>
      <AgentUseNote a={a} />
      {a.use === "interactive" && <span className="hint">{ONLY_YOU}: {a.why} Workflows, factories, Then… steps, reviews and teammates' requests cannot start it.</span>}
      {a.detected && <span className="hint">{DETECTED[a.auth]}</span>}
      <span className="hint">{a.envNote}{a.keysSet.length ? ` Set here: ${a.keysSet.join(", ")}.` : ""}</span>
      {a.keyChoice && (
        <label className="check">
          <input type="checkbox" checked={apiKey} onChange={(e) => onApiKey(e.target.checked)} />
          I sign in to this agent with an API key (pay per use) <span className="muted">· then it may run in workflows and queues</span>
        </label>
      )}
      {ready && a.signIn && (
        <div className="row wrap" style={{ justifyContent: "space-between", padding: "8px 12px", borderRadius: 6, background: "var(--raised)" }}>
          <span>
            {a.signIn.state === "signed-in" ? a.signIn.detail : a.signIn.state === "signed-out" ? (a.login ? "Not signed in" : a.signIn.detail) : "Sign-in: not reported"}
            <span className="muted">{a.signIn.source ? ` · as ${a.signIn.source} reports it` : ""}</span>
          </span>
          {a.login && a.signIn.state !== "signed-in" && <CopyLine text={a.login} />}
        </div>
      )}
      {ready && a.signIn?.state === "unknown" && a.id === "claude" && <span className="hint">{a.signIn.detail}</span>}
      {signedOut && (
        <span className="hint">{a.login ? "Run it in a terminal. The CLI opens its own sign-in and keeps the login; this page shows it when you refresh." : a.signInHow}</span>
      )}
      {!ready && <InstallHelp a={a} />}
      {!ready && <span className="hint">Install it yourself{a.login ? <>, sign in with <code className="mono">{a.login}</code> in a terminal,</> : ","} then refresh.</span>}
    </div>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="setting-row">
      <span style={{ display: "flex", flexDirection: "column" }}>
        <span>{label}</span>
        {hint && <span className="hint">{hint}</span>}
      </span>
      {children}
    </div>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return <input type="checkbox" aria-label={label} checked={checked} onChange={(e) => onChange(e.target.checked)} style={{ width: 18, height: 18, accentColor: "var(--ink)" }} />;
}

function TerminalSessions({ hooks }: { hooks: AppState["hooks"] }) {
  const [plan, setPlan] = useState<{ file: string; adds: unknown } | null>(null);
  const { error, run, busy } = useAction();
  if (hooks.on) {
    return (
      <Row label="Claude Code sessions from my terminal" hint={hooks.error ? `Not listening: ${hooks.error}` : "On. They show on the timeline, marked as from your terminal."}>
        <button className="btn" disabled={busy} onClick={() => run(api().hooksDisable())}>Turn off</button>
      </Row>
    );
  }
  if (plan) {
    return (
      <div className="setting-row" style={{ flexDirection: "column", alignItems: "stretch" }}>
        <span>Sochen Board will add these hooks to <code className="mono">{plan.file}</code>. Your file is backed up first, and Turn off removes exactly these.</span>
        <pre className="terminal" style={{ maxHeight: 180, overflow: "auto" }}>{JSON.stringify(plan.adds, null, 2)}</pre>
        <div className="row">
          <button className="btn primary" disabled={busy} onClick={async () => { const r = await run(api().hooksEnable()); if (!isError(r)) setPlan(null); }}>Add them</button>
          <button className="btn quiet" onClick={() => setPlan(null)}>Cancel</button>
          {error && <span className="error">{error}</span>}
        </div>
      </div>
    );
  }
  return (
    <Row label="Claude Code sessions from my terminal" hint="See and answer sessions you start yourself, through hooks you approve first.">
      <button className="btn" disabled={busy} onClick={async () => { const r = await api().hooksPlan(); if (!isError(r)) setPlan(r.plan); }}>Set up…</button>
    </Row>
  );
}

/** The name in the title bar and what teammates see; saved when the field is left. */
function YourName({ name, suggested, save }: { name: string | null; suggested: string; save: (name: string | null) => void }) {
  const [draft, setDraft] = useState(name ?? "");
  useEffect(() => setDraft(name ?? ""), [name]);
  const commit = () => {
    const next = draft.trim() || null;
    if (next !== (name ?? null)) save(next);
  };
  return (
    <Row label="Your name" hint="In the title bar, and what teammates see unless you give a team another name.">
      <input
        className="field"
        style={{ width: 240 }}
        aria-label="Your name"
        maxLength={60}
        placeholder={suggested || "Your name"}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
      />
    </Row>
  );
}

const CONTEXT_STATE: Record<ContextStatus["state"], string> = {
  disabled: "Off",
  idle: "On; starts when a task needs it",
  missing: "Not found",
  starting: "Starting…",
  running: "Running",
  restarting: "Restarting after a crash",
  failed: "Off: it did not start",
  off: "Off until Sochen Board restarts",
};

function ContextHelp({ status, on, path, save, toggle }: { status: ContextStatus | null; on: boolean; path: string | null; save: (path: string | null) => void; toggle: (on: boolean) => void }) {
  const [draft, setDraft] = useState(path ?? "");
  useEffect(() => setDraft(path ?? ""), [path]);
  const commit = () => {
    const next = draft.trim() || null;
    if (next !== (path ?? null)) save(next);
  };
  const state = status?.state ?? (on ? "idle" : "disabled");
  // The copy the app ships is named, not shown as a long path (the path is in the tooltip).
  const where = status?.via === "bundled" ? "built in" : status?.command ?? "";
  const detail = state === "running"
    ? `${status?.version ? `version ${status.version}` : "version not reported"} · ${where}`
    : state === "idle" || (state === "disabled" && status?.command)
      ? where
      : status?.reason ?? "";
  return (
    <Row
      label="Context help"
      hint="In long agent sessions, keeps the file views, command output and errors the next steps need when the agent's history is compacted, and passes them to a fresh agent that takes over a task. It ships with Sochen Board, runs on this computer, and what it keeps stays here."
    >
      <span style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: "flex-end", minWidth: 260, maxWidth: 360 }}>
        <span className="row" style={{ gap: 6 }}>
          {state === "running" && <span className="status-dot" aria-hidden="true" />}
          <span>{CONTEXT_STATE[state]}</span>
          <Toggle label="Context help" checked={on} onChange={toggle} />
        </span>
        {detail && <span className="mono muted ellipsis" style={{ maxWidth: "100%" }} title={status?.command ?? detail}>{detail}</span>}
        <input
          className="field mono"
          style={{ width: "100%" }}
          aria-label="Context server path"
          placeholder="Built-in pagefault-server"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
          }}
        />
      </span>
    </Row>
  );
}

/** Another key (a spare security key, say). With one registered, it confirms first. */
function AddPasskey({ count }: { count: number }) {
  const addKey = useAddPasskey();
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const add = async () => {
    setBusy(true);
    setNote(null);
    try {
      if (await addKey()) setNote({ text: "Added.", error: false });
    } catch (err) {
      setNote({ text: (err as Error).message, error: true });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Row label="Add a passkey" hint={count ? "Confirm with a key already registered, then use the new one." : "Registers a key now instead of at the first confirmation."}>
      <span className="row">
        {note && <span role={note.error ? "alert" : "status"} className={note.error ? "error" : "muted"}>{note.text}</span>}
        <button className="btn" onClick={add} disabled={busy}>Add a passkey…</button>
      </span>
    </Row>
  );
}

/** The Version row's hint: a quiet line once the build is old, else the licence note. Offline: the age is stamped into the app. */
function versionHint(build: AppState["build"]): string {
  if (build.ageDays != null && build.ageDays >= build.oldAfterDays) return `This build is ${build.ageDays} days old — update for security fixes.`;
  return "Apache-2.0. LICENSE, NOTICE and THIRD-PARTY-NOTICES.txt are in the app's folder.";
}

export function Accounts({ state, section, go }: { state: AppState; section: "accounts" | "settings"; go: Navigate }) {
  const [agents, setAgents] = useState<AgentInfo[] | null>(null);
  const { error, run, busy } = useAction();
  const settingsRef = useRef<HTMLElement>(null);
  const s = state.settings;
  const set = (patch: Partial<Settings>) => run(api().setSettings(patch));

  const load = async () => {
    await api().refreshAgents();
    const r = await api().describeAgents();
    if (!isError(r)) setAgents(r.agents);
  };
  useEffect(() => {
    load();
  }, []);
  useEffect(() => {
    if (section === "settings") settingsRef.current?.scrollIntoView({ block: "start" });
  }, [section]);

  const listed = (a: AgentInfo) => a.available || a.id === "claude" || a.id === "codex";
  const shown = agents?.filter(listed) ?? [];
  const others = agents?.filter((a) => !listed(a)) ?? [];
  const permFor = (id: string): Permission => s.defaultPermission?.[id] ?? (id === "codex" ? "edits" : "ask");

  return (
    <div className="page">
      <div style={{ display: "flex", gap: 24, alignItems: "flex-start" }}>
        <section className="grow" style={{ display: "flex", flexDirection: "column", gap: 12 }} aria-label="Agents and accounts">
          <div className="page-head" style={{ marginBottom: 0 }}>
            <h1>Agents and accounts</h1>
            <span className="grow" />
            <button className="btn" disabled={busy} onClick={() => run(async () => { await load(); return { ok: true as const }; })}>Refresh</button>
          </div>
          <span className="sub">Found on this computer. Each agent runs on a plan you already pay for, with the login you made in its own CLI. Some may only be used by you, not by workflows or other agents.</span>
          {!agents && <span className="muted">Asking each CLI…</span>}
          {shown.map((a) => (
            <AgentCard
              key={a.id}
              a={a}
              apiKey={(s.apiKeyAgents ?? []).includes(a.id)}
              onApiKey={async (on) => {
                const list = (s.apiKeyAgents ?? []).filter((id) => id !== a.id);
                await set({ apiKeyAgents: on ? [...list, a.id] : list });
                await load();
              }}
            />
          ))}
          {others.length > 0 && (
            <div className="card card-pad" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <b>Not installed on this computer</b>
              <span className="hint">Each with its maker's own install command, to run yourself in a terminal; Sochen Board installs nothing. It shows up here after a refresh.</span>
              {others.map((a) => (
                <div key={a.id} className="row wrap" style={{ gap: 10, alignItems: "flex-start" }}>
                  <AgentChip label={a.label} />
                  <span className="grow" style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                    <b>{a.label}</b>
                    <AgentUseNote a={a} />
                    <InstallHelp a={a} />
                    {a.signInHow && <span className="hint">Then: {a.signInHow}</span>}
                  </span>
                </div>
              ))}
            </div>
          )}
          <div className="card card-pad">
            <b>Also works with any agent that speaks ACP</b>
            <p className="hint" style={{ margin: "4px 0 0" }}>A command you name yourself starts with this app's environment as it is, API key variables included (all but GEMINI_API_KEY, which only Antigravity gets). Whether its terms allow automated use is yours to check.</p>
          </div>

          <PlansAndLimits limits={state.limits} />

          <section ref={settingsRef} aria-label="Settings" style={{ display: "flex", flexDirection: "column", gap: 12, marginTop: 12 }}>
            <h1>Settings</h1>
            <div className="card card-pad">
              <h2>You</h2>
              <YourName name={s.displayName} suggested={state.me.suggested} save={(displayName) => set({ displayName })} />
              <Row label="Setup" hint="The four first-run steps: your agents, a repo, your name and a first task.">
                <button className="btn" onClick={() => set({ setupDone: false })}>Run setup again</button>
              </Row>
            </div>
            <SochenAccountCard state={state} set={(patch) => set(patch)} />
            <div className="card card-pad">
              <h2>Notifications</h2>
              <Row label="Notifications" hint="Only your move interrupts: a permission, a question, a held step, red tests, a stopped agent, a workflow asking. The rest waits in the tray's digest.">
                <Toggle label="Notifications" checked={s.notify} onChange={(v) => set({ notify: v })} />
              </Row>
              <Row label="Quiet hours" hint="In these hours even your move waits in the digest.">
                <span className="row">
                  <Toggle label="Quiet hours" checked={s.quietHours.on} onChange={(v) => set({ quietHours: { ...s.quietHours, on: v } })} />
                  <input className="field" type="time" aria-label="Quiet from" value={s.quietHours.from} onChange={(e) => set({ quietHours: { ...s.quietHours, from: e.target.value } })} disabled={!s.quietHours.on} />
                  <span className="muted">to</span>
                  <input className="field" type="time" aria-label="Quiet until" value={s.quietHours.to} onChange={(e) => set({ quietHours: { ...s.quietHours, to: e.target.value } })} disabled={!s.quietHours.on} />
                </span>
              </Row>
              <Row label="Muted projects" hint={s.mutedProjects.length ? s.mutedProjects.join(" · ") : "None. Mute a repo from Repos."}>
                <button className="btn" onClick={() => go({ route: "repos" })}>Repos…</button>
              </Row>
            </div>
            <TeamSharing state={state} go={go} />
            <div className="card card-pad">
              <h2>Approvals and passkeys</h2>
              <Row
                label="Confirm risky actions with a passkey or security key"
                hint={`Merging, and approving a workflow step that merges. Your own agent's asks take one click. ${state.passkeys ? `${state.passkeys} key${state.passkeys === 1 ? "" : "s"} registered on this computer; only the public key is kept.` : "No key registered yet: the first confirmation registers one."}`}
              >
                <span className="muted">{state.platform === "win32" ? "Windows Hello or a key" : "A security key"}</span>
              </Row>
              <AddPasskey count={state.passkeys} />
              {state.platform === "linux" && (
                <p className="hint" style={{ margin: 0 }}>Linux has no built-in authenticator here. Without a security key, and until one is registered, Sochen Board asks you to type the task's name instead: that stops a stray click, not someone at your keyboard.</p>
              )}
            </div>
            <div className="card card-pad">
              <h2>Appearance and general</h2>
              <Row label="Theme" hint="Follows the system unless you pick one.">
                <select className="field" value={s.theme} aria-label="Theme" onChange={(e) => set({ theme: e.target.value as Settings["theme"] })}>
                  <option value="system">Follow the system</option>
                  <option value="dark">Dusk (dark)</option>
                  <option value="light">Day (light)</option>
                </select>
              </Row>
              <Row label="Show the pill above the taskbar"><Toggle label="Show the pill" checked={s.pill} onChange={(v) => set({ pill: v })} /></Row>
              <Row label="Start at login" hint={state.loginItem?.supported === false ? state.loginItem.reason ?? undefined : "Starts in the tray when you log in."}>
                {state.loginItem?.supported !== false && <Toggle label="Start at login" checked={s.openAtLogin} onChange={(v) => set({ openAtLogin: v })} />}
              </Row>
              <Row label="Version" hint={versionHint(state.build)}>
                <span className="row">
                  <span className="mono muted">
                    Sochen Board {state.appVersion}
                    {state.build.builtAt ? `, built ${state.build.builtAt.slice(0, 10)}` : ""}
                  </span>
                  <button className="btn" disabled={busy} onClick={() => run(api().openReleases())}>Releases</button>
                  <button className="btn" disabled={busy} onClick={() => run(api().openLicences())}>Open source licences</button>
                </span>
              </Row>
              <Row label="Tour" hint="88 seconds of Sochen Board on demo data, no sound. It plays from the app's own files.">
                <TourButton label="Watch the tour" />
              </Row>
              <UpdatesRow updates={state.updates} />
              <Row label="Hold workflow runs on battery" hint="No run starts or resumes until the computer is plugged in."><Toggle label="Hold workflow runs on battery" checked={s.pauseRunsOnBattery} onChange={(v) => set({ pauseRunsOnBattery: v })} /></Row>
              <Row label="Draw with the graphics card" hint="Turn off if the window flickers or goes blank: drawing is then done in software. Applies the next time Sochen Board starts."><Toggle label="Draw with the graphics card" checked={s.hardwareAcceleration !== false} onChange={(v) => set({ hardwareAcceleration: v })} /></Row>
              <Row label="Use my Claude Code settings and CLAUDE.md" hint="Off starts Claude Code with only the repo's own settings."><Toggle label="Use my Claude Code settings" checked={s.useMySettings} onChange={(v) => set({ useMySettings: v })} /></Row>
              <TerminalSessions hooks={state.hooks} />
              <ContextHelp status={state.context} on={s.contextHelp === true} path={s.contextServerPath ?? null} save={(path) => set({ contextServerPath: path })} toggle={(on) => set({ contextHelp: on })} />
              <Row label="Keyboard" hint="Ctrl K switch · Ctrl N new task · Ctrl Tab last task · Ctrl 1–9 sections · in Needs you: J K A D R">
                <span className="mono muted">{s.shortcut.replace("CommandOrControl", "Ctrl")}: the popup</span>
              </Row>
              <div className="row" style={{ paddingTop: 12 }}>
                <span className="grow" />
                <button className="btn" onClick={() => api().quit()}>Quit Sochen Board</button>
              </div>
            </div>
          </section>
          {error && <span className="error">{error}</span>}
        </section>

        <aside className="aside">
          <div className="card card-pad label" style={{ color: "var(--ink)" }}>
            <h2>What each agent may do</h2>
            <span className="hint">Where new tasks start. Each agent offers only what its driver can really enforce.</span>
            <table className="perm-table">
              <tbody>
                {(agents ?? []).filter((a) => a.available || a.id === "claude" || a.id === "codex").map((a) => (
                  <tr key={a.id}>
                    <td style={{ width: 110 }}>{a.label}</td>
                    <td>
                      {a.permissions.length > 1 ? (
                        <select className="field" style={{ width: "100%" }} aria-label={`${a.label}: new tasks start with`} value={permFor(a.id)} onChange={(e) => set({ defaultPermission: { ...s.defaultPermission, [a.id]: e.target.value as Permission } })}>
                          {a.permissions.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
                        </select>
                      ) : (
                        <span>{a.permissions[0]?.label}</span>
                      )}
                      {a.permissionNote && <div className="hint" style={{ marginTop: 4 }}>{a.permissionNote}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="card card-pad label" style={{ color: "var(--ink)" }}>
            <h2>How your plans are used</h2>
            <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 6 }}>
              <li>Each agent's own CLI runs unmodified on this computer. Your login stays in it; Sochen Board never reads, stores or forwards it.</li>
              <li>API key variables such as <code className="mono">ANTHROPIC_API_KEY</code> and <code className="mono">OPENAI_API_KEY</code> are removed before an agent starts, so it uses your plan. An agent signed in with an API key gets only its own key, never another vendor's. Tools that run on your own keys get your pay-per-use keys, never another agent's sign-in.</li>
            </ul>
          </div>
          <div className="card card-pad label" style={{ color: "var(--ink)" }}>
            <h2>What leaves this computer</h2>
            <span>What your agents send to their own providers, exactly as they do in your terminal, and requests to the services you connect in Integrations, with your own token. No analytics, no usage IDs. If you turn on Check for updates, a daily request to GitHub for the list of releases, with no ID. In a team, what you choose to share goes to your team's relay, encrypted on this computer.</span>
          </div>
          <div className="card card-pad label" style={{ color: "var(--ink)" }}>
            <h2>Integrations</h2>
            <span>Start tasks from GitHub, Linear, Sentry and HubSpot, read PostHog numbers, and post to Slack when something needs you.</span>
            <div><button className="btn" onClick={() => go({ route: "integrations" })}>Integrations…</button></div>
          </div>
        </aside>
      </div>
    </div>
  );
}

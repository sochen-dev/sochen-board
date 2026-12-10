/**
 * First run: short steps in the main window, each skippable. The agents
 * found on this computer and whether each is signed in, a repo to work
 * in, the person's name, a first task and, where this copy checks for
 * updates, the notice that it does, with the switch. Finishing or skipping marks it
 * done; Settings can open it again. Skipping leaves the notice unshown,
 * and the app then shows it on its own (checks start only after it).
 */
import { useEffect, useState } from "react";
import { api, isError, type AgentInfo, type AppState } from "./api";
import { Check, Folder, Mark } from "./icons";
import type { Navigate } from "./Shell";
import { SignInWithSochen } from "./SochenAccount";
import { TourButton } from "./Tour";
import { AgentChip, AgentUseNote, CopyLine, GitMissing, InstallHelp, useAction } from "./ui";

const BASE_STEPS = ["Your agents", "A repo", "Your name", "A first task"] as const;
const UPDATES_STEP = "Updates";

function Agents() {
  const [agents, setAgents] = useState<AgentInfo[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const check = async (refresh: boolean) => {
    setChecking(true);
    setFailed(null);
    if (refresh) await api().refreshAgents();
    const r = await api().describeAgents();
    if (isError(r)) setFailed(r.error);
    else setAgents(r.agents);
    setChecking(false);
  };
  useEffect(() => {
    check(false);
  }, []);
  const shown = (agents ?? []).filter((a) => a.available || a.id === "claude" || a.id === "codex");
  const missing = (agents ?? []).filter((a) => !shown.includes(a));
  return (
    <>
      <h2 id="setup-step">Agents on this computer</h2>
      <p className="setup-lead">Sochen Board runs the coding agents you already have, each with your own sign-in. Nothing goes anywhere else.</p>
      <div>
        <TourButton className="btn quiet small" label="Watch the 90-second tour" />
      </div>
      <div className="setup-list" aria-busy={checking}>
        {!agents && !failed && (
          <>
            <div className="setup-row skeleton" aria-hidden="true" />
            <div className="setup-row skeleton" aria-hidden="true" />
            <span className="sr-only" role="status">Asking each agent's CLI…</span>
          </>
        )}
        {failed && <span className="error" role="alert">Could not ask the agents: {failed}</span>}
        {shown.map((a) => {
          const signedOut = a.available && a.signIn?.state === "signed-out";
          return (
            <div key={a.id} className="setup-row">
              <AgentChip label={a.label} />
              <span className="grow" style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                <b>{a.label}</b>
                <span className="hint">
                  {!a.available
                    ? "Not found. Install it, then check again."
                    : signedOut
                      ? a.login
                        ? "Not signed in. Run this in a terminal, then check again."
                        : (a.signInHow ?? a.signIn?.detail)
                      : a.signIn?.state === "signed-in"
                        ? a.signIn.detail
                        : a.login
                          ? "Found. Its CLI doesn't say whether you're signed in; if it asks, run this in a terminal."
                          : "Found."}
                </span>
                <AgentUseNote a={a} />
                {!a.available && <InstallHelp a={a} />}
              </span>
              {a.login && (signedOut || a.available) && (signedOut || a.signIn?.state === "unknown") && <CopyLine text={a.login} />}
              {a.available && !signedOut ? (
                <span className="row" style={{ gap: 6, whiteSpace: "nowrap" }}><span className="status-dot" aria-hidden="true" />Ready</span>
              ) : (
                <span className="muted" style={{ whiteSpace: "nowrap" }}>{signedOut ? (a.login ? "Not signed in" : "No API key") : "Not found"}</span>
              )}
            </div>
          );
        })}
        {agents && !shown.length && <span className="muted">No agents found yet.</span>}
      </div>
      {missing.length > 0 && (
        <details className="setup-more">
          <summary>{missing.length} more agents, not installed here</summary>
          <p className="hint">Each with its maker's own install command, to run yourself in a terminal. Sochen Board installs nothing.</p>
          <div className="setup-list">
            {missing.map((a) => (
              <div key={a.id} className="setup-row">
                <AgentChip label={a.label} />
                <span className="grow" style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                  <b>{a.label}</b>
                  <AgentUseNote a={a} />
                  <InstallHelp a={a} />
                </span>
              </div>
            ))}
          </div>
        </details>
      )}
      <div>
        <button type="button" className="btn small" disabled={checking} onClick={() => check(true)}>{checking ? "Checking…" : "Check again"}</button>
      </div>
    </>
  );
}

function Repo({ state }: { state: AppState }) {
  const { run, error, busy } = useAction();
  const repos = state.settings.repos;
  return (
    <>
      <h2 id="setup-step">A repo to work in</h2>
      <p className="setup-lead">Pick a folder with a git repository in it. Each task gets its own worktree, so your checkout stays as it is until you merge.</p>
      <GitMissing git={state.git} />
      <div className="setup-list">
        {repos.map((r) => (
          <div key={r.path} className="setup-row">
            <span className="tick-ok" aria-hidden="true"><Check /></span>
            <span className="grow" style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
              <b>{r.name}</b>
              <span className="mono muted ellipsis" title={r.path}>{r.path}</span>
            </span>
          </div>
        ))}
      </div>
      <div className="row wrap">
        <button type="button" className={`btn ${repos.length ? "" : "primary"}`} disabled={busy} onClick={() => run(api().pickRepo())}>
          <Folder /> {repos.length ? "Add another repo…" : "Choose a folder…"}
        </button>
        {error && <span className="error" role="alert">{error}</span>}
      </div>
    </>
  );
}

function Name({ state, value, onChange }: { state: AppState; value: string; onChange: (v: string) => void }) {
  return (
    <>
      <h2 id="setup-step">Your name</h2>
      <p className="setup-lead">Shown in the title bar, and to teammates if you join a team.</p>
      <label className="label" style={{ maxWidth: 360 }}>
        <span>Name</span>
        <input className="field" autoFocus maxLength={60} value={value} onChange={(e) => onChange(e.target.value)} />
      </label>
      <SignInWithSochen state={state} />
    </>
  );
}

function FirstTask({ state, prompt, setPrompt }: { state: AppState; prompt: string; setPrompt: (v: string) => void }) {
  const repo = state.settings.repos[0] ?? null;
  const agent = state.agents.find((a) => a.available && a.id === state.settings.defaultAgent) ?? state.agents.find((a) => a.available) ?? null;
  return (
    <>
      <h2 id="setup-step">A first task</h2>
      <p className="setup-lead">
        {repo && agent
          ? `Say what ${agent.label} should do in ${repo.name}. It works in its own worktree, and Sochen Board runs the repo's tests after every turn.`
          : !repo
            ? "Add a repo first, or skip this; New task is always in the sidebar."
            : "No agent is ready yet. Skip this for now; New task is always in the sidebar."}
      </p>
      {repo && agent && (
        <label className="label">
          <span>What should it do?</span>
          <textarea className="field" rows={4} autoFocus value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="For example: add a test for the empty cart in src/total.mjs" />
        </label>
      )}
    </>
  );
}

function Updates({ on, setOn }: { on: boolean; setOn: (v: boolean) => void }) {
  return (
    <>
      <h2 id="setup-step">Updates</h2>
      <p className="setup-lead">
        Sochen Board checks for new versions: once a day it asks GitHub for this project's list of releases. The request carries no ID and
        nothing about you or your work; GitHub sees it come from your IP address, as with any download. It is the only connection the app
        makes unless you connect something yourself. A new version downloads in the background and is checked against its published
        checksum; you choose Restart to update. Security fixes arrive this way, so leaving it on is recommended.
      </p>
      <fieldset className="setup-choice">
        <legend>Check for updates</legend>
        <label className="row">
          <input type="radio" name="updates" checked={on} onChange={() => setOn(true)} /> Check once a day (recommended)
        </label>
        <label className="row">
          <input type="radio" name="updates" checked={!on} onChange={() => setOn(false)} /> Turn update checks off
        </label>
      </fieldset>
      <p className="hint">You can change this any time in Settings.</p>
    </>
  );
}

export function Setup({ state, go }: { state: AppState; go: Navigate }) {
  const askUpdates = Boolean(state.updates?.checks);
  const STEPS: readonly string[] = askUpdates ? [...BASE_STEPS, UPDATES_STEP] : BASE_STEPS;
  const [step, setStep] = useState(0);
  const [updatesOn, setUpdatesOn] = useState(state.updates?.choice !== false);
  const [name, setName] = useState(state.settings.displayName ?? state.me.suggested);
  const [prompt, setPrompt] = useState("");
  const { run, error, busy } = useAction();
  const repo = state.settings.repos[0] ?? null;
  const agent = state.agents.find((a) => a.available && a.id === state.settings.defaultAgent) ?? state.agents.find((a) => a.available) ?? null;
  const last = step === STEPS.length - 1;
  // A step counts as done only when it is: skipping one leaves it unticked.
  const done = [state.agents.some((a) => a.available), state.settings.repos.length > 0, Boolean(state.settings.displayName), false, state.updates?.choice != null];

  const finish = async (to: Parameters<Navigate>[0] = { route: "timeline" }) => {
    const r = await run(api().setSettings({ setupDone: true, ...(name.trim() ? { displayName: name.trim() } : {}) }));
    if (!isError(r)) go(to);
  };
  const next = async () => {
    if (step === 2 && name.trim()) await run(api().setSettings({ displayName: name.trim() }));
    if (!last) return setStep(step + 1);
    // The answer is recorded before setup is marked done, so the app does not show the notice again.
    if (askUpdates && isError(await run(api().updatesChoose(updatesOn)))) return;
    if (prompt.trim() && repo && agent) {
      const r = await run(api().start({ agent: agent.id, cwd: repo.path, prompt: prompt.trim(), worktree: true }));
      if (isError(r)) return;
      return finish({ route: "task", taskId: r.session.id });
    }
    return finish();
  };

  return (
    <div className="setup-wrap">
      <section className="setup" aria-labelledby="setup-step">
        <div className="setup-head">
          <Mark size={24} />
          <span className="setup-title">Set up Sochen Board</span>
          <span className="grow" />
          <button type="button" className="btn quiet small" onClick={() => finish()} disabled={busy}>Skip setup</button>
        </div>
        <ol className="setup-steps" aria-label="Steps">
          {STEPS.map((label, i) => (
            <li key={label} aria-current={i === step ? "step" : undefined} className={i < step && done[i] ? "done" : undefined}>
              <span className="n" aria-hidden="true">{i < step && done[i] ? <Check /> : i + 1}</span>
              {label}
            </li>
          ))}
        </ol>
        <form
          className="setup-body"
          onSubmit={(e) => {
            e.preventDefault();
            next();
          }}
        >
          {step === 0 && <Agents />}
          {step === 1 && <Repo state={state} />}
          {step === 2 && <Name state={state} value={name} onChange={setName} />}
          {step === 3 && <FirstTask state={state} prompt={prompt} setPrompt={setPrompt} />}
          {step === 4 && askUpdates && <Updates on={updatesOn} setOn={setUpdatesOn} />}
          <div className="setup-foot">
            <button type="submit" className="btn primary" disabled={busy}>
              {last ? (prompt.trim() && repo && agent ? (busy ? "Starting…" : "Start task") : "Finish") : "Continue"}
            </button>
            {step > 0 && <button type="button" className="btn" onClick={() => setStep(step - 1)} disabled={busy}>Back</button>}
            {error && <span className="error" role="alert">{error}</span>}
            <span className="grow" />
            <span className="hint">Step {step + 1} of {STEPS.length} · you can open this again from Settings</span>
          </div>
        </form>
      </section>
    </div>
  );
}

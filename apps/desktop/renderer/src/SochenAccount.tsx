/**
 * "Sign in with Sochen": the Sochen account's name, email, picture and plan, in Settings, the first-run setup and
 * the title bar. Signing in is the existing Sochen Cloud connect (main/cloud.mjs); the profile is read by the main
 * process (main/profile.mjs) and arrives in state.me. Hidden in a build without a Sochen client id.
 */
import { api, ago, type AppState, type SochenProfile } from "./api";
import { useAction } from "./ui";

/** Two letters from a name or an email, for when there is no picture. */
export function initials(name: string | null | undefined): string {
  const words = String(name ?? "").replace(/@.*$/, "").split(/[\s._-]+/).filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[words.length - 1][0] : (words[0] ?? "").slice(0, 2);
  return letters.toUpperCase() || "?";
}

/** The round picture, or the initials. The picture is a data: URL made by the main process. */
export function Avatar({ profile, name, size = 18 }: { profile: SochenProfile | null; name: string | null; size?: number }) {
  return profile?.image ? (
    <img className="avatar" src={profile.image} alt="" width={size} height={size} style={{ width: size, height: size }} />
  ) : (
    <span className="avatar" aria-hidden="true" style={{ width: size, height: size, fontSize: Math.round(size * 0.45) }}>{initials(profile?.name ?? name)}</span>
  );
}

const SHARED = "Sign in opens your browser at sochen.dev. The board then gets your name, email, picture and plan, and the permissions for your cloud terminal and credits that Sochen Cloud asks for. It never gets your chats, memory or other connections.";

/** The sign-in button, with its one line, for the setup. */
export function SignInWithSochen({ state }: { state: AppState }) {
  const { error, busy, run } = useAction();
  const account = state.me.sochenAccount;
  if (!account.enabled) return null;
  if (account.connected) return <p className="hint">Signed in with Sochen{state.me.sochen?.name ? ` as ${state.me.sochen.name}` : ""}.</p>;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, maxWidth: 480, marginTop: 16 }}>
      <span className="row">
        <button type="button" className="btn" disabled={busy} onClick={() => void run(api().cloudConnect())}>{busy ? "Waiting for your browser…" : "Sign in with Sochen"}</button>
        <span className="muted">Optional</span>
      </span>
      <span className="hint">Use your Sochen name here. {SHARED}</span>
      {error && <span className="error" role="alert">{error}</span>}
    </div>
  );
}

/** The Sochen account section of Settings. */
export function SochenAccountCard({ state, set }: { state: AppState; set: (patch: { useSochenName: boolean }) => void }) {
  const { error, busy, run } = useAction();
  const { sochen, sochenAccount: account, useSochenName } = state.me;
  if (!account.enabled) return null;

  const signIn = () => run(api().cloudConnect());
  const signOut = () => run(api().cloudDisconnect());
  const sync = () => run(api().cloudProfileSync());

  return (
    <div className="card card-pad" role="group" aria-label="Sochen account">
      <h2>Sochen account</h2>
      {!account.connected ? (
        <div className="setting-row">
          <span style={{ display: "flex", flexDirection: "column" }}>
            <span>Not signed in</span>
            <span className="hint">{SHARED}</span>
          </span>
          <button className="btn primary" disabled={busy} onClick={signIn}>{busy ? "Waiting for your browser…" : "Sign in with Sochen"}</button>
        </div>
      ) : (
        <>
          <div className="setting-row">
            <span className="row" style={{ minWidth: 0, gap: 10 }}>
              <Avatar profile={sochen} name={state.me.name} size={32} />
              <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                {sochen ? (
                  <span className="ellipsis">Signed in as <b>{sochen.name ?? sochen.email ?? "your Sochen account"}</b>{sochen.name && sochen.email ? ` (${sochen.email})` : ""}{sochen.plan ? ` · ${sochen.plan}` : ""}</span>
                ) : (
                  <span>Signed in</span>
                )}
                <span className="hint">
                  {account.notShared
                    ? "Sochen didn't share your profile with this sign-in. Sign out and sign in again to show your Sochen name."
                    : sochen?.syncedAt
                      ? `Last synced ${ago(sochen.syncedAt)} ago`
                      : "Not synced yet"}
                </span>
              </span>
            </span>
            <span className="row">
              <button className="btn" disabled={busy} onClick={sync}>Sync now</button>
              <button className="btn" disabled={busy} onClick={signOut} title="Removes your Sochen profile, your cloud sign-in and the board's key from this computer">Sign out</button>
            </span>
          </div>
          <div className="setting-row">
            <span style={{ display: "flex", flexDirection: "column" }}>
              <span>Use my Sochen name in the board</span>
              <span className="hint">In the title bar, and what teammates see unless you give a team another name. Off: the name you typed under You.</span>
            </span>
            <input type="checkbox" aria-label="Use my Sochen name in the board" checked={useSochenName} onChange={(e) => set({ useSochenName: e.target.checked })} style={{ width: 18, height: 18, accentColor: "var(--ink)" }} />
          </div>
        </>
      )}
      {error && <span className="error" role="alert">{error}</span>}
    </div>
  );
}

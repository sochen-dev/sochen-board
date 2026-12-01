/**
 * The "Check for updates" row in Settings. The main process decides
 * everything (updates.mjs); this only shows where it is and passes on
 * the person's choice.
 */
import { api, type UpdateStatus } from "./api";
import { useAction } from "./ui";

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "never");

function hintFor(u: UpdateStatus): string {
  switch (u.status) {
    case "unsupported":
      return u.reason ?? "This copy does not update itself.";
    case "unanswered":
    case "off":
      return "Off: Sochen Board makes no update requests. On, it asks GitHub for this project's list of releases once a day, with no ID, downloads a new version in the background and installs it when you quit.";
    case "checking":
      return "Asking GitHub for the list of releases…";
    case "downloading":
      return `Downloading ${u.version ?? "the new version"}${u.percent != null ? ` (${u.percent}%)` : ""}…`;
    case "ready":
      return `${u.version ?? "A new version"} is downloaded and checked. It installs when you quit, or now with Restart to update.`;
    case "current":
      return `Up to date. Checked ${when(u.lastCheck)}; next check in a day.`;
    case "error":
      return `${u.error ?? "The last check failed."} Tried ${when(u.lastCheck)}.`;
    default:
      return `On: once a day, with no ID. Last checked ${when(u.lastCheck)}.`;
  }
}

export function UpdatesRow({ updates }: { updates: UpdateStatus | null }) {
  const { run, busy, error } = useAction();
  if (!updates) return null;
  const on = updates.choice === true;
  const working = updates.status === "checking" || updates.status === "downloading";
  return (
    <div className="setting-row">
      <span style={{ display: "flex", flexDirection: "column" }}>
        <span>Check for updates</span>
        <span className="hint">{hintFor(updates)}</span>
        {error && <span className="error">{error}</span>}
      </span>
      {!updates.supported && updates.releasesUrl && <button className="btn" disabled={busy} onClick={() => run(api().openReleases())}>Releases</button>}
      {updates.supported && (
        <span className="row">
          {updates.status === "ready" && <button className="btn primary" disabled={busy} onClick={() => run(api().updatesRestart())}>Restart to update</button>}
          {on && updates.status !== "ready" && <button className="btn" disabled={busy || working} onClick={() => run(api().updatesCheck())}>Check now</button>}
          <input type="checkbox" aria-label="Check for updates" checked={on} disabled={busy} onChange={(e) => run(api().updatesChoose(e.target.checked))} style={{ width: 18, height: 18, accentColor: "var(--ink)" }} />
        </span>
      )}
    </div>
  );
}

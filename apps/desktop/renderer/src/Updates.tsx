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
    case "notice":
    case "off":
      return u.choice
        ? "On: once a day it asks GitHub for this project's list of releases, with no ID. Security fixes arrive this way."
        : "Off: Sochen Board makes no update requests, so you will not hear about security fixes. Turn on to ask GitHub for this project's list of releases once a day, with no ID.";
    case "checking":
      return "Asking GitHub for the list of releases…";
    case "downloading":
      return `Downloading ${u.version ?? "the new version"}${u.percent != null ? ` (${u.percent}%)` : ""}…`;
    case "ready":
      return `${u.version ?? "A new version"} is downloaded and checked. Restart to update installs it now; otherwise it installs when you quit.`;
    case "available":
      return `Version ${u.version ?? "newer"} is out. This copy cannot update itself: ${u.reason ?? "get the new version from the releases page."}`;
    case "current":
      return `Up to date. Checked ${when(u.lastCheck)}; next check in a day.`;
    case "error":
      return `${u.error ?? "The last check failed."} Tried ${when(u.lastCheck)}.`;
    default:
      return `On: once a day, with no ID. Last checked ${when(u.lastCheck)}. Turn it off with the box on the right.`;
  }
}

/** A line across the top of the app when an update is downloaded (or, for a copy that cannot install it, out): it is not left for the next quit. */
export function UpdateBanner({ updates }: { updates: UpdateStatus | null }) {
  const { run, busy } = useAction();
  if (!updates || (updates.status !== "ready" && updates.status !== "available")) return null;
  const ready = updates.status === "ready";
  return (
    <div className="update-banner" role="status">
      <span>{ready ? `Sochen Board ${updates.version ?? "update"} is ready.` : `Sochen Board ${updates.version ?? "update"} is out. This copy cannot update itself.`}</span>
      <button className="btn small primary" disabled={busy} onClick={() => run(ready ? api().updatesRestart() : api().openReleases())}>
        {ready ? "Restart to update" : "Open releases page"}
      </button>
    </div>
  );
}

export function UpdatesRow({ updates }: { updates: UpdateStatus | null }) {
  const { run, busy, error } = useAction();
  if (!updates) return null;
  const on = updates.choice;
  const working = updates.status === "checking" || updates.status === "downloading";
  return (
    <div className="setting-row">
      <span style={{ display: "flex", flexDirection: "column" }}>
        <span>Check for updates</span>
        <span className="hint">{hintFor(updates)}</span>
        {error && <span className="error">{error}</span>}
      </span>
      {!updates.checks && updates.releasesUrl && <button className="btn" disabled={busy} onClick={() => run(api().openReleases())}>Releases</button>}
      {updates.checks && (
        <span className="row">
          {updates.status === "available" && <button className="btn primary" disabled={busy} onClick={() => run(api().openReleases())}>Open releases page</button>}
          {updates.status === "ready" && <button className="btn primary" disabled={busy} onClick={() => run(api().updatesRestart())}>Restart to update</button>}
          {on && updates.status !== "ready" && <button className="btn" disabled={busy || working} onClick={() => run(api().updatesCheck())}>Check now</button>}
          <input type="checkbox" aria-label="Check for updates" checked={on} disabled={busy} onChange={(e) => run(api().updatesChoose(e.target.checked))} style={{ width: 18, height: 18, accentColor: "var(--ink)" }} />
        </span>
      )}
    </div>
  );
}

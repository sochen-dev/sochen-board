import { useEffect, useState } from "react";
import { api, type AppState } from "./api";
import { Shell } from "./Shell";
import { Pill, TrayPopup } from "./Tray";

const asked = new URLSearchParams(location.search).get("view");
const view = asked === "full" || asked === "pill" ? asked : "panel";
document.body.classList.add(`view-${view}`);

/** A window's state: what it subscribed to, then each changed slice folded in; untouched slices keep their identity. */
const fold = (prev: AppState | null, part: Partial<AppState> | null) => (part ? ({ ...(prev ?? {}), ...part } as AppState) : prev);

export function App() {
  const [state, setState] = useState<AppState | null>(null);

  useEffect(() => {
    // Listen first: a change sent while the subscription is answered is folded in, not lost.
    const off = api().onState((part) => setState((prev) => fold(prev, part)));
    api().subscribe(view).then((all) => setState((prev) => fold(prev, all)));
    return off;
  }, []);

  // "system" follows the OS; the others pin a theme.
  const theme = state?.settings.theme ?? "system";
  useEffect(() => {
    if (theme === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  }, [theme]);

  if (!state) return null;
  if (view === "pill") return <Pill state={state} />;
  if (view === "panel") return <TrayPopup state={state} />;
  return <Shell state={state} />;
}

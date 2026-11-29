/**
 * A window's app state: it subscribes to the slices its view draws
 * (main/slices.mjs), then folds in each changed slice the main process
 * sends. Untouched slices keep their identity, so memoised parts skip.
 */
import { useEffect, useState } from "react";
import { api, type AppState } from "./api";

export type View = "full" | "panel" | "pill";

export function viewOf(fallback: View): View {
  const asked = new URLSearchParams(location.search).get("view");
  return asked === "full" || asked === "pill" || asked === "panel" ? asked : fallback;
}

const fold = (prev: AppState | null, part: Partial<AppState> | null) => (part ? ({ ...(prev ?? {}), ...part } as AppState) : prev);

export function useAppState(view: View) {
  const [state, setState] = useState<AppState | null>(null);

  useEffect(() => {
    document.body.classList.add(`view-${view}`);
    // Listen first: a change sent while the subscription is answered is folded in, not lost.
    const off = api().onState((part) => setState((prev) => fold(prev, part)));
    api().subscribe(view).then((all) => setState((prev) => fold(prev, all)));
    return off;
  }, [view]);

  // "system" follows the OS; the others pin a theme.
  const theme = state?.settings?.theme ?? "system";
  useEffect(() => {
    if (theme === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  }, [theme]);

  return state?.settings ? state : null;
}

import { useEffect, useState } from "react";
import { api, type AppState } from "./api";
import { Shell } from "./Shell";
import { Pill, TrayPopup } from "./Tray";

const asked = new URLSearchParams(location.search).get("view");
const view = asked === "full" || asked === "pill" ? asked : "panel";
document.body.classList.add(`view-${view}`);

export function App() {
  const [state, setState] = useState<AppState | null>(null);

  useEffect(() => {
    api().state().then((s) => s && setState(s));
    return api().onState(setState);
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

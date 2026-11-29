import { Pill, TrayPopup } from "./Tray";
import { useAppState, viewOf } from "./state";

const view = viewOf("panel") === "pill" ? "pill" : "panel";
// Before the first paint: the popup and the pill draw on a clear window.
document.body.classList.add(`view-${view}`);

/** The tray popup or the pill: a small page of its own, which loads none of the app's pages. */
export function TrayApp() {
  const state = useAppState(view);
  if (!state) return null;
  return view === "pill" ? <Pill state={state} /> : <TrayPopup state={state} />;
}

import { Shell } from "./Shell";
import { useAppState } from "./state";

document.body.classList.add("view-full");

/** The desktop window. The popup and the pill are their own page (tray.html), without the app's pages. */
export function App() {
  const state = useAppState("full");
  if (!state) return null;
  return <Shell state={state} />;
}

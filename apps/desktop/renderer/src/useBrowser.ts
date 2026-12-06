import { useEffect, useState } from "react";
import { api, isError, type BrowserUi, type BrowserView } from "./api";

/** The browser's state from main, and the keys main caught in a tab (a page cannot swallow them). */
export function useBrowser() {
  const [view, setView] = useState<BrowserView | null>(null);
  const [ui, setUi] = useState<{ type: BrowserUi; n: number } | null>(null);
  useEffect(() => {
    let alive = true;
    api().browserState().then((r) => alive && !isError(r) && setView(r.view));
    const off = api().onBrowser((m) => {
      setView(m.view);
      if (m.ui) setUi((prev) => ({ type: m.ui as BrowserUi, n: (prev?.n ?? 0) + 1 }));
    });
    return () => {
      alive = false;
      off();
    };
  }, []);
  return { view, ui };
}

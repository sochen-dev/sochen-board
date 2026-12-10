/**
 * A page's code is loaded when it is first opened. If the app was rebuilt while the window was open, the file it asks
 * for is gone, the load fails, and the window used to go blank with no way out. Here that failure, and only that one,
 * reloads the window once (remembered in sessionStorage); if it happens again, a small screen says so and offers
 * Reload. Any other error is passed on, not hidden.
 */
import { Component, useEffect, useState, type ReactNode } from "react";

const RELOADED = "sochen-chunk-reload";
const FAILED = "sochen:chunk-failed";
/** A reload that lasted this long was a good one: the next failure may reload once again. */
const STABLE_MS = 15_000;

const CHUNK_ERROR = /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|Loading (?:CSS )?chunk [\w-]+ failed|ChunkLoadError/i;

/** Whether `error` (an Error, a message or a rejection reason) is a page's code failing to load. */
export function isChunkError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "string") return CHUNK_ERROR.test(error);
  const e = error as { name?: unknown; message?: unknown };
  return e.name === "ChunkLoadError" || (typeof e.message === "string" && CHUNK_ERROR.test(e.message));
}

/** Reloads the window, once per session until it has been stable for a while. False when it already did. */
export function reloadOnce(storage: Pick<Storage, "getItem" | "setItem"> = sessionStorage, reload: () => void = () => window.location.reload()): boolean {
  try {
    if (storage.getItem(RELOADED)) return false;
    storage.setItem(RELOADED, String(Date.now()));
  } catch {
    // No session storage: no way to know it was tried, so no automatic reload (a loop would be worse).
    return false;
  }
  reload();
  return true;
}

let guards = 0;

/** Listens for a failed load outside React's own rendering (a bare import(), Vite's preload error). Call once. */
export function installChunkRecovery(): void {
  const failed = () => {
    if (reloadOnce()) return;
    window.dispatchEvent(new CustomEvent(FAILED));
  };
  window.addEventListener("error", (event) => {
    if (isChunkError(event.error ?? event.message)) failed();
  });
  window.addEventListener("unhandledrejection", (event) => {
    if (isChunkError(event.reason)) failed();
  });
  // Vite's own event for a failed preload; stop it from throwing on top of this.
  window.addEventListener("vite:preloadError", (event) => {
    event.preventDefault();
    failed();
  });
  window.setTimeout(() => {
    try {
      sessionStorage.removeItem(RELOADED);
    } catch {
      // nothing to clear
    }
  }, STABLE_MS);
}

function Failed() {
  return (
    <div className="empty" role="alert" style={{ flex: "1 1 auto", justifyContent: "center" }}>
      <span className="big">Something didn&apos;t load.</span>
      <span>Part of the app is out of date, most likely because it was just updated.</span>
      <button className="btn primary" onClick={() => window.location.reload()}>Reload</button>
    </div>
  );
}

interface Props {
  children: ReactNode;
  /** The outermost guard shows its screen only when no inner one is there to. */
  outer?: boolean;
}

class Boundary extends Component<Props & { failed: boolean }, { error: unknown }> {
  state = { error: null as unknown };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  componentDidCatch(error: unknown) {
    if (isChunkError(error)) reloadOnce();
  }
  render() {
    const { error } = this.state;
    // Not a failed load: not ours to handle, so it goes on to whatever is above.
    if (error && !isChunkError(error)) throw error;
    if (error || this.props.failed) return <Failed />;
    return this.props.children;
  }
}

/** Wraps lazy pages: a failed load reloads once, then shows "Something didn't load". */
export function ChunkGuard({ children, outer = false }: Props) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!outer) guards++;
    const on = () => {
      if (!outer || guards === 0) setFailed(true);
    };
    window.addEventListener(FAILED, on);
    return () => {
      if (!outer) guards--;
      window.removeEventListener(FAILED, on);
    };
  }, [outer]);
  return <Boundary failed={failed} outer={outer}>{children}</Boundary>;
}

/**
 * The tour: a button that opens a player for the video that ships with
 * the app (shared/tour.mjs). Nothing is loaded until the player opens,
 * it never plays on its own, and closing it stops it. The chapter list
 * beside the video says what it shows, and jumps there.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { TOUR, TOUR_CHAPTERS, clock, dialogKey, wrapFocus } from "../../shared/tour.mjs";
import { Close, Play } from "./icons";

const FOCUSABLE = "button:not(:disabled), video[controls], [href], [tabindex]:not([tabindex='-1']):not(.tour-guard)";

export function TourButton({ label, className = "btn" }: { label: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const close = useCallback(() => {
    setOpen(false);
    // Back where the person was.
    opener.current?.focus();
  }, []);
  return (
    <>
      <button ref={opener} type="button" className={`${className} tour-open`} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <Play /> {label}
      </button>
      {open && createPortal(<TourPlayer onClose={close} />, document.body)}
    </>
  );
}

function TourPlayer({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDivElement | null>(null);
  const video = useRef<HTMLVideoElement | null>(null);
  const list = useRef<HTMLOListElement | null>(null);
  const [now, setNow] = useState(0);
  const [failed, setFailed] = useState(false);

  const close = useCallback(() => {
    video.current?.pause();
    onClose();
  }, [onClose]);

  useEffect(() => {
    const v = video.current;
    v?.focus();
    // The window going to the tray pauses it too.
    const hidden = () => document.hidden && v?.pause();
    document.addEventListener("visibilitychange", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      if (!v) return;
      // Stop it and let go of the file, not just hide it.
      v.pause();
      v.removeAttribute("src");
      v.load();
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (dialogKey(e) !== "close") return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [close]);

  const guard = (which: "start" | "end") => () => {
    const items = [...(dialog.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    items[wrapFocus(which, items.length)]?.focus();
  };

  const jump = (at: number) => {
    const v = video.current;
    if (!v) return;
    v.currentTime = at;
    void v.play().catch(() => {});
  };

  const current = TOUR_CHAPTERS.reduce((found, c, i) => (now >= c.at ? i : found), -1);
  // The chapter playing stays in sight in its list.
  useEffect(() => {
    if (current >= 0) list.current?.children[current]?.scrollIntoView({ block: "nearest" });
  }, [current]);
  return (
    <div className="scrim tour-scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <span className="tour-guard" tabIndex={0} onFocus={guard("start")} />
      <div ref={dialog} className="dialog tour" role="dialog" aria-modal="true" aria-labelledby="tour-title" aria-describedby="tour-about">
        <div className="tour-head">
          <span className="grow" style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
            <h2 id="tour-title">A tour of Sochen Board</h2>
            <span id="tour-about" className="hint">{TOUR.seconds} seconds, no sound. Demo data and stand-in agents. Played from the app's own files.</span>
          </span>
          <button type="button" className="btn quiet small" aria-label="Close the tour" onClick={close}>
            <Close /> Close
          </button>
        </div>
        <div className="tour-body">
          <div className="tour-screen">
            {failed ? (
              <span className="error" role="alert">The tour could not be played: its file is missing from this copy of Sochen Board.</span>
            ) : (
              <video
                ref={video}
                src={TOUR.video}
                poster={TOUR.poster}
                controls
                preload="metadata"
                playsInline
                disablePictureInPicture
                controlsList="nodownload nofullscreen noremoteplayback"
                aria-label="Tour of Sochen Board, no sound"
                aria-describedby="tour-chapters"
                onTimeUpdate={(e) => setNow(e.currentTarget.currentTime)}
                onError={() => setFailed(true)}
              />
            )}
          </div>
          <div className="tour-side">
            <div className="tour-chapters">
              <b id="tour-chapters-title">What it shows</b>
              <ol ref={list} id="tour-chapters" aria-labelledby="tour-chapters-title">
                {TOUR_CHAPTERS.map((c, i) => (
                  <li key={c.at}>
                    <button type="button" className="tour-chapter" aria-current={i === current ? "true" : undefined} disabled={failed} onClick={() => jump(c.at)}>
                      <span className="mono muted">{clock(c.at)}</span>
                      <span className="tour-chapter-text">
                        <b>{c.title}</b>
                        <span className="hint">{c.text}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ol>
            </div>
          </div>
        </div>
      </div>
      <span className="tour-guard" tabIndex={0} onFocus={guard("end")} />
    </div>
  );
}

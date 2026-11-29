/**
 * Ctrl K: switch tasks without losing your place. Your move first, then
 * the tasks you were just in, then the same project; typing searches the
 * store's full-text index. The card on the right says where you left off,
 * and Jump in puts the tab, scroll, diff position and unsent comments back.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ago, api, clock, folderName, isError, type AppState, type LeftOff, type SwitchItem } from "./api";
import { Search } from "./icons";
import type { Navigate } from "./Shell";
import { Chip } from "./ui";

type Group = { id: string; label: string; items: SwitchItem[] };

const sentence = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : text);

function Snippet({ text }: { text: string }) {
  const parts = text.split(/(\u0001[^\u0002]*\u0002)/);
  return <>{parts.map((p, i) => (p.startsWith("\u0001") ? <mark key={i}>{p.slice(1, -1)}</mark> : <span key={i}>{p}</span>))}</>;
}

function restoreChips(card: LeftOff) {
  const r = card.restore ?? {};
  const chips: string[] = [];
  if (r.diffFile) chips.push(`Diff at ${r.diffFile}${r.diffLine ? `:${r.diffLine}` : ""}`);
  if (r.tab && r.tab !== "diff") chips.push(`${r.tab[0].toUpperCase()}${r.tab.slice(1)} tab`);
  const drafts = Object.keys(r.drafts ?? {}).length;
  if (drafts) chips.push(`Your ${drafts} unsent comment${drafts === 1 ? "" : "s"}`);
  if (r.composer) chips.push("Your unsent reply");
  if (r.scroll) chips.push("Where you had scrolled to");
  return chips;
}

export function Switcher({ state, current, go, onClose }: { state: AppState; current: string | null; go: Navigate; onClose: () => void }) {
  const [text, setText] = useState("");
  const [groups, setGroups] = useState<Group[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [index, setIndex] = useState(0);
  const [card, setCard] = useState<LeftOff | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const back = useRef<Element | null>(document.activeElement);
  const items = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const picked = items[index] ?? null;

  useEffect(() => {
    input.current?.focus();
    const previous = back.current as HTMLElement | null;
    return () => previous?.focus?.();
  }, []);

  useEffect(() => {
    let live = true;
    const t = window.setTimeout(async () => {
      const r = await api().switcher({ text, current });
      if (live && !isError(r)) {
        setGroups(r.groups);
        setIndex(0);
      }
      if (live) setLoaded(true);
    }, text ? 120 : 0);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [text, current, state.counts.needs]);

  useEffect(() => {
    setCard(null);
    if (!picked || picked.run || picked.teammate) return;
    let live = true;
    api().leftOff(picked.id).then((r) => live && !isError(r) && setCard(r.card));
    return () => {
      live = false;
    };
  }, [picked?.id]);

  const jump = (item: SwitchItem | null = picked) => {
    if (!item) return;
    onClose();
    if (item.run) go({ route: "workflows", runId: item.id });
    else if (item.teammate) go({ route: "team" });
    else go({ route: "task", taskId: item.id });
  };
  const newTask = () => {
    onClose();
    go({ route: "new" });
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setIndex((i) => Math.min(items.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setIndex((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter" && e.ctrlKey) {
      e.preventDefault();
      newTask();
    } else if (e.key === "Enter") {
      e.preventDefault();
      jump();
    }
  };

  let n = -1;
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="switcher" role="dialog" aria-modal="true" aria-label="Switch tasks" onKeyDown={onKey}>
        <div className="switch-search">
          <Search />
          <input
            ref={input}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Jump to a task, search what you and your agents said, or start one"
            aria-label="Search tasks"
            role="combobox"
            aria-expanded="true"
            aria-controls="switch-list"
            aria-activedescendant={picked ? `sw-${picked.id}` : undefined}
          />
          <kbd>Ctrl K</kbd>
        </div>
        <div className="switch-body">
          <div className="switch-list" id="switch-list" role="listbox" aria-label="Tasks">
            {groups.map((g) => (
              <div key={g.id} role="group" aria-label={g.label}>
                <div className="group">{g.label}</div>
                {g.items.map((item) => {
                  n++;
                  const at = n;
                  return (
                    <button
                      key={`${g.id}:${item.id}`}
                      id={`sw-${item.id}`}
                      role="option"
                      aria-selected={at === index}
                      className="s-item"
                      tabIndex={-1}
                      onMouseEnter={() => setIndex(at)}
                      onClick={() => jump(item)}
                    >
                      <span className={`mark ${item.tier <= 1 ? "needs" : item.tier === 2 ? "working" : item.live ? "idle" : "done"}`} aria-hidden="true" />
                      <span className="grow" style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                        <span className="t ellipsis">{item.title}</span>
                        <span className="m ellipsis">
                          {item.snippet ? <Snippet text={item.snippet} /> : `${sentence(item.state)}${item.step ? ` · ${item.step}` : item.agent ? ` · ${item.agent}` : ""}${item.visitedAt ? ` · ${ago(item.visitedAt)} ago` : ""}`}
                        </span>
                      </span>
                      {at === index && <kbd>Enter</kbd>}
                    </button>
                  );
                })}
              </div>
            ))}
            {!items.length && loaded && <div className="empty"><span>{text ? "Nothing matches." : "No tasks yet."}</span></div>}
            <button className="s-item" style={{ marginTop: "auto", border: "1px dashed var(--control)" }} onClick={newTask}>
              <span aria-hidden="true">+</span>
              <span className="grow">New task{text ? ` "${text}"` : ""}…</span>
              <kbd>Ctrl Enter</kbd>
            </button>
          </div>
          <div className="left-off" aria-live="polite">
            {picked && card ? (
              <>
                <div className="row" style={{ alignItems: "baseline" }}>
                  <h2 style={{ fontSize: 18 }}>Where you left off</h2>
                  <span className="muted ellipsis">{card.title}{picked.project ? ` · ${folderName(picked.project)}` : ""}</span>
                </div>
                <dl>
                  <dt>You said</dt>
                  <dd>{card.youSaid ? <>"{card.youSaid.text}" <span className="muted">{clock(card.youSaid.at)}</span></> : <span className="muted">Nothing yet.</span>}</dd>
                  <dt>Since then</dt>
                  <dd>
                    {card.since.length ? (
                      <ul>
                        {card.since.map((l, i) => (
                          <li key={i}>{l.tone === "pass" || l.tone === "failed" ? <Chip tone={l.tone}>{l.text}</Chip> : l.text}</li>
                        ))}
                        {card.more > 0 && <li className="muted">and {card.more} more</li>}
                      </ul>
                    ) : (
                      <span className="muted">Nothing new{card.visitedAt ? ` since ${clock(card.visitedAt)}` : ""}.</span>
                    )}
                  </dd>
                  <dt>Now</dt>
                  <dd className="row">
                    <span className={`mark ${card.now.tone === "needs" ? "needs" : card.now.tone === "working" ? "working" : card.now.tone === "failed" ? "failed" : "idle"}`} aria-hidden="true" />
                    <b>{card.now.text}</b>
                  </dd>
                </dl>
                {restoreChips(card).length > 0 && (
                  <div className="box">
                    <span className="head">Jump in puts everything back where it was</span>
                    <div className="chips">{restoreChips(card).map((c) => <Chip key={c}>{c}</Chip>)}</div>
                  </div>
                )}
              </>
            ) : picked?.teammate ? (
              <>
                <div className="row" style={{ alignItems: "baseline" }}>
                  <h2 style={{ fontSize: 18 }}>{picked.owner}'s task</h2>
                  <span className="muted ellipsis">{picked.title}{picked.project ? ` · ${picked.project}` : ""}</span>
                </div>
                <dl>
                  <dt>Now</dt>
                  <dd>{picked.state}{picked.agent ? ` · ${picked.agent}` : ""}</dd>
                  {picked.branch && (
                    <>
                      <dt>Branch</dt>
                      <dd className="mono">{picked.branch}</dd>
                    </>
                  )}
                  <dt>Files</dt>
                  <dd className="mono">{picked.paths?.length ? picked.paths.join(", ") : <span className="muted">none yet</span>}</dd>
                </dl>
                <span className="hint">What {picked.owner} shares about it, and nothing more. Enter opens Team.</span>
              </>
            ) : picked?.run ? (
              <>
                <div className="row" style={{ alignItems: "baseline" }}>
                  <h2 style={{ fontSize: 18 }}>Asks you</h2>
                  <span className="muted ellipsis">{picked.title}{picked.project ? ` · ${folderName(picked.project)}` : ""}</span>
                </div>
                {picked.step && <span className="hint">{picked.step}</span>}
                <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{picked.state}</p>
                <span className="hint">Enter opens the run.</span>
              </>
            ) : (
              <span className="muted">Pick a task to see where you left off.</span>
            )}
          </div>
        </div>
        <div className="switch-foot">
          <button className="btn primary" disabled={!picked} onClick={() => jump()}>Jump in</button>
          <span className="mono muted">↑↓ move · Enter jump in · Ctrl Tab last task · Esc close</span>
        </div>
      </div>
    </div>
  );
}

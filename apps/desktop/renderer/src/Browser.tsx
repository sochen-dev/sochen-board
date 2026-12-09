/**
 * The in-app browser's interface. Everything the person must be able to
 * trust is drawn here, in the app's own page, never inside a tab: the tab
 * strip, the address bar with the page's real origin, find, and every
 * prompt (a site wanting the camera, a download, a link into another app,
 * a request to the person's network). The tab itself is a native view main
 * lays over the empty area below ("viewport"); this page only says where.
 *
 * Main owns the tabs (main/browser.mjs). This sends what the person did and
 * draws what main says.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, ago, isError, type AgentTab, type AgentTask, type BrowserPrompt, type BrowserTab, type BrowserUi, type BrowserView } from "./api";
import { ArrowLeft, ArrowRight, Clock, Close, Download, Lock, More, OpenOut, PictureInPicture, Pin, Plus, Reload, Search, SettingsIcon, Sound } from "./icons";
import { useAction } from "./ui";
import { HandoverBar, HandoverNotes } from "./Handover";

/** True while a dialog from the rest of the app is up: a native tab would be drawn over it, so the tab steps aside. */
function useCovered(): boolean {
  const [covered, setCovered] = useState(false);
  useEffect(() => {
    let timer: number | undefined;
    const check = () => setCovered(Boolean(document.querySelector(".scrim, [aria-modal='true']")));
    const later = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(check, 80);
    };
    check();
    const mo = new MutationObserver(later);
    mo.observe(document.body, { childList: true, subtree: true });
    return () => {
      mo.disconnect();
      window.clearTimeout(timer);
    };
  }, []);
  return covered;
}

const bytes = (n: number | null | undefined) => {
  if (!n) return "size not known";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
};

const LOCAL = /^(localhost|127\.|\[::1\]|0\.0\.0\.0)/;

/** The address, split into its real origin (the part that says who it is) and the rest. */
function parts(tab: BrowserTab): { origin: string; rest: string } {
  try {
    const u = new URL(tab.url);
    const rest = `${u.pathname === "/" ? "" : u.pathname}${u.search}${u.hash}`;
    return { origin: u.host, rest: rest.length > 90 ? `${rest.slice(0, 90)}…` : rest };
  } catch {
    return { origin: tab.url, rest: "" };
  }
}

type Panel = "history" | "downloads" | "settings" | null;

export function BrowserPane({ view, ui, watch = null, layout, dragging = false, onClose }: { view: BrowserView; ui: { type: BrowserUi; n: number } | null; watch?: { taskId: string; tabId: number; n: number } | null; layout: "split" | "page"; dragging?: boolean; onClose?: () => void }) {
  const { run, error, setError } = useAction();
  const [panel, setPanel] = useState<Panel>(null);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState("");
  const addressRef = useRef<HTMLInputElement>(null);
  const findRef = useRef<HTMLInputElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const tablist = useRef<HTMLDivElement>(null);
  // The narrow browser keeps its less used buttons in a row of their own, opened with More.
  const [more, setMore] = useState(false);
  const covered = useCovered();
  const active = view.tabs.find((t) => t.id === view.active) ?? null;
  const mine = view.prompts.filter((p) => p.tabId === active?.id);
  const picker = mine.find((p) => p.kind === "screen");
  // The agent tab the person is watching, if any: its tabs are a group of their own, never mixed with the person's.
  const [front, setFront] = useState<{ taskId: string; tabId: number } | null>(null);
  const frontTask: AgentTask | null = front ? (view.agent.tasks.find((t) => t.taskId === front.taskId) ?? null) : null;
  const frontTab: AgentTab | null = frontTask?.tabs.find((t) => t.id === front?.tabId) ?? null;
  useEffect(() => {
    if (watch) setFront({ taskId: watch.taskId, tabId: watch.tabId });
  }, [watch?.n]);
  const watching = Boolean(frontTask && frontTab);
  const ready = !panel && !picker && !covered && !dragging && view.age.state !== "block";
  const hasView = Boolean(!watching && active && active.url && !active.page && ready);
  const agentView = Boolean(watching && frontTab && !frontTab.discarded && ready);

  // The tab you are on stays in sight when there are more tabs than fit.
  useEffect(() => {
    tablist.current?.querySelector(".browser-tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [view.active, view.tabs.length]);

  // A browser with no tab opens one to type in.
  useEffect(() => {
    if (!view.tabs.length) api().browserOpen();
  }, [view.tabs.length]);

  // Tell main where the tab goes. It also hides it whenever something of ours must be seen.
  const lastSent = useRef("");
  const send = useCallback(() => {
    const el = viewport.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    // Only when something moved: main answers each report with the view, which would otherwise report again.
    const rect = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height), visible: hasView };
    const agentRect = { ...rect, visible: agentView, tabId: front?.tabId };
    const text = JSON.stringify([rect, agentRect]);
    if (text === lastSent.current) return;
    lastSent.current = text;
    api().browserBounds(rect);
    api().agentBrowserBounds(agentRect);
  }, [hasView, agentView, front?.tabId]);
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    let raf = 0;
    const soon = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(send);
    };
    soon();
    const ro = new ResizeObserver(soon);
    ro.observe(el);
    window.addEventListener("resize", soon);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", soon);
      cancelAnimationFrame(raf);
    };
  }, [send]);
  // Layout above the tab can move it without resizing it.
  useEffect(() => {
    const raf = requestAnimationFrame(send);
    return () => cancelAnimationFrame(raf);
  });
  useEffect(
    () => () => {
      api().browserBounds({ x: 0, y: 0, width: 0, height: 0, visible: false });
      api().agentBrowserBounds({ x: 0, y: 0, width: 0, height: 0, visible: false });
    },
    [],
  );

  // Keys main caught inside a tab, or this page's own.
  useEffect(() => {
    if (!ui) return;
    if (ui.type === "address" || ui.type === "new-tab") {
      setPanel(null);
      setEditing(true);
      setText(ui.type === "new-tab" ? "" : (active?.url ?? ""));
      setTimeout(() => {
        addressRef.current?.focus();
        addressRef.current?.select();
      }, 0);
    } else if (ui.type === "find") {
      setFindOpen(true);
      setTimeout(() => findRef.current?.select(), 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ui?.n]);

  const doTab = (spec: Parameters<ReturnType<typeof api>["browserDo"]>[0]) => run(api().browserDo({ id: active?.id, ...spec }));
  const go = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!active) return;
    setPanel(null);
    const r = await doTab({ action: "go", text });
    if (!isError(r)) {
      setEditing(false);
      addressRef.current?.blur();
    }
  };

  const stopAgent = (taskId: string) => {
    setFront(null);
    return run(api().agentBrowserDo({ action: "stop", taskId }));
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      // Esc while an agent's tab is in front stops that agent's browsing: its tabs close and its browser tools refuse until you let it back on.
      if (watching && frontTask && !findOpen && !panel && !editing) {
        e.preventDefault();
        stopAgent(frontTask.taskId);
        return;
      }
      if (findOpen) {
        setFindOpen(false);
        doTab({ action: "stopFind" });
      } else if (panel) setPanel(null);
      else if (editing) {
        setEditing(false);
        setError(null);
      }
      return;
    }
    if (!e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === "t") {
      e.preventDefault();
      setPanel(null);
      run(api().browserDo({ action: "new" }));
      setEditing(true);
      setText("");
      setTimeout(() => addressRef.current?.focus(), 0);
    } else if (k === "l") {
      e.preventDefault();
      setEditing(true);
      setText(active?.url ?? "");
      setTimeout(() => {
        addressRef.current?.focus();
        addressRef.current?.select();
      }, 0);
    } else if (k === "w" && active) {
      e.preventDefault();
      doTab({ action: "close" });
    } else if (k === "f" && active) {
      e.preventDefault();
      setFindOpen(true);
      setTimeout(() => findRef.current?.select(), 0);
    } else if (e.key === "Tab" && view.tabs.length > 1) {
      e.preventDefault();
      e.stopPropagation();
      const i = view.tabs.findIndex((t) => t.id === view.active);
      const next = view.tabs[(i + (e.shiftKey ? -1 : 1) + view.tabs.length) % view.tabs.length];
      run(api().browserDo({ action: "activate", id: next.id }));
    }
  };

  const startEdit = () => {
    setEditing(true);
    setText(active?.url ?? "");
    setTimeout(() => {
      addressRef.current?.focus();
      addressRef.current?.select();
    }, 0);
  };

  const shown = active && !editing ? parts(active) : null;
  const local = active ? LOCAL.test(shown?.origin ?? "") : false;
  const age = view.age;
  const toggle = (p: NonNullable<Panel>) => setPanel(panel === p ? null : p);
  const extras: { label: string; short: string; title: string; icon: ReactNode; disabled?: boolean; pressed?: boolean; onClick: () => void }[] = [
    { label: "Float the video (picture in picture)", short: "Float video", title: "Float the video: it keeps playing over the board", icon: <PictureInPicture />, disabled: !active?.url || Boolean(active?.page), pressed: active?.pip, onClick: () => doTab({ action: "pip" }) },
    { label: active?.pinned ? "Unpin this tab" : "Pin this tab", short: active?.pinned ? "Unpin" : "Pin", title: active?.pinned ? "Unpin this tab" : "Pin this tab: it comes back, asleep, next time", icon: <Pin />, disabled: !active?.url?.startsWith("https:"), pressed: active?.pinned, onClick: () => doTab({ action: "pin", on: !active?.pinned }) },
    { label: "Open in your browser", short: "Your browser", title: "Open this page in your own browser (for a site that will not let you sign in here)", icon: <OpenOut />, disabled: !active?.url?.startsWith("https:") || Boolean(active?.page), onClick: () => doTab({ action: "openInBrowser" }) },
    { label: "Find in page (Ctrl F)", short: "Find", title: "Find in page (Ctrl F)", icon: <Search />, disabled: !active?.url || Boolean(active?.page), onClick: () => { setFindOpen(true); setTimeout(() => findRef.current?.select(), 0); } },
    { label: "History", short: "History", title: "History, kept in memory until you quit", icon: <Clock />, pressed: panel === "history", onClick: () => toggle("history") },
    { label: "Downloads", short: "Downloads", title: "Downloads", icon: <Download />, pressed: panel === "downloads", onClick: () => toggle("downloads") },
    { label: "Browser settings and privacy", short: "Settings", title: "Settings and privacy", icon: <SettingsIcon />, pressed: panel === "settings", onClick: () => toggle("settings") },
  ];

  return (
    <div className={`browser-pane ${layout}`} onKeyDown={onKey} aria-label="Browser">
      {age.state === "warn" && (
        <div className="browser-bar warn" role="status">
          <span className="grow">
            This copy of Sochen Board is {age.days} days old{age.overridden ? " and you allowed sites to open anyway for this run" : ""}. Websites run on its built-in Chromium, which only gets security fixes with an update.
          </span>
          <button className="btn small" onClick={() => run(api().browserDo({ action: "openReleases" }))}>Open the releases page</button>
        </div>
      )}

      <div className="browser-tabs">
      <div
        className="browser-tablist"
        role="tablist"
        aria-label="Open tabs"
        ref={tablist}
        // No scrollbar: the wheel moves the strip sideways, and the tab you are on is kept in sight.
        onWheel={(e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
        }}
      >
        {view.tabs.map((t) => {
          const waiting = view.prompts.some((p) => p.tabId === t.id) || view.notices.some((n) => n.tabId === t.id);
          return (
            <div key={t.id} className={`browser-tab${t.id === view.active ? " on" : ""}${t.discarded ? " asleep" : ""}${t.pinned ? " pinned" : ""}`}>
              <button
                role="tab"
                aria-selected={t.id === view.active}
                className="browser-tab-main"
                title={`${t.title || t.origin || "New tab"}${t.discarded ? "\nAsleep: it loads again when you open it" : ""}${t.popup ? "\nOpened by another page" : ""}`}
                onClick={() => {
                  setPanel(null);
                  setFront(null);
                  run(api().browserDo({ action: "activate", id: t.id }));
                }}
              >
                {t.loading && <span className="browser-spin" aria-label="Loading" />}
                {t.audible && <Sound />}
                {waiting && <span className="browser-dot" aria-label="Waiting for you" />}
                <span className="ellipsis">{t.title || t.origin || "New tab"}</span>
              </button>
              {!t.pinned && (
                <button className="icon-btn browser-close" aria-label={`Close ${t.title || t.origin || "tab"}`} onClick={() => run(api().browserDo({ action: "close", id: t.id }))}>
                  <Close />
                </button>
              )}
            </div>
          );
        })}
      </div>
        <button className="icon-btn browser-newtab" aria-label="New tab (Ctrl T)" title="New tab (Ctrl T)" onClick={() => { setPanel(null); run(api().browserDo({ action: "new" })); setEditing(true); setText(""); setTimeout(() => addressRef.current?.focus(), 0); }}>
          <Plus />
        </button>
        {onClose && (
          <button className="btn small quiet browser-hide" onClick={onClose} title="Close the browser (Ctrl B). Open tabs go to sleep.">
            Close <kbd>Ctrl B</kbd>
          </button>
        )}
      </div>

      {view.agent.tasks.length > 0 && (
        <div className="browser-agents" role="group" aria-label="Tabs agents opened on their own">
          {view.agent.tasks.map((task) => (
            <div key={task.taskId} className={`browser-agent-group${task.stopped ? " stopped" : ""}`}>
              <span className="browser-agent-name ellipsis" title={`${task.name}${task.agent ? ` (${task.agent})` : ""}`}>{task.name}</span>
              {task.stopped ? (
                <>
                  <span className="muted">stopped</span>
                  <button className="btn small" onClick={() => run(api().agentBrowserDo({ action: "resume", taskId: task.taskId }))}>Let it browse again</button>
                </>
              ) : (
                task.tabs.map((t) => (
                  <span key={t.id} className={`browser-tab agent${front?.tabId === t.id ? " on" : ""}${t.discarded ? " asleep" : ""}`}>
                    <button
                      className="browser-tab-main"
                      title={`${t.title || t.origin}\nOpened by ${task.name}${t.discarded ? "\nAsleep: it loads again when the agent uses it" : ""}`}
                      onClick={() => {
                        setPanel(null);
                        setFront({ taskId: task.taskId, tabId: t.id });
                      }}
                    >
                      {t.loading && <span className="browser-spin" aria-label="Loading" />}
                      {t.waiting && <span className="browser-dot" aria-label="Waiting for you" />}
                      <span className="ellipsis">{t.title || t.origin || "New tab"}</span>
                    </button>
                  </span>
                ))
              )}
            </div>
          ))}
        </div>
      )}

      {(view.agent.handover?.live ?? []).map((h) => (
        <HandoverBar key={h.id} info={h} taskName={view.agent.tasks.find((t) => t.taskId === h.taskId)?.name ?? "The task"} />
      ))}
      <HandoverNotes view={view.agent.handover} />

      {watching && frontTask && frontTab && !frontTab.handover && (
        <div className="browser-bar agent" role="status" tabIndex={0} aria-label={`${frontTask.name} is browsing ${frontTab.origin}. Press Escape to stop it.`}>
          <span className="browser-agent-badge">{frontTask.agent ?? "Agent"}</span>
          <span className="grow">
            <b>{frontTask.name}</b> is browsing <b className="mono" title={frontTab.url}>{frontTab.origin}</b>
            <span className="hint"> · its own private tabs: no sign-ins, forgotten when the task ends. You can watch; your keys and mouse do not reach this page.</span>
          </span>
          <button className="btn small danger" onClick={() => stopAgent(frontTask.taskId)}>Stop agent browsing <kbd>Esc</kbd></button>
        </div>
      )}

      <div className="browser-toolbar" hidden={watching}>
        <button className="icon-btn" aria-label="Back (Alt Left)" title="Back (Alt Left)" disabled={!active?.canBack && !active?.page} onClick={() => doTab({ action: "back" })}><ArrowLeft /></button>
        <button className="icon-btn" aria-label="Forward (Alt Right)" title="Forward (Alt Right)" disabled={!active?.canForward} onClick={() => doTab({ action: "forward" })}><ArrowRight /></button>
        <button className="icon-btn" aria-label={active?.loading ? "Stop" : "Reload (Ctrl R)"} title={active?.loading ? "Stop" : "Reload (Ctrl R)"} disabled={!active?.url} onClick={() => doTab({ action: active?.loading ? "stop" : "reload" })}>{active?.loading ? <Close /> : <Reload />}</button>
        <form className="browser-address" onSubmit={go} onClick={() => !editing && startEdit()}>
          {active?.url && !editing ? (
            <>
              <span className={`browser-sec${active.secure ? "" : local ? " local" : " warn"}`} title={active.secure ? "A secure connection (https). Only the site and whoever runs it can read this." : local ? "A page on this computer" : "Not secure: anyone on the network could read or change this page"}>
                {active.secure ? <Lock /> : local ? "Local" : "Not secure"}
              </span>
              <button type="button" className="browser-origin" aria-label={`Address: ${active.url}. Click to edit (Ctrl L)`} onFocus={startEdit}>
                <b>{shown?.origin}</b>
                <span className="muted">{shown?.rest}</span>
              </button>
            </>
          ) : (
            <input
              ref={addressRef}
              className="browser-input"
              aria-label="Address or search (Ctrl L)"
              placeholder="Search, or type an address"
              value={editing ? text : ""}
              spellCheck={false}
              autoComplete="off"
              onFocus={() => !editing && startEdit()}
              onChange={(e) => setText(e.target.value)}
              onBlur={() => !error && setEditing(false)}
            />
          )}
        </form>
        <div className="browser-extras">{extras.map((x) => <button key={x.label} className="icon-btn" aria-label={x.label} title={x.title} disabled={x.disabled} aria-pressed={x.pressed} onClick={x.onClick}>{x.icon}</button>)}</div>
        <button className="icon-btn browser-more" aria-label="More" title="More: picture in picture, pin, find, history, downloads, settings" aria-expanded={more} aria-pressed={more} onClick={() => setMore(!more)}><More /></button>
      </div>
      {more && !watching && (
        // A row of its own, not a menu: a site is a native view over the page, and would cover a menu.
        <div className="browser-bar browser-extras-row" role="group" aria-label="More">
          {extras.map((x) => (
            <button key={x.label} className="btn small quiet" title={x.title} disabled={x.disabled} aria-pressed={x.pressed} onClick={x.onClick}>
              {x.icon}
              {x.short}
            </button>
          ))}
        </div>
      )}
      {error && <div className="browser-bar error-bar" role="alert">{error}</div>}

      {findOpen && active && (
        <div className="browser-bar find" role="search">
          <input
            ref={findRef}
            className="field"
            aria-label="Find in page"
            placeholder="Find in this page"
            value={findText}
            autoFocus
            onChange={(e) => {
              setFindText(e.target.value);
              doTab({ action: "find", text: e.target.value });
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                doTab({ action: "find", text: findText, forward: !e.shiftKey, next: true });
              }
            }}
          />
          <span className="muted mono">{active.find && findText ? `${active.find.ordinal} of ${active.find.matches}` : ""}</span>
          <button className="btn small" onClick={() => doTab({ action: "find", text: findText, forward: false, next: true })}>Previous</button>
          <button className="btn small" onClick={() => doTab({ action: "find", text: findText, forward: true, next: true })}>Next</button>
          <button className="icon-btn" aria-label="Close find" onClick={() => { setFindOpen(false); doTab({ action: "stopFind" }); }}><Close /></button>
        </div>
      )}

      {active?.fullscreen && (
        <div className="browser-bar warn" role="status">
          <span className="grow">{active.origin} is showing full screen inside this tab. Press Esc to leave it. Nothing it draws can replace this bar.</span>
        </div>
      )}

      {mine.filter((p) => p.kind !== "screen").map((p) => (
        <PromptBar key={p.id} p={p} />
      ))}
      {view.notices
        .filter((n) => n.tabId === active?.id)
        .map((n) => (
          <div key={n.id} className="browser-bar warn" role="alert">
            <span className="grow">
              A page on <b>{n.site ? new URL(n.site).host : "an unknown page"}</b> tried to reach <b>{n.host}</b>{n.reason.includes("this computer") ? ", a program on this computer" : ", a device on your network"}. It was blocked.
            </span>
            {n.site && <button className="btn small" onClick={() => run(api().browserDo({ action: "privateAllow", notice: n.id }))}>Allow for this site, this run</button>}
            <button className="btn small quiet" onClick={() => run(api().browserDo({ action: "dismissNotice", notice: n.id }))}>Dismiss</button>
          </div>
        ))}
      {view.tabs.some((t) => t.id !== active?.id && view.prompts.some((p) => p.tabId === t.id)) && (
        <div className="browser-bar" role="status"><span className="grow muted">Another tab is waiting for you; it has a dot.</span></div>
      )}

      <div className={`browser-frame${watching ? " agent" : ""}`}>
      <div className="browser-view" ref={viewport}>
        {watching && frontTab?.discarded ? (
          <div className="browser-panel"><h2>This tab is asleep</h2><p className="hint">Agent tabs sleep like yours when unused. It loads again when the agent uses it.</p></div>
        ) : picker ? (
          <ScreenPicker p={picker} />
        ) : panel ? (
          <PanelView panel={panel} view={view} onGo={(url) => { setPanel(null); run(api().browserDo({ action: "go", id: active?.id, text: url })); }} onClose={() => setPanel(null)} />
        ) : view.age.state === "block" ? (
          <AgePage days={view.age.days} />
        ) : active?.page ? (
          <PageNotice tab={active} view={view} />
        ) : !active?.url && !watching ? (
          <StartPage view={view} onGo={(url) => run(api().browserDo({ action: "go", id: active?.id, text: url }))} />
        ) : null}
      </div>
      </div>
    </div>
  );
}

/** Whether agents may browse on their own, and the sites that are off for them. */
function AgentSettings({ view }: { view: BrowserView }) {
  const { run, error } = useAction();
  const s = view.agent.settings;
  const [text, setText] = useState(s.deniedSites.join("\n"));
  const set = (patch: Parameters<ReturnType<typeof api>["agentBrowserSettings"]>[0]) => run(api().agentBrowserSettings(patch));
  return (
    <div className="setting-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
      <span>Let agents browse on their own</span>
      <span className="hint">
        An agent gets its own tabs, beside its task, with no sign-ins and none of your tabs. You see them live and can stop them (Esc). Each task's browser is forgotten when the task ends.
        A form sent to a public site waits for your OK. Sites that forbid automated use are off for agents: {view.agent.builtIn.join(", ")}.
      </span>
      <label className="row"><input type="checkbox" checked={s.devServer} onChange={(e) => set({ devServer: e.target.checked })} /> <span>The task's own dev server (the Run button's address)</span></label>
      <label className="row"><input type="checkbox" checked={s.publicSites} onChange={(e) => set({ publicSites: e.target.checked })} /> <span>Public sites over https (no sign-ins, nothing is sent from your accounts)</span></label>
      <span className="hint">More sites that are off for agents, one per line (they add to the list above; the built-in ones cannot be removed).</span>
      <textarea className="field mono" rows={3} aria-label="More sites that are off for agents" value={text} placeholder="example.com" onChange={(e) => setText(e.target.value)} onBlur={() => set({ deniedSites: text.split(/[\s,]+/).filter(Boolean) })} />
      {error && <span className="error">{error}</span>}
    </div>
  );
}

function PromptBar({ p }: { p: BrowserPrompt }) {
  const { run, busy } = useAction();
  const answer = (choice: string) => run(api().browserAnswer({ id: p.id, choice }));
  if (p.kind === "permission") {
    const what = (p.labels ?? []).join(" and ");
    const notify = p.kinds?.includes("notifications");
    return (
      <div className="browser-bar ask" role="alertdialog" aria-label={`${p.origin} wants to ${what}`}>
        <div className="grow">
          <div>
            {p.embedded ? (
              <>A frame from <b>{p.origin}</b>, inside <b>{p.top}</b>, wants to {what}.</>
            ) : (
              <><b>{p.origin}</b> wants to {what}.</>
            )}
          </div>
          <div className="hint">
            Allowed for this site until you quit Sochen Board, then forgotten.
            {notify ? " A site's notifications show up as system notifications and carry Sochen Board's name; they look the same as the board's own. Only allow a site you trust." : ""}
          </div>
        </div>
        <button className="btn small" disabled={busy} onClick={() => answer("deny")}>Don't allow</button>
        <button className="btn small primary" disabled={busy} onClick={() => answer("allow")}>Allow for this run</button>
      </div>
    );
  }
  if (p.kind === "download") {
    return (
      <div className="browser-bar ask" role="alertdialog" aria-label={`Save ${p.name}?`}>
        <div className="grow">
          <div>Save <b className="mono">{p.name}</b> ({bytes(p.size)}) from <b>{p.origin}</b> to your Downloads folder?</div>
          {p.risky && <div className="error">This kind of file can run programs on your computer. Keep it only if you trust {p.origin}. Sochen Board will not open it.</div>}
        </div>
        <button className="btn small" disabled={busy} onClick={() => answer("cancel")}>Cancel</button>
        <button className="btn small primary" disabled={busy} onClick={() => answer("save")}>Save</button>
      </div>
    );
  }
  if (p.kind === "external") {
    return (
      <div className="browser-bar ask" role="alertdialog" aria-label={`${p.origin} wants to open a ${p.scheme} link`}>
        <div className="grow">
          <div><b>{p.origin || "A page"}</b> wants to open a <b>{p.scheme}:</b> link in another app on this computer. Some of these run what the link says.</div>
          <div className="browser-url mono" title={p.url}>{p.url}</div>
        </div>
        <button className="btn small" disabled={busy} onClick={() => answer("cancel")}>Don't open</button>
        <button className="btn small" disabled={busy} onClick={() => answer("open")}>Open it</button>
      </div>
    );
  }
  return null;
}

/** The screen share picker, drawn here so a page cannot imitate it. "This tab" first; the board's own windows only on request. */
function ScreenPicker({ p }: { p: BrowserPrompt }) {
  const { run, busy } = useAction();
  const [board, setBoard] = useState(false);
  const answer = (choice: string) => run(api().browserAnswer({ id: p.id, choice }));
  const tile = (s: { id: string; name: string; thumb: string | null }) => (
    <button key={s.id} className="browser-share" disabled={busy} onClick={() => answer(`source:${s.id}`)}>
      {s.thumb ? <img src={s.thumb} alt="" /> : <span className="browser-share-blank" />}
      <span className="ellipsis">{s.name || s.id}</span>
    </button>
  );
  return (
    <div className="browser-panel" role="alertdialog" aria-label={`${p.origin} wants to share your screen`}>
      <h2>{p.origin} wants to share your screen</h2>
      <p className="sub">Choose what it may see{p.audio ? " (it also asked for sound)" : ""}. Nothing is shared until you choose.</p>
      <div className="row wrap">
        <button className="btn primary" disabled={busy} onClick={() => answer("tab")}>This tab only</button>
        <button className="btn quiet" disabled={busy} onClick={() => answer("cancel")}>Don't share</button>
      </div>
      {p.choices && p.choices.length > 0 && <div className="browser-shares">{p.choices.map(tile)}</div>}
      {p.board && p.board.length > 0 && (
        <>
          <button className="link" onClick={() => setBoard(!board)}>{board ? "Hide Sochen Board's own windows" : "Show Sochen Board's own windows"}</button>
          {board && (
            <>
              <p className="error">These show your diffs, prompts and approvals. Share them only on purpose.</p>
              <div className="browser-shares">{p.board.map(tile)}</div>
            </>
          )}
        </>
      )}
    </div>
  );
}

function StartPage({ view, onGo }: { view: BrowserView; onGo: (url: string) => void }) {
  const pinned = view.settings.pinned;
  return (
    <div className="browser-panel">
      <h2>New tab</h2>
      <p className="sub">Type an address or something to search for above. Sites open beside your agents, not in another window.</p>
      {pinned.length > 0 && (
        <div className="browser-links">
          {pinned.map((u) => (
            <button key={u} className="btn" onClick={() => onGo(u)}>{new URL(u).host}</button>
          ))}
        </div>
      )}
      <p className="hint">Signed-in sessions, history and the cache are kept in memory only. They are forgotten when you quit Sochen Board. Agents do not see or drive these tabs. Agents that browse on their own get tabs of their own, in a group above, with no sign-ins.</p>
    </div>
  );
}

function PageNotice({ tab, view }: { tab: BrowserTab; view: BrowserView }) {
  const { run, busy } = useAction();
  const page = tab.page!;
  const act = (spec: Parameters<ReturnType<typeof api>["browserDo"]>[0]) => run(api().browserDo({ id: tab.id, ...spec }));
  if (page.kind === "http") {
    return (
      <div className="browser-panel" role="alert">
        <h2>This site does not use a secure connection</h2>
        <p><b>{page.origin}</b> is an http address. Anyone on the network could read or change what you send and what comes back.</p>
        <p className="hint">Sochen Board opens https sites only. You can open this one anyway until you quit.</p>
        <div className="row"><button className="btn" disabled={busy} onClick={() => act({ action: "dismissPage" })}>Go back</button><button className="btn" disabled={busy} onClick={() => act({ action: "httpAllow" })}>Open {page.origin} anyway, this run</button></div>
      </div>
    );
  }
  if (page.kind === "age") return <AgePage days={view.age.days} />;
  return (
    <div className="browser-panel" role="alert">
      <h2>{page.title ?? "This address is not opened"}</h2>
      <p>{page.message}</p>
      {page.url && <p className="mono browser-url">{page.url}</p>}
      {page.detail && <p className="hint mono">{page.detail}</p>}
      <div className="row"><button className="btn" disabled={busy} onClick={() => act({ action: "dismissPage" })}>Close this page</button>{page.kind === "error" && <button className="btn primary" disabled={busy} onClick={() => act({ action: "reload" })}>Try again</button>}</div>
    </div>
  );
}

function AgePage({ days }: { days: number | null }) {
  const { run, busy } = useAction();
  return (
    <div className="browser-panel" role="alert">
      <h2>Update Sochen Board before opening sites</h2>
      <p>This copy is {days} days old. Websites run on its built-in Chromium, which gets its security fixes only with an update, so it opens no site until it is updated.</p>
      <p className="hint">This check uses the date the app was built; it needs no network.</p>
      <div className="row">
        <button className="btn primary" disabled={busy} onClick={() => run(api().browserDo({ action: "openReleases" }))}>Open the releases page</button>
        <button className="btn" disabled={busy} onClick={() => run(api().browserDo({ action: "ageOverride" }))}>Open sites anyway, this run</button>
      </div>
    </div>
  );
}

function PanelView({ panel, view, onGo, onClose }: { panel: Exclude<Panel, null>; view: BrowserView; onGo: (url: string) => void; onClose: () => void }) {
  if (panel === "history") return <HistoryPanel onGo={onGo} onClose={onClose} />;
  if (panel === "downloads") return <DownloadsPanel view={view} onClose={onClose} />;
  return <SettingsPanel view={view} onClose={onClose} />;
}

function HistoryPanel({ onGo, onClose }: { onGo: (url: string) => void; onClose: () => void }) {
  const [items, setItems] = useState<{ url: string; title: string; at: string }[] | null>(null);
  const { run } = useAction();
  const load = useCallback(() => api().browserHistory().then((r) => setItems(isError(r) ? [] : r.history)), []);
  useEffect(() => {
    load();
  }, [load]);
  return (
    <div className="browser-panel scroll">
      <div className="row"><h2 className="grow">History</h2><button className="btn small" onClick={onClose}>Done</button></div>
      <p className="hint">Kept in memory only, because sign-ins here are forgotten when you quit. It is not stored or sent anywhere, and it is gone when you quit Sochen Board.</p>
      <div className="row"><button className="btn small danger" onClick={async () => { await run(api().browserDo({ action: "clearHistory" })); load(); }}>Clear history</button></div>
      {items?.length === 0 && <p className="muted">Nothing yet.</p>}
      <ul className="browser-list">
        {items?.map((h) => (
          <li key={`${h.at}${h.url}`}>
            <button className="link" onClick={() => onGo(h.url)}>{h.title || h.url}</button>
            <span className="muted mono ellipsis">{h.url}</span>
            <span className="muted">{ago(h.at)} ago</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function DownloadsPanel({ view, onClose }: { view: BrowserView; onClose: () => void }) {
  const { run } = useAction();
  return (
    <div className="browser-panel scroll">
      <div className="row"><h2 className="grow">Downloads</h2><button className="btn small" onClick={onClose}>Done</button></div>
      <p className="hint">Files are saved to your Downloads folder, only after you say yes, and Sochen Board never opens them for you.</p>
      {view.downloads.length === 0 && <p className="muted">None this run.</p>}
      <ul className="browser-list">
        {view.downloads.map((d) => (
          <li key={d.id}>
            <span className="mono">{d.name}</span>
            <span className="muted">{d.state === "saving" ? `${bytes(d.received)} of ${bytes(d.size)}` : d.state === "done" ? bytes(d.received || d.size) : d.state === "asking" ? "waiting for you" : d.state}{d.origin ? ` · from ${d.origin}` : ""}</span>
            {d.error && <span className="error">{d.error}</span>}
            {d.state === "done" && <button className="btn small" onClick={() => run(api().browserDo({ action: "showDownload", download: d.id }))}>Show in folder</button>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function SettingsPanel({ view, onClose }: { view: BrowserView; onClose: () => void }) {
  const { run, error } = useAction();
  const s = view.settings;
  const [custom, setCustom] = useState(s.searchCustom ?? "");
  const [cleared, setCleared] = useState(false);
  const [confirmOut, setConfirmOut] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const set = (patch: Parameters<ReturnType<typeof api>["browserSettings"]>[0]) => run(api().browserSettings(patch));
  const num = (value: string, fallback: number) => (Number.isFinite(Number(value)) && value !== "" ? Number(value) : fallback);
  const ageText = useMemo(() => (view.age.days === null ? "Running from source: no build date." : `This build is ${view.age.days} days old.`), [view.age.days]);
  return (
    <div className="browser-panel scroll">
      <div className="row"><h2 className="grow">Browser settings and privacy</h2><button className="btn small" onClick={onClose}>Done</button></div>
      <div className="setting-row">
        <span className="label"><span>Search with</span><span className="hint">What the address bar uses for words that are not an address. Nothing is sent until you search.</span></span>
        <select className="field" aria-label="Search engine" value={s.searchEngine} onChange={(e) => set({ searchEngine: e.target.value })}>
          {view.engines.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
          <option value="custom">Your own address</option>
        </select>
      </div>
      {s.searchEngine === "custom" || custom ? (
        <div className="setting-row">
          <span className="label"><span>Your search address</span><span className="hint">https only, with %s where the words go.</span></span>
          <input className="field mono" aria-label="Search address" value={custom} placeholder="https://example.com/search?q=%s" onChange={(e) => setCustom(e.target.value)} onBlur={() => set({ searchEngine: "custom", searchCustom: custom })} />
        </div>
      ) : null}
      <div className="setting-row">
        <span className="label"><span>Put a tab to sleep after</span><span className="hint">Minutes hidden before its page is let go; it loads again when shown. 0 never. A page that is playing sound or floating is kept.</span></span>
        <input className="field" type="number" min={0} max={240} aria-label="Minutes before a hidden tab sleeps" value={s.discardMinutes} onChange={(e) => set({ discardMinutes: num(e.target.value, s.discardMinutes) })} style={{ width: 80 }} />
      </div>
      <div className="setting-row">
        <span className="label"><span>Live tabs at most</span><span className="hint">Opening more puts the longest-unused tab to sleep.</span></span>
        <input className="field" type="number" min={2} max={20} aria-label="Most live tabs" value={s.maxTabs} onChange={(e) => set({ maxTabs: num(e.target.value, s.maxTabs) })} style={{ width: 80 }} />
      </div>
      <AgentSettings view={view} />
      <div className="setting-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
        <span>What stays on this computer</span>
        <span className="hint">
          Nothing about your sign-ins. Cookies, saved sites' data, the cache and history are in memory and are forgotten when you quit Sochen Board, so you sign in again each time. Only the pinned addresses you choose and these settings are saved. Agents have no way to use or read this browser. {ageText}
        </span>
      </div>
      <div className="setting-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
        <span>Allowed for this run</span>
        {view.remembered.length === 0 && view.allowed.http.length === 0 && view.allowed.sites.length === 0 && <span className="hint">Nothing. A site is asked each time you start the board.</span>}
        <ul className="browser-list">
          {view.remembered.map((r) => (
            <li key={r.key}>
              <span>{r.origin}{r.top !== r.origin ? ` (in ${r.top})` : ""}: {r.kind}</span>
              <span className="muted">{r.value === "allow" ? "allowed" : "refused"}</span>
              <button className="btn small" onClick={() => run(api().browserDo({ action: "revoke", key: r.key }))}>Ask again</button>
            </li>
          ))}
          {view.allowed.http.map((o) => <li key={o}><span>{new URL(o).host} may open over http</span></li>)}
          {view.allowed.sites.map((o) => <li key={o}><span>{new URL(o).host} may reach your network</span></li>)}
        </ul>
      </div>
      <div className="setting-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
        <span>Sign out of all sites</span>
        <span className="hint">Removes every site's cookies, saved site data and cache from this browser, so each site asks you to sign in again. Open pages reload. History and your answers above stay. Sochen Board's own windows are not affected.</span>
        <div className="row">
          {!confirmOut ? (
            <button className="btn" onClick={() => { setSignedOut(false); setConfirmOut(true); }}>Sign out of all sites…</button>
          ) : (
            <>
              <span>Sign out of every site?</span>
              <button className="btn danger" onClick={async () => { const r = await run(api().browserDo({ action: "signOutAll" })); setConfirmOut(false); if (!isError(r)) setSignedOut(true); }}>Sign out</button>
              <button className="btn quiet" onClick={() => setConfirmOut(false)}>Cancel</button>
            </>
          )}
          {signedOut && <span className="muted">Signed out of all sites.</span>}
        </div>
      </div>
      <div className="setting-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
        <span>Clear browsing data</span>
        <span className="hint">Signs you out of every site, and removes cookies, site storage, the cache, service workers, history, and the answers above. Open tabs stay open.</span>
        <div className="row"><button className="btn danger" onClick={async () => { const r = await run(api().browserDo({ action: "clearData" })); if (!isError(r)) setCleared(true); }}>Clear everything</button>{cleared && <span className="muted">Cleared.</span>}</div>
        {error && <span className="error">{error}</span>}
      </div>
    </div>
  );
}

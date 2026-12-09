/**
 * The desktop window: our own title bar (mark, breadcrumb, Ctrl K, the
 * window buttons), a 232 px sidebar on every screen, and the page.
 * Keyboard: Ctrl K switch, Ctrl N new task, Ctrl Tab the last task,
 * Ctrl 1 to 9 the sections.
 */
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, duration, folderName, isError, monogram, repoOf, stepLine, type AppState, type Go, type Route } from "./api";
import { useBrowser } from "./useBrowser";
import { ConfirmHost } from "./Confirm";
import {
  AgentsIcon, BrowserIcon, Close, FactoryIcon, InboxIcon, Mark, Maximize, Minimize, NeedsIcon, PlugIcon, Plus, RepoIcon, Restore, Search, TeamIcon, ThreadsIcon, TimelineIcon, WorkflowIcon,
} from "./icons";
import { NeedsYou } from "./pages/NeedsYou";
import { Threads } from "./pages/Threads";
import { TimelinePage } from "./pages/Timeline";
import { Workspace } from "./pages/Workspace";
import { Switcher } from "./Switcher";
import { StateMark } from "./ui";
import { UpdateBanner } from "./Updates";
import { CiMark } from "./Ci";
import { Avatar } from "./SochenAccount";
import { ChunkGuard } from "./ChunkGuard";
import { LimitMeter } from "./pages/Limits";

// Pages opened now and then load when first opened; the timeline, a task, Needs you and Threads come with the window.
const BrowserPane = lazy(() => import("./Browser").then((m) => ({ default: m.BrowserPane })));
const Accounts = lazy(() => import("./pages/Accounts").then((m) => ({ default: m.Accounts })));
const FactoryPage = lazy(() => import("./pages/Factory").then((m) => ({ default: m.FactoryPage })));
const Integrations = lazy(() => import("./pages/Integrations").then((m) => ({ default: m.Integrations })));
const TeamPage = lazy(() => import("./pages/Team").then((m) => ({ default: m.TeamPage })));
const Workflows = lazy(() => import("./pages/Workflows").then((m) => ({ default: m.Workflows })));
const NewTask = lazy(() => import("./pages/NewTask").then((m) => ({ default: m.NewTask })));
const Repos = lazy(() => import("./pages/Repos").then((m) => ({ default: m.Repos })));
const Setup = lazy(() => import("./Setup").then((m) => ({ default: m.Setup })));
const InboxPage = lazy(() => import("./pages/Inbox").then((m) => ({ default: m.InboxPage })));

export type Nav = { route: Route; taskId?: string | null; runId?: string | null; prefill?: string; agent?: string; from?: boolean; start?: boolean; address?: string | null };
export type Navigate = (to: Nav) => void;

const SECTIONS: { route: Route; label: string; icon: () => React.ReactElement; key: string }[] = [
  { route: "timeline", label: "Timeline", icon: TimelineIcon, key: "1" },
  { route: "needs", label: "Needs you", icon: NeedsIcon, key: "2" },
  { route: "inbox", label: "Inbox", icon: InboxIcon, key: "i" },
  { route: "threads", label: "Threads", icon: ThreadsIcon, key: "3" },
  { route: "workflows", label: "Workflows", icon: WorkflowIcon, key: "4" },
  { route: "repos", label: "Repos", icon: RepoIcon, key: "5" },
  { route: "team", label: "Team", icon: TeamIcon, key: "6" },
  { route: "accounts", label: "Agents and settings", icon: AgentsIcon, key: "7" },
  { route: "integrations", label: "Integrations", icon: PlugIcon, key: "8" },
  { route: "factory", label: "Factory", icon: FactoryIcon, key: "9" },
  // No number key: Ctrl B opens the browser beside the page you are on.
  { route: "browser", label: "Browser", icon: BrowserIcon, key: "" },
];

function TitleBar({ state, nav, onJump, dock, onBrowser, agentsBrowsing = false }: { state: AppState; nav: Nav; onJump: () => void; dock: boolean; onBrowser: () => void; agentsBrowsing?: boolean }) {
  const [maximized, setMaximized] = useState(state.window.maximized);
  useEffect(() => api().onWindow((w) => setMaximized(w.maximized)), []);
  const task = nav.taskId ? state.sessions.find((s) => s.id === nav.taskId) ?? state.history.find((h) => h.id === nav.taskId) : null;
  const here =
    nav.route === "task" && task
      ? ["name" in task ? task.name : task.title]
      : nav.route === "timeline"
        ? []
        : [SECTIONS.find((s) => s.route === nav.route)?.label ?? (nav.route === "new" ? "New task" : "Settings")];
  const repo = nav.route === "task" && task ? folderName("cwd" in task ? repoOf(task) : task.project) : null;
  return (
    <header className="titlebar">
      <div className="brand">
        <Mark />
        <span>Sochen Board</span>
      </div>
      <nav className="crumbs" aria-label="Breadcrumb">
        {state.settings.setupDone === false ? (
          <span className="here">Setup</span>
        ) : here.length ? (
          <>
            <button onClick={() => window.dispatchEvent(new CustomEvent("sochen:go", { detail: { route: "timeline" } }))}>Timeline</button>
            {repo && (
              <>
                <span aria-hidden="true">/</span>
                <span className="mono">{repo}</span>
              </>
            )}
            <span aria-hidden="true">/</span>
            <span className="here ellipsis" aria-current="page">{here[0]}</span>
          </>
        ) : (
          <span className="here">Timeline</span>
        )}
      </nav>
      {state.settings.setupDone !== false && (
        <button className="jump" onClick={onJump} aria-label="Jump to a task, or start one (Ctrl K)">
          <Search />
          <span className="grow">Jump to a task, or start one</span>
          <kbd>Ctrl K</kbd>
        </button>
      )}
      {state.settings.setupDone !== false && (
        <button className="icon-btn" aria-label={`Browser (Ctrl B)${agentsBrowsing ? ", an agent is browsing" : ""}`} aria-pressed={dock || nav.route === "browser"} title={agentsBrowsing ? "An agent is browsing. Browser beside your agents (Ctrl B)" : "Browser beside your agents (Ctrl B)"} onClick={onBrowser}><BrowserIcon />{agentsBrowsing && <span className="browser-dot agent" aria-hidden="true" />}</button>
      )}
      {(state.me.name || state.me.sochenAccount.connected) && (
        <span className="user ellipsis" title="Your name, as teammates see it. Change it in Settings.">
          {state.me.sochenAccount.connected && <Avatar profile={state.me.sochen} name={state.me.name} />}
          {state.me.name}
        </span>
      )}
      <div className="winctl">
        <button aria-label="Minimize" title="Minimize" onClick={() => api().minimize()}><Minimize /></button>
        <button aria-label={maximized ? "Restore" : "Maximize"} title={maximized ? "Restore" : "Maximize"} onClick={() => api().maximize()}>
          {maximized ? <Restore /> : <Maximize />}
        </button>
        <button className="close" aria-label="Close to the tray" title="Close to the tray" onClick={() => api().closeWindow()}><Close /></button>
      </div>
    </header>
  );
}

function Sidebar({ state, nav, go }: { state: AppState; nav: Nav; go: Navigate }) {
  const live = state.sessions.length;
  const running = state.runs.filter((r) => r.status === "running" || r.status === "queued").length;
  const lines = state.factories?.factories ?? [];
  const counts: Partial<Record<Route, number>> = {
    threads: live,
    workflows: running,
    repos: state.repos.length,
    team: state.team?.team?.members.length ?? 0,
    factory: lines.reduce((n, f) => n + f.items.filter((i) => i.status === "running").length, 0),
  };
  const showTasks = nav.route === "task" || nav.route === "threads";
  const byRepo = useMemo(() => {
    const groups = new Map<string, AppState["sessions"]>();
    // A helper sits right under the task it belongs to.
    const ids = new Set(state.sessions.map((s) => s.id));
    const ordered = state.sessions.filter((s) => !s.helperOf || !ids.has(s.helperOf.id)).flatMap((s) => [s, ...state.sessions.filter((h) => h.helperOf?.id === s.id)]);
    for (const s of ordered) {
      const repo = folderName(repoOf(s));
      groups.set(repo, [...(groups.get(repo) ?? []), s]);
    }
    return [...groups];
  }, [state.sessions]);
  const u = state.usage;
  return (
    <nav className="sidebar" aria-label="Sidebar">
      <button className="new-task" title="New task (Ctrl N)" onClick={() => go({ route: "new" })}>
        <Plus />
        <span className="grow">New task</span>
        <kbd className="muted">Ctrl N</kbd>
      </button>
      <div className="nav">
        {SECTIONS.map(({ route, label, icon: Icon }) => (
          <button key={route} title={label} aria-current={nav.route === route || (route === "threads" && nav.route === "task") ? "page" : undefined} onClick={() => go({ route })}>
            <Icon />
            <span className="grow">{label}</span>
            {route === "needs" && state.counts.needs > 0 && <span className="badge" aria-label={`${state.counts.needs} need you`}>{state.counts.needs}</span>}
            {route === "inbox" && (state.inbox?.unread ?? 0) > 0 && <span className="count" aria-label={`${state.inbox!.unread} unread`}>{state.inbox!.unread}</span>}
            {route !== "needs" && route !== "inbox" && counts[route] ? <span className="count">{counts[route]}</span> : null}
          </button>
        ))}
      </div>
      {showTasks &&
        byRepo.map(([repo, sessions]) => (
          <div key={repo} className="side-list" aria-label={`Tasks in ${repo}`}>
            <span className="nav-head mono">{repo}</span>
            {sessions.map((s) => (
              <button key={s.id} style={s.helperOf ? { paddingLeft: 22 } : undefined} aria-current={nav.taskId === s.id ? "true" : undefined} title={[s.name, s.helperOf ? `Helper for ${s.helperOf.name}` : null, stepLine(s.step)].filter(Boolean).join("\n")} onClick={() => go({ route: "task", taskId: s.id })}>
                <StateMark s={s} />
                <span className="grow ellipsis">{s.name}</span>
                {state.ci?.tasks[s.id] && <CiMark state={state.ci.tasks[s.id].state} />}
                {s.verified?.verdict === "red" ? <span className="error" style={{ whiteSpace: "nowrap" }}>red</span> : <span className="count mono">{monogram(s.agentLabel)}</span>}
              </button>
            ))}
          </div>
        ))}
      <div className="usage" aria-label="Today">
        <LimitMeter limits={state.limits} onOpen={() => go({ route: "accounts" })} />
        <span>Today, from the journal</span>
        <span className="line"><span>Agent time</span><span className="mono">{u.agentMs ? duration(u.agentMs) : "none yet"}</span></span>
        <span className="line"><span>Turns · green</span><span className="mono">{u.turns} · {u.green}</span></span>
        <span className="line"><span>Merged</span><span className="mono">{u.merged}</span></span>
        {u.costUsd !== null && (
          <span className="line"><span>Cost, as Claude Code reports it</span><span className="mono">${u.costUsd.toFixed(2)}</span></span>
        )}
      </div>
    </nav>
  );
}

export function Shell({ state }: { state: AppState }) {
  const [nav, setNav] = useState<Nav>({ route: "timeline" });
  const [switching, setSwitching] = useState(false);
  // The browser: a split beside the page you are on (Ctrl B), or a page of its own.
  const [dock, setDock] = useState(false);
  const [dockWidth, setDockWidth] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);
  const { view: browserView, ui: browserUi, watch: browserWatch } = useBrowser();
  const widthRef = useRef(0);

  const go = useCallback<Navigate>((to) => {
    setSwitching(false);
    setNav(to);
  }, []);

  // Where the main process sends the window: a notification, the tray.
  useEffect(() => {
    const off = api().onGo((g: Go) => {
      if (g.taskId) go({ route: "task", taskId: g.taskId });
      else if (g.runId) go({ route: "workflows", runId: g.runId });
      else if (g.route) go({ route: g.route });
    });
    const onCrumb = (e: Event) => go((e as CustomEvent).detail);
    window.addEventListener("sochen:go", onCrumb);
    return () => {
      off();
      window.removeEventListener("sochen:go", onCrumb);
    };
  }, [go]);

  const toggleBrowser = useCallback(() => {
    if (nav.route === "browser") go({ route: "timeline" });
    else setDock((d) => !d);
  }, [go, nav.route]);
  // Ctrl B pressed while a site has the keyboard arrives from main.
  useEffect(() => {
    if (browserUi?.type === "toggle") toggleBrowser();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browserUi?.n]);
  // An agent opened a tab: the browser opens beside the page so the person can watch (unless it is already a page of its own).
  useEffect(() => {
    if (browserWatch && nav.route !== "browser") setDock(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browserWatch?.n]);
  useEffect(() => {
    if (dock && browserView && dockWidth === null) setDockWidth(browserView.settings.dockWidth);
  }, [dock, browserView, dockWidth]);

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = dockWidth ?? 520;
    const max = () => Math.max(320, Math.min(1400, window.innerWidth - 232 - 360));
    setResizing(true);
    const move = (ev: PointerEvent) => {
      const w = Math.round(Math.min(max(), Math.max(320, startW + (startX - ev.clientX))));
      widthRef.current = w;
      setDockWidth(w);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setResizing(false);
      if (widthRef.current) api().browserSettings({ dockWidth: widthRef.current });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const nudgeResize = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const w = Math.round(Math.min(1400, Math.max(320, (dockWidth ?? 520) + (e.key === "ArrowLeft" ? 24 : -24))));
    setDockWidth(w);
    api().browserSettings({ dockWidth: w });
  };

  useEffect(() => {
    const onKey = async (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === "b" && !e.shiftKey) {
        e.preventDefault();
        toggleBrowser();
      } else if (key === "k") {
        e.preventDefault();
        setSwitching((v) => !v);
      } else if (key === "n" && !e.shiftKey) {
        e.preventDefault();
        go({ route: "new" });
      } else if (e.key === "Tab") {
        // With the keyboard in the browser, Ctrl Tab moves between its tabs instead.
        if ((e.target as Element | null)?.closest?.(".browser-pane")) return;
        e.preventDefault();
        const last = await api().uiLast(nav.route === "task" ? (nav.taskId ?? null) : null);
        if (!isError(last) && last.taskId) go({ route: "task", taskId: last.taskId });
      } else if (/^[1-9]$/.test(e.key) || (key === "i" && !e.shiftKey)) {
        // Each section's own key: Ctrl 1 to 9, and Ctrl I for the inbox.
        const section = SECTIONS.find((s) => s.key === key);
        if (!section) return;
        e.preventDefault();
        go({ route: section.route });
      } else if (e.key === ",") {
        e.preventDefault();
        go({ route: "settings" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, nav, toggleBrowser]);

  let page: React.ReactNode;
  switch (nav.route) {
    case "needs":
      page = <NeedsYou state={state} go={go} />;
      break;
    case "threads":
      page = <Threads state={state} go={go} />;
      break;
    case "inbox":
      page = <InboxPage key={nav.address ?? "inbox"} state={state} go={go} address={nav.address ?? null} />;
      break;
    case "task":
      page = nav.taskId ? <Workspace key={nav.taskId} state={state} taskId={nav.taskId} go={go} /> : <Threads state={state} go={go} />;
      break;
    case "workflows":
      page = <Workflows state={state} runId={nav.runId ?? null} go={go} />;
      break;
    case "repos":
      page = <Repos state={state} go={go} />;
      break;
    case "team":
      page = <TeamPage state={state} go={go} />;
      break;
    case "accounts":
    case "settings":
      page = <Accounts state={state} section={nav.route} go={go} />;
      break;
    case "integrations":
      page = <Integrations go={go} />;
      break;
    case "browser":
      page = browserView ? <BrowserPane view={browserView} ui={browserUi} watch={browserWatch} layout="page" /> : null;
      break;
    case "factory":
      page = <FactoryPage key={nav.start ? "start" : "list"} state={state} go={go} start={nav.start} />;
      break;
    case "new":
      page = <NewTask key={nav.from ? "from" : nav.agent ? `with-${nav.agent}` : "new"} state={state} go={go} prefill={nav.prefill} agent={nav.agent} from={nav.from} />;
      break;
    default:
      page = <TimelinePage state={state} go={go} />;
  }

  return (
    <ConfirmHost user={state.me.name} platform={state.platform}>
      <div className="app">
        <TitleBar state={state} nav={nav} onJump={() => setSwitching(true)} dock={dock} onBrowser={toggleBrowser} agentsBrowsing={Boolean(browserView?.agent.tasks.some((t) => t.tabs.length > 0))} />
        <UpdateBanner updates={state.updates} />
        {state.settings.setupDone === false ? (
          <div className="body">
            <main className="content" id="main"><ChunkGuard><Suspense fallback={null}><Setup state={state} go={go} /></Suspense></ChunkGuard></main>
          </div>
        ) : (
          // With the browser docked beside the page, the sidebar becomes a rail of icons so the page keeps its room.
          <div className={`body${dock && browserView && nav.route !== "browser" ? " docked" : ""}`}>
            <Sidebar state={state} nav={nav} go={go} />
            <main className="content" id="main"><ChunkGuard><Suspense fallback={null}>{page}</Suspense></ChunkGuard></main>
            {dock && browserView && nav.route !== "browser" && (
              <>
                <div className="dock-resize" role="separator" aria-orientation="vertical" aria-label="Resize the browser (arrow keys)" tabIndex={0} onPointerDown={startResize} onKeyDown={nudgeResize} />
                <aside className="browser-dock" style={{ width: dockWidth ?? browserView.settings.dockWidth }} aria-label="Browser">
                  <ChunkGuard><Suspense fallback={null}><BrowserPane view={browserView} ui={browserUi} watch={browserWatch} layout="split" dragging={resizing} onClose={() => setDock(false)} /></Suspense></ChunkGuard>
                </aside>
              </>
            )}
          </div>
        )}
        {switching && <Switcher state={state} current={nav.route === "task" ? (nav.taskId ?? null) : null} go={go} onClose={() => setSwitching(false)} />}
      </div>
    </ConfirmHost>
  );
}

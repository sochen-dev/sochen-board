/**
 * One task: the thread with its agent on the left, its worktree's diff,
 * its dev server's output and its preview on the right. Comments on a
 * diff line go to the agent. Where you were (tab, scroll, diff position,
 * unsent comments) is kept in the store and put back when you return.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { drawPacer } from "../../../shared/draw-pace.mjs";
import { applyThread } from "../../../shared/thread-ops.mjs";
import { HandoverPanel } from "../Handover";
import { api, clock, folderName, isError, stepLine, type AgentRecord, type AppState, type CellView, type DiffFile, type PartView, type Session, type TaskUi, type ThreadCard, type ThreadLog, type ThreadMessage } from "../api";
import { useConfirm } from "../Confirm";
import { CI_LABEL, CiMark, CiPane } from "../Ci";
import { Caret, Code, External, Merge, Play, Stop } from "../icons";
import { QueueEditor } from "../Queue";
import { AttachThread, SlackPostBack, type Attached } from "../Slack";
import { SlackStatusBox } from "../SlackMentions";
import type { Navigate } from "../Shell";
import { AgentChip, Chip, Evidence, ONLY_YOU, OverlapNote, forAutomation, useAction } from "../ui";
import { HandOffDialog } from "../Handoff";
import { SwitchAgent, SwitchOffer } from "../Switch";
import { CrewLines } from "../Crew";
import { CardBlock, CardScopeContext, FinishedHelpers, comparedIn } from "../Cards";
import { McpAppBlock } from "../McpApp";
import { useBrowser } from "../useBrowser";
import { LINE, diffRows, rowAt, rowTops, widest, type DiffRow } from "../../../shared/diff-rows.mjs";

type Tab = "diff" | "terminal" | "preview" | "ci" | "browser";

/** Save a patch of this task's UI state (the main process coalesces writes). */
const save = (id: string, patch: Partial<Record<keyof TaskUi, unknown>>) => api().uiSet(id, patch);

/**
 * One line for a run of tool calls: "Read 2 files, edited 1 file, ran 1 command". Only finished
 * calls are told as done; one still running or waiting for your answer is "under way".
 */
function toolsSummary(all: NonNullable<PartView["tool"]>[]) {
  const going = all.filter((t) => t.status === "in_progress" || t.status === "pending").length;
  const tools = all.filter((t) => t.status !== "in_progress" && t.status !== "pending");
  const n = (group: string) => tools.filter((t) => (t.group ?? "other") === group).length;
  const count = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  const parts: string[] = [];
  if (n("read")) parts.push(`read ${count(n("read"), "file")}`);
  if (n("edit")) parts.push(`edited ${count(n("edit"), "file")}`);
  if (n("run")) parts.push(`ran ${count(n("run"), "command")}`);
  if (n("search")) parts.push(n("search") === 1 ? "searched once" : `searched ${n("search")} times`);
  if (n("web")) parts.push(`looked up ${count(n("web"), "page")}`);
  if (n("helper")) parts.push(`asked ${count(n("helper"), "helper agent")}`);
  const other = n("other") + n("plan");
  if (other) parts.push(`${count(other, "other step")}`);
  if (going) parts.push(`${count(going, "step")} under way`);
  const text = parts.join(", ");
  return text ? text[0].toUpperCase() + text.slice(1) : "Worked";
}

const CHUNK_LINES = 200; // lines per element of a long reply
const FIRST_CHUNKS = 3; // shown at first: the newest 600 lines
const MORE_CHUNKS = 10; // each "show earlier": 2,000 more

function lineCount(text: string) {
  let n = 1;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) n++;
  return n;
}

/** Where each run of CHUNK_LINES lines starts, found without splitting the text into lines. */
function chunkStarts(text: string) {
  const starts = [0];
  let lines = 0;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) {
    if (++lines % CHUNK_LINES === 0 && at + 1 < text.length) starts.push(at + 1);
  }
  return starts;
}

/**
 * A reply, in elements of 200 lines (each laid out only on screen), and
 * only the newest 600 lines at first: a reply of 20,000 lines is one click
 * per 2,000 earlier ones away, instead of one text node the page lays out
 * and paints whole on every change.
 */
/**
 * "Show earlier" goes away once nothing is hidden. Focus then moves to the
 * reply it opened, not to the page body, so the keyboard keeps its place.
 */
function useShowEarlier() {
  const [extra, setExtra] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    if (box.current && !box.current.querySelector(".show-earlier")) box.current.focus();
  });
  const more = () => {
    refocus.current = true;
    setExtra((n) => n + 1);
  };
  return { extra, more, box };
}

function Reply({ text }: { text: string }) {
  const { extra, more, box } = useShowEarlier();
  const starts = useMemo(() => chunkStarts(text), [text]);
  const shown = Math.min(starts.length, FIRST_CHUNKS + extra * MORE_CHUNKS);
  const first = starts.length - shown;
  if (starts.length === 1) return <div className="reply">{text}</div>;
  const hiddenLines = first * CHUNK_LINES;
  return (
    <div className="reply-chunks" ref={box} tabIndex={-1}>
      {first > 0 && (
        <button className="btn small quiet show-earlier" onClick={more}>
          Show {Math.min(hiddenLines, MORE_CHUNKS * CHUNK_LINES).toLocaleString()} earlier lines ({hiddenLines.toLocaleString()} hidden)
        </button>
      )}
      {starts.slice(first).map((start, k) => {
        const i = first + k;
        const end = i + 1 < starts.length ? starts[i + 1] : text.length;
        return <div key={i} className="reply chunk">{text.slice(start, end)}</div>;
      })}
    </div>
  );
}

/**
 * One turn. Memoised: a cell is drawn again only when its own parts change
 * (the thread log keeps every other cell's identity), and only the last
 * cell is given the session.
 */
// Lines in a text part, worked out once per part: the thread log replaces only the parts that changed.
const linesOf = new WeakMap<PartView, number>();
const partLines = (p: PartView) => {
  let n = linesOf.get(p);
  if (n === undefined) linesOf.set(p, (n = lineCount(p.text ?? "")));
  return n;
};

type Block =
  | { kind: "text"; parts: PartView[]; lines: number }
  | { kind: "tools"; tools: NonNullable<PartView["tool"]>[] }
  | { kind: "steer"; text: string; at?: string; unsent?: boolean }
  /** A card the agent showed, or a form it asks with (Cards.tsx). */
  | { kind: "card"; card: ThreadCard; agent: string }
  /** A tool call's MCP App view, under the call (McpApp.tsx). */
  | { kind: "app"; tool: NonNullable<PartView["tool"]> };

/**
 * A message the person sent while the turn ran: it went into the turn, so
 * it shows where the agent took it. One the turn was stopped before taking
 * was not sent, and says so: it went back to the composer.
 */
function SteerBlock({ text, at, unsent = false }: { text: string; at?: string; unsent?: boolean }) {
  return (
    <div className={`steer ${unsent ? "unsent" : ""}`}>
      <div className="bubble">{text}</div>
      <span className="hint steer-mark">{unsent ? "You · not sent: the turn stopped before the agent took it, so it is back in your message box" : `You · sent mid-turn${at ? ` · ${clock(at)}` : ""}`}</span>
    </div>
  );
}

const sameItems = <T,>(a: T[], b: T[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Text parts in a row, as the reply: drawn again only when one of its parts changed. */
const TextBlock = memo(
  function TextBlock({ parts }: { parts: PartView[] }) {
    const text = parts.length === 1 ? (parts[0].text ?? "") : parts.map((p) => p.text ?? "").join("");
    return <Reply text={text.trim()} />;
  },
  (a, b) => sameItems(a.parts, b.parts),
);

/** Tool calls in a row, folded into one line. */
const ToolsBlock = memo(
  function ToolsBlock({ tools }: { tools: NonNullable<PartView["tool"]>[] }) {
    return (
      <details className="tools">
        <summary><Caret />{toolsSummary(tools)}</summary>
        <ul className="tool-list">
          {tools.map((t) => (
            <li key={t.id} className={t.isError ? "err" : undefined}>
              <span>{t.isError ? "✗" : t.status === "in_progress" || t.status === "pending" ? "…" : "✓"}</span>
              <span className="t" title={t.label ?? "Used a tool"}>{t.label ?? "Used a tool"}</span>
            </li>
          ))}
        </ul>
      </details>
    );
  },
  (a, b) => sameItems(a.tools, b.tools),
);

const GROUP = 20; // blocks per group
const sameBlock = (a: Block, b: Block) =>
  a.kind === "text" && b.kind === "text" ? sameItems(a.parts, b.parts) : a.kind === "tools" && b.kind === "tools" ? sameItems(a.tools, b.tools) : a.kind === "steer" && b.kind === "steer" ? a.text === b.text && a.unsent === b.unsent : a.kind === "card" && b.kind === "card" ? a.card === b.card && a.agent === b.agent : a.kind === "app" && b.kind === "app" ? a.tool.id === b.tool.id : false;
/** A block's height in px, near enough, before it is first drawn: 21 px a line (a reply shows at most 600), 34 px a tools line. */
const blockGuess = (b: Block) => (b.kind === "text" ? Math.min(b.lines, FIRST_CHUNKS * CHUNK_LINES) * 21 : b.kind === "steer" ? 64 : b.kind === "card" ? 180 : b.kind === "app" ? 170 : 34);

/**
 * Up to GROUP blocks of a turn, keyed by their place in the turn. A group off
 * screen is neither laid out nor painted (content-visibility), so a change to
 * a long turn lays out the groups on screen, not all of its blocks. Memoised:
 * as a reply grows, only its last group is drawn again (and the first, when
 * older blocks leave the window). Until a group has been drawn once, the
 * size its blocks would take holds its place; after that, its own size does.
 */
const BlockGroup = memo(
  function BlockGroup({ from, blocks }: { from: number; blocks: Block[] }) {
    const guess = blocks.reduce((h, b) => h + blockGuess(b), 0) + (blocks.length - 1) * 12;
    return (
      <div className="block-group" style={{ containIntrinsicSize: `auto ${guess}px` }}>
        {blocks.map((b, k) => (b.kind === "text" ? <TextBlock key={from + k} parts={b.parts} /> : b.kind === "steer" ? <SteerBlock key={from + k} text={b.text} at={b.at} unsent={b.unsent} /> : b.kind === "card" ? <CardBlock key={b.card.id} card={b.card} agent={b.agent} /> : b.kind === "app" ? <McpAppBlock key={b.tool.id} toolId={b.tool.id} label={b.tool.label ?? "Used a tool"} /> : <ToolsBlock key={from + k} tools={b.tools} />))}
      </div>
    );
  },
  (a, b) => a.from === b.from && a.blocks.length === b.blocks.length && a.blocks.every((x, i) => sameBlock(x, b.blocks[i])),
);

const Cell = memo(function Cell({ cell, agent, model, last, s }: { cell: CellView; agent: string; model: string | null; last: boolean; s: Session | null }) {
  // Consecutive tool calls fold into one line; text is the reply.
  const blocks: Block[] = [];
  for (const part of cell.parts) {
    // The to-do list is shown as the plan, not as a tool call.
    if (part.kind === "tool" && part.tool?.name === "TodoWrite") continue;
    const prev = blocks.at(-1);
    if (part.kind === "steer") {
      blocks.push({ kind: "steer", text: part.text ?? "", at: part.at, unsent: part.unsent });
    } else if (part.kind === "card" && part.card) {
      blocks.push({ kind: "card", card: part.card, agent: cell.agent ?? agent });
    } else if (part.kind === "tool" && part.tool) {
      if (prev?.kind === "tools") prev.tools.push(part.tool);
      else blocks.push({ kind: "tools", tools: [part.tool] });
      // A call with a view the board can show, once it finished well: the view follows the line it is folded into.
      if (part.tool.app && part.tool.status === "completed" && !part.tool.isError) blocks.push({ kind: "app", tool: part.tool });
    } else if (part.kind === "text" && part.text?.trim()) {
      if (prev?.kind === "text") {
        prev.parts.push(part);
        prev.lines += partLines(part) - 1;
      } else blocks.push({ kind: "text", parts: [part], lines: partLines(part) });
    }
  }
  const v = last ? s?.verified : null;
  // A long turn shows its newest 600 lines; earlier blocks are a click away (2,000 lines a click).
  const { extra, more, box } = useShowEarlier();
  const budget = FIRST_CHUNKS * CHUNK_LINES + extra * MORE_CHUNKS * CHUNK_LINES;
  let firstBlock = blocks.length;
  let hiddenLines = 0;
  for (let used = 0; firstBlock > 0; ) {
    const b = blocks[firstBlock - 1];
    const n = b.kind === "text" ? b.lines : 1;
    if (used > 0 && used + n > budget) break;
    used += n;
    firstBlock--;
  }
  for (let i = 0; i < firstBlock; i++) {
    const b = blocks[i];
    if (b.kind === "text") hiddenLines += b.lines;
  }
  // The shown blocks in groups of GROUP by their place in the turn (the first group may start part way in).
  const groups: { from: number; blocks: Block[] }[] = [];
  for (let i = firstBlock; i < blocks.length; i++) {
    const g = groups.at(-1);
    if (g && Math.floor(g.from / GROUP) === Math.floor(i / GROUP)) g.blocks.push(blocks[i]);
    else groups.push({ from: i, blocks: [blocks[i]] });
  }
  return (
    <div className="cell" ref={box} tabIndex={-1}>
      <div className="bubble">{cell.prompt}</div>
      {cell.steer === "after-stop" && <span className="hint steer-mark">Sent after stopping the turn before</span>}
      <div className="agent-line">
        <AgentChip label={cell.agent ?? agent} />
        <span className="who">{cell.agent ?? agent}</span>
        <span className="muted">{cell.model ?? model ?? ""}{cell.promptAt ? ` · ${clock(cell.promptAt)}` : ""}</span>
      </div>
      {firstBlock > 0 && (
        <button className="btn small quiet show-earlier" onClick={more}>
          Show earlier lines of this reply ({hiddenLines.toLocaleString()} hidden)
        </button>
      )}
      {groups.map((g) => (
        // Keyed by the group's place in the turn: appending a block never changes an earlier group's key.
        <BlockGroup key={Math.floor(g.from / GROUP)} from={g.from} blocks={g.blocks} />
      ))}
      {v && s && ["done", "idle"].includes(s.status) && (
        <div className="box">
          <span className="head">Turn {s.turns} finished{s.doneAt ? ` · ${clock(s.doneAt)}` : ""}</span>
          <div className="chips">
            <Chip tone={v.verdict === "green" ? "pass" : v.verdict === "red" ? "failed" : "plain"}>
              {v.verdict === "green" ? "✓ " : ""}
              {v.verdict === "unapproved" ? "tests not run · needs your OK" : <>{v.counts ? `${v.counts.passed}/${v.counts.total} tests` : `tests ${v.verdict}`} · {v.verdict === "unknown" ? "unclear" : `exit ${v.verdict === "green" ? 0 : "non-zero"}`}</>}
            </Chip>
          </div>
          {v.verdict === "unapproved" ? (
            <span>
              {v.reason}: <code className="mono">{v.line ?? "the tests"}</code>. Answer it in Needs you.
            </span>
          ) : (
            <span>
              Sochen Board ran <code className="mono">{v.line ?? "the tests"}</code> itself, outside the agent.
            </span>
          )}
          {s.held ? (
            <span className="error">Next step held: {s.held.reason}.</span>
          ) : v.verdict === "green" && s.queue.length === 0 ? (
            <span className="muted">Green. Nothing queued after it.</span>
          ) : null}
        </div>
      )}
    </div>
  );
});

/**
 * Follow a task's thread: read it whole once, then fold in each change the
 * main process sends. A message that does not follow what is held (a gap)
 * reads it whole again rather than draw a wrong thread.
 */
function useThread(id: string) {
  const [thread, setThread] = useState<ThreadLog | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let current: ThreadLog | null = null;
    let opening = false;
    const waiting: ThreadMessage[] = [];
    const open = () => {
      if (opening) return;
      opening = true;
      current = null;
      api().threadOpen(id).then((r) => {
        opening = false;
        if (!live) return;
        if (isError(r)) return setError(r.error);
        setError(null);
        let t: ThreadLog | null = r.thread;
        for (const m of waiting.splice(0)) {
          if (m.seq <= t.seq) continue;
          t = applyThread(t, m);
          if (!t) return open();
        }
        current = t;
        setThread(t);
      });
    };
    // Messages are folded in as they come, but the page is drawn again at most once a frame:
    // on a slow machine a frame takes longer than the 16 ms between messages. Where draws are
    // measured slow, the pacer also leaves a gap between them, so the page keeps time for keys.
    // Each draw shows the newest thread, so nothing is lost or put out of order.
    const pacer = drawPacer(() => {
      if (live && current) setThread(current);
    }, {
      now: () => performance.now(),
      frame: (f) => requestAnimationFrame(f),
      cancelFrame: (n) => cancelAnimationFrame(n),
      later: (f, ms) => window.setTimeout(f, ms),
      cancelLater: (n) => window.clearTimeout(n),
      hidden: () => document.hidden,
    });
    const onVisibility = () => pacer.visibility();
    document.addEventListener("visibilitychange", onVisibility);
    const off = api().onThread((msg) => {
      if (!live || msg.id !== id) return;
      if (!current) {
        waiting.push(msg);
        return;
      }
      const next = applyThread(current, msg);
      if (!next) return open();
      current = next;
      pacer.changed();
    });
    open();
    return () => {
      live = false;
      pacer.stop();
      document.removeEventListener("visibilitychange", onVisibility);
      off();
      api().threadClose(id);
    };
  }, [id]);
  return { thread, error };
}

function ThreadPane({ id, s, ui, live }: { id: string; s: Session | null; ui: TaskUi | null; live: boolean }) {
  const { thread, error: threadError } = useThread(id);
  const [text, setText] = useState("");
  const [slackAttach, setSlackAttach] = useState<Attached | null>(null); // a Slack thread the person ticked, for the next reply
  const { error, run, busy } = useAction();
  const scroller = useRef<HTMLDivElement>(null);
  const restored = useRef(false);

  useEffect(() => {
    if (ui && !restored.current) setText(ui.composer ?? "");
  }, [ui]);

  // Messages a stop handed back (sent mid-turn, never taken) go back in the box, ahead of what is there.
  // One handed back before this page opened shows in the thread, marked "not sent", and is not put in again.
  const [handedBack, setHandedBack] = useState<number>(0);
  const backAt = useRef<string | null>(null);
  const openedAt = useRef(Date.now());
  useEffect(() => {
    const r = s?.returned;
    if (!r?.at || backAt.current === r.at) return;
    backAt.current = r.at;
    if (Date.parse(r.at) < openedAt.current) return;
    setText((was) => {
      const next = [...r.texts, was.trim()].filter(Boolean).join("\n\n");
      save(id, { composer: next || null });
      return next;
    });
    setHandedBack(r.texts.length);
  }, [s?.returned, id]);

  // Put the scroll back once, then follow the newest message while the view is at the bottom.
  // Following waits for the next frame, once per frame: reading scrollHeight right after each
  // change laid the whole thread out an extra time, sixty times a second while an agent streamed.
  const stuck = useRef(true);
  const follow = useRef(0);
  // When the person last scrolled the thread themselves (wheel, keys, touch, a press on it or its
  // scrollbar). Only their scrolling takes the view off the bottom: a scroll event can also come
  // from the page itself, a frame after following, by when the thread may have grown a long way.
  const user = useRef({ until: 0, held: false });
  const byUser = useCallback(() => {
    user.current.until = performance.now() + 1000;
  }, []);
  useEffect(() => {
    const up = () => {
      user.current.held = false;
    };
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, []);
  const atBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  // Where the last scroll left the view: growing and following never move it up.
  const last = useRef({ top: 0, height: 0 });
  useEffect(() => {
    const el = scroller.current;
    if (!el || !thread || !ui) return;
    if (!restored.current) {
      restored.current = true;
      el.scrollTop = ui.scroll ?? el.scrollHeight;
      stuck.current = atBottom(el);
      return;
    }
    if (!stuck.current || follow.current) return;
    follow.current = requestAnimationFrame(() => {
      follow.current = 0;
      if (stuck.current) el.scrollTop = el.scrollHeight;
    });
    // The status too: a finished turn adds its box under the reply.
  }, [thread, ui, s?.status]);
  useEffect(() => () => cancelAnimationFrame(follow.current), []);

  const onScroll = useMemo(() => {
    let t: number | null = null;
    return () => {
      // After a scroll the layout is fresh: reading it here costs nothing extra.
      const el = scroller.current;
      if (el) {
        const { top, height } = last.current;
        const up = el.scrollTop < top - 1;
        last.current = { top: el.scrollTop, height: el.scrollHeight };
        const byPerson = user.current.held || performance.now() < user.current.until;
        // Off the bottom only when the view moved up: by the person, by focus or find moving into an
        // earlier turn, or by assistive tech. Turns dropped from the top move it up too, so then only
        // when the person is scrolling. A click while a fast stream grows the thread does not count.
        if (atBottom(el)) stuck.current = true;
        else if (up && (byPerson || el.scrollHeight >= height)) stuck.current = false;
      }
      if (t) window.clearTimeout(t);
      t = window.setTimeout(() => save(id, { scroll: scroller.current?.scrollTop ?? 0 }), 400);
    };
  }, [id]);

  const plan = thread?.plan ?? s?.plan ?? null;
  const done = plan?.filter((p) => p.status === "completed").length ?? 0;
  const agent = s?.agentLabel ?? "Agent";
  const working = s && ["working", "checking", "blocked", "starting"].includes(s.status);
  // Only a turn the agent is running can be steered; "checking" is Sochen Board's own test run.
  const running = s && ["working", "blocked"].includes(s.status);
  const steer = running ? s?.steer : undefined;
  const sent = (r: unknown) => {
    if (!isError(r)) {
      setText("");
      setSlackAttach(null);
      save(id, { composer: null });
    }
  };
  const send = async () => {
    if (!text.trim()) return;
    sent(await run(api().prompt(id, text, { slackAttach: slackAttach?.id ?? null })));
  };
  const sendNow = async () => {
    if (!text.trim() || !steer?.now) return;
    sent(await run(api().steer(id, text, "now")));
  };
  const stopAndSend = async () => {
    if (!text.trim() || !steer?.stop) return;
    sent(await run(api().steer(id, text, "stop")));
  };

  return (
    <section className="thread-col" aria-label="Thread">
      <div
        className="thread"
        ref={scroller}
        onScroll={onScroll}
        onWheel={byUser}
        onKeyDown={byUser}
        onTouchMove={byUser}
        onFocus={byUser}
        onPointerDown={() => {
          byUser();
          user.current.held = true;
        }}
        tabIndex={0}
        aria-label="Messages"
      >
        {!thread && !threadError && <p className="muted" role="status">Reading the thread…</p>}
        {threadError && <p className="error" role="alert">Could not read the thread: {threadError}</p>}
        {thread?.stored && <p className="hint">This task is not running now. Its prompts and the agent's replies are kept in the local store.</p>}
        {thread && thread.total > thread.cells.length && <p className="hint">{thread.total - thread.cells.length} earlier turns are not shown.</p>}
        {thread?.cells.map((c, i) => {
          const last = i === thread.cells.length - 1;
          // Keyed by the cell's place in the whole task, so a cell keeps its element as the window moves.
          return <Cell key={thread.offset + i} cell={c} agent={agent} model={thread.model} last={last} s={last ? s : null} />;
        })}
        {s && <FinishedHelpers shown={thread?.cells.flatMap((c) => c.parts.flatMap((p) => comparedIn(p.card))) ?? []} />}
        {plan && plan.length > 0 && (
          <div className="box">
            <span className="head">Its plan · step {Math.min(done + 1, plan.length)} of {plan.length}</span>
            <ul className="plan">
              {plan.map((p, i) => (
                <li key={i}>
                  {p.status === "completed" ? <span className="tick-ok">✓</span> : <span className={`mark ${p.status === "in_progress" ? "working" : "idle"} tick-now`} />}
                  <span>{p.content}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {s?.status === "blocked" && s.pendingPermission && (
          <div className="box" style={{ borderColor: "var(--signal)" }}>
            <span className="head signal-text">Waiting for you</span>
            <span>{agent} wants to: <code className="mono">{s.pendingPermission.toolCall?.title ?? "continue"}</code></span>
            <div className="row">
              {s.pendingPermission.answer !== "text" &&
                s.pendingPermission.options.map((o) => (
                  <button key={o.optionId} className={`btn small ${/allow/i.test(o.kind ?? o.optionId) ? "primary" : ""}`} onClick={() => run(api().answer(id, o.optionId))}>
                    {/allow/i.test(o.kind ?? o.optionId) ? "Allow once" : "Deny"}
                  </button>
                ))}
            </div>
          </div>
        )}
        {working && s?.status !== "blocked" && s?.activity && <p className="muted" role="status">{agent} is {s.activity.text}…</p>}
      </div>
      {s && (
        <div className="composer">
          <QueueEditor s={s} />
          <SlackPostBack id={id} status={s.status} doneAt={s.doneAt ?? null} />
          <SlackStatusBox id={id} />
          <form
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
            className="label"
          >
            <textarea
              className="field"
              aria-label={`Reply to ${agent}`}
              placeholder={working ? `Line up a reply for ${agent}; it goes after this turn…` : `Reply to ${agent}…`}
              value={text}
              rows={2}
              onChange={(e) => {
                setText(e.target.value);
                save(id, { composer: e.target.value || null });
              }}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                // Ctrl Enter: as before. Alt Enter: send now. Ctrl Shift Enter: stop and send.
                if ((e.ctrlKey || e.metaKey) && e.shiftKey && steer?.stop) {
                  e.preventDefault();
                  stopAndSend();
                } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey) {
                  e.preventDefault();
                  send();
                } else if (e.altKey && !e.ctrlKey && !e.metaKey && steer?.now) {
                  e.preventDefault();
                  sendNow();
                }
              }}
            />
            <AttachThread text={text} attached={slackAttach} onAttach={setSlackAttach} onDetach={() => setSlackAttach(null)} disabled={Boolean(working)} />
            <div className="row">
              <Chip>{agent}{s.model ? ` · ${s.model}` : ""}</Chip>
              <Chip>{s.agent === "codex" ? "edits in its sandbox" : s.permission === "edits" ? "edits in worktree" : s.permission === "read-only" ? "read-only" : "asks before edits"}</Chip>
              <span className="grow" />
              {working && <button type="button" className="btn" onClick={() => run(api().cancel(id))}><Stop /> Stop</button>}
              {steer?.stop && (
                <button type="button" className="btn" disabled={!text.trim() || busy || !live} title="Ctrl Shift Enter" onClick={stopAndSend}>
                  Stop and send
                </button>
              )}
              {steer?.now && (
                <button type="button" className="btn" disabled={!text.trim() || busy || !live} title="Alt Enter" onClick={sendNow}>
                  Send now
                </button>
              )}
              <button type="submit" className="btn primary" disabled={!text.trim() || busy || !live} title="Ctrl Enter">{working ? "Send after this turn" : "Send"}</button>
            </div>
            {s.stopping ? <span className="hint" role="status">Stopping the turn; your message goes next.</span> : steer?.hint ? <span className="hint">{steer.hint}</span> : null}
            {handedBack > 0 && <span className="hint" role="status">{handedBack === 1 ? "A message you sent mid-turn was" : `${handedBack} messages you sent mid-turn were`} not taken before the turn stopped: {handedBack === 1 ? "it is" : "they are"} back in the box, not sent.</span>}
            {s.agent === "codex" && <span className="hint">Codex runs in its sandbox and can't ask mid-run; Sochen Board checks the tests after each turn.</span>}
            {error && <span className="error">{error}</span>}
          </form>
        </div>
      )}
    </section>
  );
}

/** One line of the diff. Memoised: while scrolling, only the rows coming into view are drawn. */
const LineRow = memo(function LineRow({ index, top, row, open, found, onPick }: { index: number; top: number; row: Extract<DiffRow, { kind: "line" }>; open: boolean; found: boolean; onPick: (r: Extract<DiffRow, { kind: "line" }>, wasOpen: boolean) => void }) {
  const { file: f, line: l, at } = row;
  return (
    <div data-row={index} role="row" aria-rowindex={index + 1} style={{ top, height: LINE }} className={`dr dl ${l.kind} ${open ? "focus" : ""} ${found ? "found" : ""}`}>
      <button className="num" aria-label={`Comment on ${f.path} line ${at}`} onClick={() => onPick(row, open)}>
        {at}
      </button>
      <span className="sign" aria-hidden="true">{l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}</span>
      <span className="code" role="cell">{l.text || " "}</span>
    </div>
  );
});

function DiffPane({ id, s, ui }: { id: string; s: Session; ui: TaskUi | null }) {
  const [files, setFiles] = useState<DiffFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null); // "path:line" with its comment box open
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [find, setFind] = useState("");
  const [hit, setHit] = useState(0);
  const [commentHeight, setCommentHeight] = useState(140);
  const [view, setView] = useState({ top: 0, height: 900 });
  const [focusRow, setFocusRow] = useState<number | null>(null);
  const { run, error: sendError, busy } = useAction();
  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const findBox = useRef<HTMLInputElement>(null);
  const restored = useRef(false);
  const stamp = `${s.turns}:${s.status === "done" || s.status === "idle"}`;

  const load = useCallback(async () => {
    const r = await api().diff(id);
    if (isError(r)) {
      setError(r.error);
      setFiles([]);
    } else {
      setError(null);
      setFiles(r.files);
      setTruncated(r.truncated);
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load, stamp]);

  const rows = useMemo(() => diffRows(files ?? [], open), [files, open]);
  const tops = useMemo(() => rowTops(rows, commentHeight), [rows, commentHeight]);
  const width = useMemo(() => widest(files ?? []), [files]);
  const matches = useMemo(() => {
    const q = find.trim().toLowerCase();
    if (!q) return [];
    const out: number[] = [];
    rows.forEach((r, i) => {
      if ((r.kind === "line" && r.line.text.toLowerCase().includes(q)) || (r.kind === "head" && r.file.path.toLowerCase().includes(q))) out.push(i);
    });
    return out;
  }, [rows, find]);

  /** Where the list is in the scroller, and how much of it shows. */
  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el || !list.current) return;
    setView({ top: el.scrollTop - list.current.offsetTop, height: el.clientHeight });
  }, []);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [measure, files]);

  useEffect(() => {
    if (!ui || restored.current || !files) return;
    restored.current = true;
    setDrafts(ui.drafts ?? {});
    const first = Object.keys(ui.drafts ?? {})[0];
    if (first) setOpen(first);
    else if (ui.diffFile && ui.diffLine) setOpen(`${ui.diffFile}:${ui.diffLine}`);
    requestAnimationFrame(() => {
      if (scroller.current && ui.diffScroll) scroller.current.scrollTop = ui.diffScroll;
      measure();
    });
  }, [ui, files, measure]);

  const setDraft = (key: string, value: string) => {
    const next = { ...drafts };
    if (value) next[key] = value;
    else delete next[key];
    setDrafts(next);
    save(id, { drafts: Object.keys(next).length ? next : null });
  };

  const onScroll = useMemo(() => {
    let t: number | null = null;
    let frame = 0;
    return () => {
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
      if (t) window.clearTimeout(t);
      t = window.setTimeout(() => save(id, { diffScroll: scroller.current?.scrollTop ?? 0 }), 400);
    };
  }, [id, measure]);

  /** Bring row `i` into view, a third of the way down. */
  const reveal = useCallback((i: number) => {
    const el = scroller.current;
    if (!el || !list.current || i < 0 || i >= rows.length) return;
    const top = list.current.offsetTop + tops[i];
    if (top < el.scrollTop || top + LINE > el.scrollTop + el.clientHeight) el.scrollTop = top - el.clientHeight / 3;
    measure();
  }, [rows.length, tops, measure]);

  // Ctrl F looks in the diff: only the rows on screen are drawn, so the page's own find would miss the rest.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        findBox.current?.focus();
        findBox.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const current = matches.length ? matches[Math.min(hit, matches.length - 1)] : null;
  // Typing a search shows its first match.
  useEffect(() => {
    if (matches.length) reveal(matches[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [find]);

  const pickLine = useCallback((r: Extract<DiffRow, { kind: "line" }>, wasOpen: boolean) => {
    setOpen(wasOpen ? null : r.key);
    save(id, { diffFile: r.file.path, diffLine: r.at });
  }, [id]);

  /** Up and Down move between lines, keeping the focus on a line number as rows come and go. */
  const onListKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const from = Number((e.target as HTMLElement).closest("[data-row]")?.getAttribute("data-row"));
    if (!Number.isInteger(from)) return;
    const step = e.key === "ArrowDown" ? 1 : -1;
    let j = from + step;
    while (j >= 0 && j < rows.length && rows[j].kind !== "line") j += step;
    if (j < 0 || j >= rows.length) return;
    e.preventDefault();
    setFocusRow(j);
    reveal(j);
    requestAnimationFrame(() => (list.current?.querySelector(`[data-row="${j}"] .num`) as HTMLElement | null)?.focus());
  };

  if (!files) return <div className="tab-body"><span className="muted">Reading the diff…</span></div>;
  // Only the rows on screen (and a margin) are drawn, plus the one holding the focus and the open comment box.
  const margin = 600;
  const from = rowAt(tops, view.top - margin);
  const to = rowAt(tops, view.top + view.height + margin);
  const drawn = new Set<number>();
  for (let i = from; i <= to && i < rows.length; i++) drawn.add(i);
  if (focusRow !== null && focusRow < rows.length) drawn.add(focusRow);
  const commentAt = rows.findIndex((r) => r.kind === "comment");
  if (commentAt >= 0) drawn.add(commentAt);

  const row = (r: DiffRow, i: number): React.ReactNode => {
    const style = { top: tops[i], ...(r.kind === "comment" ? {} : { height: tops[i + 1] - tops[i] }) };
    const common = { "data-row": i, role: "row", "aria-rowindex": i + 1, style };
    if (r.kind === "head") {
      const f = r.file;
      return (
        <div key={i} {...common} className={`dr head ${r.first ? "first" : ""} ${current === i ? "found" : ""}`}>
          <div className="diff-file-head" role="cell">
            <span className="ellipsis">{f.oldPath ? `${f.oldPath} → ` : ""}{f.path}</span>
            {f.status !== "modified" && <Chip>{f.status}</Chip>}
            <span className="stat">+{f.added} −{f.removed}</span>
            <button
              className="link"
              onClick={async () => {
                const x = await run(api().copyFileDiff(id, f.path));
                if (!isError(x)) setCopied(f.path);
              }}
            >
              {copied === f.path ? "Copied" : "Copy file diff"}
            </button>
          </div>
        </div>
      );
    }
    if (r.kind === "note") return <div key={i} {...common} className="dr note"><span className="hint" role="cell">{r.text}</span></div>;
    if (r.kind === "hunk") return <div key={i} {...common} className="dr dl hunk"><span /><span /><span className="code" role="cell">{r.header}</span></div>;
    if (r.kind === "end") return <div key={i} {...common} className="dr end" />;
    const { file: f, line: l, at, key } = r;
    if (r.kind === "comment") {
      return (
        <div
          key="comment"
          {...common}
          className="dr comment"
          ref={(el) => {
            if (!el) return;
            const h = Math.ceil(el.getBoundingClientRect().height);
            if (h && Math.abs(h - commentHeight) > 1) setCommentHeight(h);
          }}
        >
          <div className="comment-box" role="cell">
            <span className="hint">Your comment on {f.path}:{at}{drafts[key] ? " · kept until you send it" : ""}</span>
            <textarea
              className="field"
              autoFocus
              rows={2}
              aria-label={`Comment on ${f.path} line ${at}`}
              value={drafts[key] ?? ""}
              onChange={(e) => setDraft(key, e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setOpen(null)}
            />
            <div className="row">
              <button
                className="btn"
                disabled={!drafts[key]?.trim() || busy}
                onClick={async () => {
                  const x = await run(api().comment(id, { path: f.path, line: at, text: drafts[key], code: l.text }));
                  if (!isError(x)) {
                    setDraft(key, "");
                    setOpen(null);
                  }
                }}
              >
                Send to {s.agentLabel}
              </button>
              <button className="btn quiet" onClick={() => setOpen(null)}>Close</button>
              {sendError && <span className="error">{sendError}</span>}
            </div>
          </div>
        </div>
      );
    }
    return <LineRow key={i} index={i} top={tops[i]} row={r} open={open === key} found={current === i} onPick={pickLine} />;
  };

  return (
    <div className="tab-body" ref={scroller} onScroll={onScroll}>
      {/* Stays in view, so moving to a far match does not scroll back to the box's caret. */}
      <div className="row diff-bar">
        <span className="muted">{s.worktree ? "Against the commit it started from, in its own worktree." : s.step ? "Against the commit the run started from, in its own worktree." : "Against HEAD, in your checkout."}</span>
        <span className="grow" />
        {rows.length > 0 && (
          <span className="row" style={{ gap: 6 }}>
            <input
              ref={findBox}
              className="field diff-find"
              placeholder="Find in the diff (Ctrl F)"
              aria-label="Find in the diff"
              value={find}
              onChange={(e) => {
                setFind(e.target.value);
                setHit(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && matches.length) {
                  e.preventDefault();
                  const next = (hit + (e.shiftKey ? matches.length - 1 : 1)) % matches.length;
                  setHit(next);
                  reveal(matches[next]);
                } else if (e.key === "Escape") setFind("");
              }}
            />
            {find.trim() && <span className="muted mono" role="status">{matches.length ? `${Math.min(hit, matches.length - 1) + 1} of ${matches.length}` : "none"}</span>}
          </span>
        )}
        <button className="btn small" onClick={load}>Refresh</button>
      </div>
      {error && <span className="error">{error}</span>}
      {truncated && <span className="hint" role="status">This diff is over 2 MB: only its start is shown. Open the worktree in your editor for the rest.</span>}
      {!error && !files.length && <div className="empty"><span>No changes yet.</span></div>}
      {rows.length > 0 && (
        <div
          ref={list}
          className="diff-list"
          role="table"
          aria-label="Changes"
          aria-rowcount={rows.length}
          style={{ height: tops[rows.length], minWidth: `calc(${width}ch + 90px)` }}
          onKeyDown={onListKey}
          onFocus={(e) => {
            const i = Number((e.target as HTMLElement).closest("[data-row]")?.getAttribute("data-row"));
            if (Number.isInteger(i)) setFocusRow(i);
          }}
        >
          {/* The drawn rows in one absolutely placed box: rows added straight to the list made each scroll step lay out
              every row in it again; inside this box a step's layout costs about a third as much. */}
          <div className="diff-rows" role="rowgroup">
            {[...drawn].sort((a, b) => a - b).map((i) => row(rows[i], i))}
          </div>
        </div>
      )}
      {files.length > 0 && <Evidence s={s} extra={false} />}
    </div>
  );
}

function TerminalPane({ s }: { s: Session }) {
  const r = s.run;
  return (
    <div className="tab-body">
      <span className="hint">
        {r?.line ? <>Run: <code className="mono">{r.line}</code> · {r.status}{r.port ? ` · port ${r.port}` : ""}</> : s.ports ? `Run starts this task's dev server on port ${s.ports.base} (its own block, ${s.ports.base}–${s.ports.last}); its output shows here.` : "This task has no dev server."}
      </span>
      <pre className="terminal" tabIndex={0} aria-label="Dev server output">{r?.tail?.trim() || (r ? "No output yet." : "Not running.")}</pre>
      {r?.error && <span className="error">{r.error}</span>}
      {s.verified?.outputTail && (
        <>
          <span className="hint">The last test run, by Sochen Board: <code className="mono">{s.verified.line ?? ""}</code></span>
          <pre className="terminal" tabIndex={0} aria-label="Test output">{s.verified.outputTail.trim()}</pre>
        </>
      )}
    </div>
  );
}

/** What the task's own browser handed its agent: how much page text and how many pictures, from which sites. Sizes and places only. */
function BrowserReadPane({ s, tick }: { s: Session; tick: number }) {
  const [rec, setRec] = useState<AgentRecord | null>(null);
  useEffect(() => {
    let alive = true;
    api().agentBrowserRecord(s.id).then((r) => alive && !isError(r) && setRec(r.record));
    return () => {
      alive = false;
    };
  }, [s.id, tick]);
  const kb = (n: number) => (n < 1024 ? `${n} B` : `${Math.round(n / 1024)} KB`);
  if (!rec || rec.empty) return <div className="tab-body" style={{ overflow: "auto" }}><span className="muted">This task's browser has handed its agent nothing yet.</span><HandoverPanel taskId={s.id} tick={tick} /></div>;
  return (
    <div className="tab-body" style={{ overflow: "auto" }}>
      <p>
        What this task's browser handed {rec.agent ?? "its agent"}: <b>{rec.reads} page read{rec.reads === 1 ? "" : "s"}</b>, <b>{kb(rec.textChars ?? 0)}</b> of page text{(rec.pictures ?? 0) > 0 && <>, <b>{rec.pictures} picture{rec.pictures === 1 ? "" : "s"}</b> ({kb(rec.pictureBytes ?? 0)})</>}, {rec.actions} click{rec.actions === 1 ? "" : "s"}, keystrokes and page changes.
      </p>
      <p className="hint">All of it goes on to the vendor of {rec.agent ?? "the agent"} with the rest of the conversation. The page's own words are not kept here, only where it came from and how much. The browser's sign-ins are none: it holds nothing of yours.</p>
      {(rec.sites?.length ?? 0) > 0 && (
        <p className="hint">Sites: {rec.sites!.map((x) => `${x.origin} (${x.n})`).join(", ")}</p>
      )}
      <ul className="plain" aria-label="Recent calls">
        {rec.recent!.map((r, i) => (
          <li key={i} className="mono hint">{clock(r.at)} · {r.op}{r.url ? ` · ${r.url}` : ""} · {r.ok ? kb(r.chars + r.pictureBytes) : "refused"}</li>
        ))}
      </ul>
      <HandoverPanel taskId={s.id} tick={tick} />
    </div>
  );
}

function PreviewPane({ s, onRun }: { s: Session; onRun: () => void }) {
  const url = s.run?.status === "running" ? s.run.url : null;
  if (!url) {
    return (
      <div className="tab-body">
        <div className="empty">
          <span className="big">Nothing to preview yet</span>
          <span>Run starts this task's dev server on its own port, and its page shows here.</span>
          {s.ports && <button className="btn" onClick={onRun}><Play /> Run</button>}
        </div>
      </div>
    );
  }
  return (
    <div className="tab-body">
      <div className="row">
        <code className="mono">{url}</code>
        <span className="grow" />
        <button className="btn small" onClick={() => api().openPreview(s.id)}><External /> Open in your browser</button>
      </div>
      <iframe className="preview-frame" title={`Preview of ${s.name}`} src={url} sandbox="allow-scripts allow-forms allow-same-origin" />
    </div>
  );
}

/**
 * Ask for a review: another kind of agent on this computer (read-only, in
 * this task's worktree), or a teammate, who gets this task's diff and
 * nothing else, and runs it with their own agent only if they accept.
 */
function ReviewMenu({ s, state, go, finished }: { s: Session; state: AppState; go: Navigate; finished: boolean }) {
  const [open, setOpen] = useState(false);
  const [mate, setMate] = useState<{ key: string; name: string } | null>(null);
  const [note, setNote] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const { error, run, busy } = useAction();
  // A second agent of another kind: not the same CLI through another transport.
  const family = (id: string) => id.replace(/-acp$/, "");
  // Reviewing another agent's work is being handed work: only agents that may run on their own.
  const { allowed, refused } = forAutomation(state.agents.filter((a) => !a.assistant && family(a.id) !== family(s.agent)));
  const agents = allowed;
  const mates = state.team?.team?.members.filter((m) => !m.you && m.trusted) ?? [];
  const close = () => {
    setOpen(false);
    setMate(null);
    setNote("");
  };
  return (
    <div style={{ position: "relative" }}>
      <button className="btn" aria-haspopup="menu" aria-expanded={open} disabled={!finished} title={finished ? "Have another agent, or a teammate, look at this task's changes" : "Wait for the agent to finish first"} onClick={() => (open ? close() : setOpen(true))}>
        {sent ?? "Ask for a review"}
      </button>
      {open && (
        <div role="menu" className="card review-menu" onKeyDown={(e) => e.key === "Escape" && close()}>
          {mate ? (
            <form
              style={{ display: "flex", flexDirection: "column", gap: 8, padding: 6, maxWidth: 320 }}
              onSubmit={async (e) => {
                e.preventDefault();
                const r = await run(api().teamRequestReview(s.id, { to: mate.key, note }));
                if (!isError(r)) {
                  setSent(`Review asked of ${mate.name}`);
                  close();
                }
              }}
            >
              <span>This sends {s.name}'s diff{s.changes ? ` (${s.changes.files} file${s.changes.files === 1 ? "" : "s"})` : ""} to {mate.name}, encrypted, and nothing else. Their agent runs only if they accept.</span>
              <input className="field" autoFocus placeholder="A note for them (optional)" aria-label="A note for them" value={note} onChange={(e) => setNote(e.target.value)} />
              <span className="row">
                <button className="btn primary" type="submit" disabled={busy}>Send to {mate.name}</button>
                <button type="button" className="btn quiet" onClick={() => setMate(null)}>Back</button>
              </span>
            </form>
          ) : (
            <>
              <span className="menu-head">Here, read-only, on your plan</span>
              {agents.map((a) => (
                <button
                  key={a.id}
                  role="menuitem"
                  className="btn quiet"
                  style={{ justifyContent: "flex-start" }}
                  disabled={busy}
                  onClick={async () => {
                    const r = await run(api().reviewLocal(s.id, a.id));
                    if (!isError(r)) {
                      close();
                      go({ route: "task", taskId: r.taskId });
                    }
                  }}
                >
                  {a.label} reviews it
                </button>
              ))}
              {refused.map((a) => (
                <button key={a.id} role="menuitem" className="btn quiet" style={{ justifyContent: "flex-start" }} disabled title={a.why}>
                  {a.label} · {ONLY_YOU.toLowerCase()}
                </button>
              ))}
              {!agents.length && <span className="hint" style={{ padding: "4px 8px" }}>No other agent that may review is set up here.</span>}
              <span className="menu-head">A teammate, on their computer</span>
              {mates.map((m) => (
                <button key={m.key} role="menuitem" className="btn quiet" style={{ justifyContent: "flex-start" }} onClick={() => setMate({ key: m.key, name: m.name })}>
                  Ask {m.name}…
                </button>
              ))}
              {!mates.length && <span className="hint" style={{ padding: "4px 8px" }}>{state.team?.team ? "No teammates yet." : "Join or make a team in Team."}</span>}
            </>
          )}
          {error && <span className="error" style={{ padding: "4px 8px" }}>{error}</span>}
        </div>
      )}
    </div>
  );
}

function Header({ s, state, go }: { s: Session; state: AppState; go: Navigate }) {
  const { error, run, busy } = useAction();
  const confirm = useConfirm();
  const [editorsOpen, setEditorsOpen] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [handingOff, setHandingOff] = useState(false);
  const r = s.run;
  // The latest handoff of this task, if any: the task stays here, to carry on with or discard.
  const handoff = (state.team?.requests ?? []).find((x) => x.kind === "handoff" && x.direction === "out" && x.taskId === s.id) ?? null;
  const running = r?.status === "starting" || r?.status === "running";
  const finished = !["working", "checking", "blocked", "starting"].includes(s.status);
  // The CI gate, when on for this repo: merging waits for green on the pushed head (the main process checks it again).
  const gated = Boolean(s.worktree && (state.settings.ciGate ?? []).includes(s.worktree.repo));
  const ciLine = state.ci?.tasks[s.id] ?? null;
  const ciHolds = gated && !ciLine?.green;
  const mergeTitle = !finished
    ? "Wait for the agent to finish first"
    : ciHolds
      ? ciLine
        ? `The CI gate is on for this repo: CI is ${CI_LABEL[ciLine.state]} on the pushed head. Merge once it is green.`
        : "The CI gate is on for this repo: push the branch (CI tab) and merge once CI is green."
      : "Squash this task's work onto your branch as one commit";
  const merge = async () => {
    try {
      const proof = await confirm({ action: "merge", id: s.id });
      if (!proof) return;
      const result = await run(api().merge(s.id, proof));
      if (!isError(result)) go({ route: "timeline" });
    } catch (err) {
      run(Promise.resolve({ error: (err as Error).message }));
    }
  };
  return (
    <header className="ws-head">
      <div className="ws-title">
        <AgentChip label={s.agentLabel} />
        <h1 className="ellipsis" title={s.name}>{s.name}</h1>
        {s.worktree && <span className="mono muted ellipsis" style={{ flex: "0 1 auto" }}>{s.worktree.branch}</span>}
        {s.step && (
          <button className="link step-link ellipsis" onClick={() => go({ route: "workflows", runId: s.step!.runId })} title="Open the run">{stepLine(s.step)}</button>
        )}
        {s.external && <Chip>from your terminal</Chip>}
        {handoff && <Chip tone={handoff.state === "declined" ? "failed" : handoff.state === "accepted" ? "pass" : "plain"}>{handoff.state === "declined" ? `${handoff.peerName} declined the handoff` : handoff.state === "accepted" ? `handed off to ${handoff.peerName}` : `handing off to ${handoff.peerName}…`}</Chip>}
        <div className="ws-actions">
          <div style={{ position: "relative" }}>
            <button className="btn" aria-haspopup="menu" aria-expanded={editorsOpen} onClick={() => setEditorsOpen(!editorsOpen)}><Code /> Open in editor</button>
            {editorsOpen && (
              <div role="menu" className="card" style={{ position: "absolute", right: 0, top: 34, zIndex: 5, padding: 4, minWidth: 190, display: "flex", flexDirection: "column" }} onKeyDown={(e) => e.key === "Escape" && setEditorsOpen(false)}>
                {[...state.editors, { id: "folder", label: "The folder" }].map((ed) => (
                  <button key={ed.id} role="menuitem" className="btn quiet" style={{ justifyContent: "flex-start" }} autoFocus={ed === state.editors[0]} onClick={() => { setEditorsOpen(false); run(api().openIn(s.id, ed.id)); }}>
                    {ed.label}
                  </button>
                ))}
              </div>
            )}
          </div>
          {s.ports && !s.external && (
            running ? (
              <button className="btn" onClick={() => run(api().stopRun(s.id))}><Stop /> Stop run</button>
            ) : (
              <button className="btn" onClick={() => run(api().run(s.id))}><Play /> Run</button>
            )
          )}
          {r?.url && r.status === "running" && <button className="link mono" onClick={() => api().openPreview(s.id)}>{r.url.replace(/^https?:\/\//, "")}</button>}
          {!s.external && <SwitchAgent s={s} />}
          {!s.external && (
            <button className="btn" title={`Write to this task's agent: it gets your message as its next prompt, after its turn. ${s.inboxTools ? "It has the inbox tools, so it can write back." : `It has no inbox tools, so it cannot write back${s.inboxOff ? ` (${s.inboxOff})` : ""}.`}`} onClick={() => go({ route: "inbox", address: `task:${s.id}` })}>Message…</button>
          )}
          {s.worktree && !s.external && state.team?.team && (
            <button className="btn" disabled={!finished} title={finished ? "Send this task to a teammate: you see exactly what goes" : "Wait for the agent to finish first"} onClick={() => setHandingOff(true)}>Hand off…</button>
          )}
          {s.worktree && !s.external && <ReviewMenu s={s} state={state} go={go} finished={finished} />}
          {s.worktree && (
            discarding ? (
              <>
                <button className="btn danger" disabled={busy} onClick={async () => { const x = await run(api().discard(s.id)); if (!isError(x)) go({ route: "timeline" }); }}>Yes, discard the worktree</button>
                <button className="btn quiet" onClick={() => setDiscarding(false)}>Keep it</button>
              </>
            ) : (
              <button className="btn" onClick={() => setDiscarding(true)}>Discard</button>
            )
          )}
          {s.worktree && (
            <button className="btn primary" disabled={!finished || busy || ciHolds} title={mergeTitle} onClick={merge}>
              <Merge /> Merge as one commit
            </button>
          )}
        </div>
      </div>
      <Evidence s={s} />
      {!s.external && <SwitchOffer s={s} />}
      <CrewLines s={s} state={state} go={go} />
      {state.conflicts[s.id]?.length ? <div className="ws-overlap"><OverlapNote overlaps={state.conflicts[s.id]} long /></div> : null}
      {error && <span className="error" role="alert">{error}</span>}
      {handingOff && <HandOffDialog s={s} state={state} onClose={() => setHandingOff(false)} />}
    </header>
  );
}

export function Workspace({ state, taskId, go }: { state: AppState; taskId: string; go: Navigate }) {
  const s = state.sessions.find((x) => x.id === taskId) ?? null;
  const stored = state.history.find((h) => h.id === taskId) ?? null;
  const [ui, setUi] = useState<TaskUi | null>(null);
  const [tab, setTab] = useState<Tab>("diff");
  const { view: browserView } = useBrowser();

  useEffect(() => {
    api().uiEnter(taskId).then((r) => {
      const st = isError(r) ? {} : r.state;
      setUi(st);
      if (st.tab) setTab(st.tab);
    });
    if (s?.attention.tier === 1) api().seen(taskId, s.turns);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId]);

  const pick = (t: Tab) => {
    setTab(t);
    save(taskId, { tab: t });
  };
  // What the cards in the thread draw their live parts from (Cards.tsx): this task, and the board's tasks as they are now.
  const scope = useMemo(() => ({ taskId, sessions: state.sessions, go }), [taskId, state.sessions, go]);

  if (!s) {
    return (
      <div style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: "1 1 auto" }}>
        <header className="ws-head">
          <div className="ws-title">
            <AgentChip label={stored?.agent ?? "Agent"} />
            <h1>{stored?.title ?? "This task has ended"}</h1>
            <Chip>{stored?.status ?? "gone"}</Chip>
            {stored?.verdict && <Chip tone={stored.verdict === "green" ? "pass" : stored.verdict === "red" ? "failed" : "plain"}>tests {stored.verdict} · checked by Sochen Board</Chip>}
          </div>
          <span className="muted">{folderName(stored?.project)} · last active {stored ? clock(stored.updatedAt) : ""}</span>
        </header>
        <div className="ws-body" style={{ gridTemplateColumns: "1fr" }}>
          <CardScopeContext.Provider value={scope}>
            <ThreadPane id={taskId} s={null} ui={ui} live={false} />
          </CardScopeContext.Provider>
        </div>
      </div>
    );
  }

  const diffCount = s.changes ? `+${s.changes.added} −${s.changes.removed}` : null;
  const ciLine = state.ci?.tasks[s.id] ?? null;
  const read = browserView?.agent.records[s.id] ?? null;
  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: "1 1 auto" }}>
      <Header s={s} state={state} go={go} />
      <div className="ws-body">
        <CardScopeContext.Provider value={scope}>
          <ThreadPane id={taskId} s={s} ui={ui} live />
        </CardScopeContext.Provider>
        <section style={{ display: "flex", flexDirection: "column", minHeight: 0 }} aria-label="Changes, output and preview">
          <div className="tabs" role="tablist" aria-label="Task views">
            {([
              ["diff", "Diff", diffCount],
              ["terminal", "Terminal", s.run?.status === "running" ? "running" : null],
              ["preview", "Preview", s.run?.port ? `:${s.run.port}` : null],
              ["ci", "CI", ciLine ? CI_LABEL[ciLine.state] : null],
              ...(read ? ([["browser", "Browser", `${read.reads} read${read.reads === 1 ? "" : "s"}`]] as const) : []),
            ] as const).map(([id, label, count]) => (
              <button key={id} role="tab" aria-selected={tab === id} aria-controls={`panel-${id}`} id={`tab-${id}`} onClick={() => pick(id)}>
                {label}
                {id === "ci" && ciLine && <> <CiMark state={ciLine.state} label={false} /></>}
                {count && <span className="count">{count}</span>}
              </button>
            ))}
          </div>
          <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: "1 1 auto" }}>
            {tab === "diff" && (s.external ? <div className="tab-body"><span className="muted">A session from your terminal works in your own checkout; its diff is in your editor.</span></div> : <DiffPane id={taskId} s={s} ui={ui} />)}
            {tab === "terminal" && <TerminalPane s={s} />}
            {tab === "preview" && <PreviewPane s={s} onRun={() => api().run(s.id)} />}
            {tab === "ci" && <CiPane s={s} state={state} />}
            {tab === "browser" && <BrowserReadPane s={s} tick={read ? read.reads + read.actions + read.pictures : 0} />}
          </div>
        </section>
      </div>
    </div>
  );
}

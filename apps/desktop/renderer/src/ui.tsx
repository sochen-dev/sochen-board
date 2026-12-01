/** Small shared pieces: chips, marks, the agent monogram, and an action hook that keeps its error. */
import { useCallback, useEffect, useRef, useState } from "react";
import { api, monogram, type Agent, type AgentInfo, type Overlap, type Session, type Tone } from "./api";

export function Chip({ tone = "plain", children }: { tone?: Tone; children: React.ReactNode }) {
  return <span className={`chip ${tone === "plain" ? "" : tone}`}>{children}</span>;
}

/** The task's own evidence: Sochen Board's check, the diff size, the queue. */
export function Evidence({ s, extra = true }: { s: Session; extra?: boolean }) {
  const v = s.verified;
  const chips: { text: string; tone: Tone }[] = [];
  if (v?.verdict === "green") chips.push({ text: `${v.counts ? `${v.counts.passed}/${v.counts.total} tests` : "tests green"} · checked by Sochen Board`, tone: "pass" });
  else if (v?.verdict === "red") chips.push({ text: `${v.counts ? `${v.counts.passed}/${v.counts.total} tests` : "tests red"} · checked by Sochen Board`, tone: "failed" });
  else if (v) chips.push({ text: `tests unclear · ${v.reason}`, tone: "plain" });
  else if (s.status === "checking") chips.push({ text: "running the repo's tests…", tone: "plain" });
  if (!v && s.evidence.testsFailed > 0) chips.push({ text: `${s.evidence.testsFailed} failing · agent says`, tone: "failed" });
  if (s.changes?.files) chips.push({ text: `+${s.changes.added} −${s.changes.removed} · ${s.changes.files} file${s.changes.files === 1 ? "" : "s"}`, tone: "plain" });
  if (s.queue.length) chips.push({ text: `${s.queue.length} queued`, tone: "plain" });
  if (extra) {
    if (["working", "checking", "blocked"].includes(s.status) && s.turnStartedAt) {
      const minutes = Math.max(0, Math.round((Date.now() - Date.parse(s.turnStartedAt)) / 60_000));
      chips.push({ text: `turn ${Math.max(1, s.turns)} running · ${minutes < 1 ? "under a minute" : `${minutes} min`}`, tone: "plain" });
    }
    const perm = s.agent === "codex" ? { "read-only": "read-only sandbox", ask: "edits in its sandbox", edits: "edits in its sandbox" }[s.permission ?? "edits"] : s.permission ? { "read-only": "read-only", ask: "asks before edits", edits: "edits allowed in its worktree" }[s.permission] : null;
    if (perm) chips.push({ text: perm, tone: "plain" });
    if (s.worktree) chips.push({ text: "own worktree", tone: "plain" });
  }
  if (!chips.length) return null;
  return (
    <div className="chips">
      {chips.map((c) => (
        <Chip key={c.text} tone={c.tone}>
          {c.tone === "pass" && "✓ "}
          {c.text}
        </Chip>
      ))}
    </div>
  );
}

/** Shown wherever an agent that runs only when the person drives it is offered. */
export const ONLY_YOU = "Only when you drive it";

/** An agent's billing note, and for an interactive one its tag with the reason. */
export function AgentUseNote({ a }: { a: Pick<Agent, "use" | "why" | "billing" | "note"> }) {
  return (
    <span className="row wrap" style={{ gap: 6 }}>
      <span className="hint">{a.billing}</span>
      {a.use === "interactive" && <span className="chip needs" title={a.why}>{ONLY_YOU}</span>}
      {a.note && <span className="hint">· {a.note}</span>}
    </span>
  );
}

/** Agents for something that runs on its own: allowed ones, then the rest with why not. */
export function forAutomation<T extends Agent>(agents: T[]) {
  return {
    allowed: agents.filter((a) => a.available && a.use === "any"),
    refused: agents.filter((a) => a.available && a.use !== "any"),
  };
}

/** For workflows and factories: which ready agents may run in them, and which may not and why. */
export function AutomationAgents({ agents }: { agents: Agent[] }) {
  const { allowed, refused } = forAutomation(agents);
  return (
    <span className="hint">
      Agents that may run here: {allowed.length ? allowed.map((a) => a.label).join(", ") : "none set up yet"}.
      {refused.map((a) => (
        <span key={a.id} title={a.why}> {a.label}: {ONLY_YOU.toLowerCase()}, so a step naming it is refused.</span>
      ))}
    </span>
  );
}

export const AgentChip = ({ label }: { label: string | null | undefined }) => (
  <span className="agent-chip" aria-hidden="true">{monogram(label)}</span>
);

/** The state mark for a task: a shape each, never colour alone. */
export function StateMark({ s, live = true }: { s: Pick<Session, "status" | "attention" | "verified" | "held"> & { evidence?: Session["evidence"] }; live?: boolean }) {
  const failed = s.status === "error" || s.verified?.verdict === "red" || Boolean(s.held) || (s.evidence?.testsFailed ?? 0) > 0;
  if (s.attention.tier <= 1 && failed) return <span className="mark failed" aria-label="failed" role="img" />;
  if (s.attention.tier <= 1) return <span className="mark needs" aria-label="needs you" role="img" />;
  if (s.attention.tier === 2) return <span className={`mark working ${live ? "live" : ""}`} aria-label="working" role="img" />;
  return <span className="mark idle" aria-label="idle" role="img" />;
}

type Outcome = Promise<{ ok: true } | { error: string }>;

/** Run a bridge call, keep its error for the UI to show, and say when it is busy. */
export function useAction() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = useCallback(async <T extends Outcome>(call: T | (() => T)) => {
    setBusy(true);
    try {
      const result = await (typeof call === "function" ? call() : call);
      setError("error" in result ? result.error : null);
      return result as Awaited<T>;
    } finally {
      setBusy(false);
    }
  }, []);
  return { error, busy, run, setError };
}

/** Copy a command with the main process's clipboard, and say so for a moment. */
export function CopyLine({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current) window.clearTimeout(timer.current);
  }, []);
  return (
    <span className="copyline">
      <code>{text}</code>
      <button
        className="btn small"
        aria-label={`Copy ${text}`}
        onClick={async () => {
          await api().copy(text);
          setCopied(true);
          timer.current = window.setTimeout(() => setCopied(false), 1400);
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}

/**
 * For an agent not found on this computer: its maker's install command to
 * copy and run yourself, and its install docs. Nothing is installed here.
 */
export function InstallHelp({ a }: { a: Pick<AgentInfo, "id" | "label" | "install"> }) {
  if (!a.install) return null;
  return (
    <span className="row wrap" style={{ gap: 6 }}>
      {a.install.command ? <CopyLine text={a.install.command} /> : <span className="hint">No one-line install for this system; see its docs.</span>}
      <button className="btn small quiet" aria-label={`${a.label}: install docs`} onClick={() => api().openAgentDocs(a.id, "install")}>Install docs</button>
    </span>
  );
}

/** Tasks run in git worktrees: without Git nothing can start, so say so plainly, with where to get it. */
export function GitMissing({ git }: { git: { installed: boolean } | undefined }) {
  if (!git || git.installed) return null;
  return (
    <div className="card card-pad" role="alert" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <b>Git is not installed</b>
      <span className="hint">Each task runs in its own git worktree, so Sochen Board needs Git. Install it, then add a repo again (on Linux, your package manager has it: <code>sudo apt install git</code>, <code>sudo dnf install git</code>).</span>
      <span className="row"><button className="btn small" onClick={() => api().openGitInstall()}>Get Git</button></span>
    </div>
  );
}

/** Re-render on a timer, so "4 min" and the now line move. */
export function useNow(ms = 30_000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

/**
 * The conflict radar's word on a row: which other live task touches the
 * same files, and whose it is. Outlined, never gold: it is not your move.
 */
export function OverlapNote({ overlaps, long = false }: { overlaps: Overlap[] | undefined; long?: boolean }) {
  if (!overlaps?.length) return null;
  const first = overlaps[0];
  const who = first.mine ? "your" : `${first.owner}'s`;
  const files = [...new Set(overlaps.flatMap((o) => o.paths))];
  const title = overlaps.map((o) => `${o.mine ? "Your" : `${o.owner}'s`} "${o.title}" (${o.agent}): ${o.paths.join(", ")}`).join("\n");
  const text = long
    ? `Same files as ${who} task "${first.title}" (${first.agent})${overlaps.length > 1 ? ` and ${overlaps.length - 1} more` : ""}: ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""}`
    : `${first.mine ? "yours" : first.owner}${overlaps.length > 1 ? ` +${overlaps.length - 1}` : ""}`;
  return (
    <span className={`overlap${long ? " long" : ""}`} title={title} aria-label={title}>
      <span className="overlap-mark" aria-hidden="true" />
      <span>{text}</span>
    </span>
  );
}

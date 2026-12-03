/**
 * Plans and limits: per agent, what the agent itself reported about its
 * plan (windows, how much is used, when each resets), the last limit it
 * reached, and what Sochen Board measured on this computer. Each value
 * says where it came from; where an agent reports nothing, the page says
 * so instead of a number. The person's soft caps live here too.
 */
import { api, clock, duration, type AgentLimits, type LimitsState, type PlanWindow, type UseCounts } from "../api";
import { AgentChip, useAction, useNow } from "../ui";

const CAPS = [50, 60, 70, 75, 80, 85, 90, 95];

/** "15:45", or "Mon 09:00" beyond today, in the person's locale. */
export function resetText(iso: string, now = Date.now()) {
  const at = new Date(iso);
  const sameDay = at.toDateString() === new Date(now).toDateString();
  if (sameDay) return clock(iso);
  // Within the coming week a weekday says it; further out, or past, the date does.
  const soon = at.getTime() > now && at.getTime() - now < 6 * 86_400_000;
  return `${at.toLocaleDateString([], soon ? { weekday: "short" } : { day: "numeric", month: "short" })} ${clock(iso)}`;
}

/** How long until `iso`: "1h 12m", "under a minute", or null once it has passed. */
export function left(iso: string | null | undefined, now = Date.now()) {
  if (!iso) return null;
  const ms = Date.parse(iso) - now;
  return ms > 0 ? duration(ms) : null;
}

const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}k` : String(n));

function Counts({ label, c, cacheIncluded = false }: { label: string; c: UseCounts; cacheIncluded?: boolean }) {
  return (
    <div className="limit-line">
      <span className="muted">{label}</span>
      <span className="mono">
        {c.turns} {c.turns === 1 ? "turn" : "turns"} · {c.agentMs ? duration(c.agentMs) : "no"} agent time
        {c.tokenTurns ? ` · ${tokens(c.input)} in${cacheIncluded ? " (cache reads and writes included)" : ""} / ${tokens(c.output)} out tokens${c.tokenTurns < c.turns ? ` (on ${c.tokenTurns} of ${c.turns} turns)` : ""}` : c.turns ? " · tokens not reported" : ""}
      </span>
    </div>
  );
}

function Window({ agent, w, now }: { agent: string; w: PlanWindow; now: number }) {
  const { run, busy } = useAction();
  const stale = w.resetsAt ? Date.parse(w.resetsAt) <= now : false;
  const pct = w.usedPct === null ? null : Math.min(100, Math.max(0, w.usedPct));
  const tone = w.status === "rejected" ? "bad" : (w.cap !== null && (w.usedPct ?? 0) >= w.cap) || w.status === "allowed_warning" ? "warn" : "ok";
  return (
    <div className="limit-window">
      <div className="limit-line">
        <span>{w.label}</span>
        <span className="mono">
          {stale ? "reset since; waiting for its next report" : (
            <>
              {w.usedPct === null ? "use not reported" : `${w.usedPct}% used`}
              {w.resetsAt && ` · resets ${resetText(w.resetsAt, now)}`}
              {w.resetsAt && left(w.resetsAt, now) && <span className="muted"> (in {left(w.resetsAt, now)})</span>}
            </>
          )}
        </span>
      </div>
      {!stale && pct !== null && (
        <div className={`limit-bar ${tone}`} role="meter" aria-label={`${w.label}: ${w.usedPct}% used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
          <span style={{ width: `${pct}%` }} />
          {w.cap !== null && <i style={{ left: `${w.cap}%` }} title={`Your cap: ${w.cap}%`} />}
        </div>
      )}
      <label className="limit-line hint">
        <span>Automation waits at</span>
        <select
          className="field"
          aria-label={`${w.label}: pause automation at`}
          disabled={busy}
          value={w.cap ?? ""}
          onChange={(e) => run(api().limitsCap({ agent, window: w.id, pct: e.target.value ? Number(e.target.value) : null }))}
        >
          <option value="">No cap of mine</option>
          {CAPS.map((c) => <option key={c} value={c}>{c}% of this window</option>)}
        </select>
      </label>
    </div>
  );
}

function AgentLimitsCard({ a, now }: { a: AgentLimits; now: number }) {
  const { run, busy, error } = useAction();
  const paused = a.paused;
  const until = paused?.until ?? null;
  return (
    <div className="card card-pad limit-card" aria-label={`${a.label}: plan and limits`}>
      <div className="row" style={{ alignItems: "flex-start" }}>
        <AgentChip label={a.label} />
        <b className="grow">{a.label}</b>
        {paused ? (
          <span className="limit-paused">
            {paused.kind === "cap" ? "At your cap" : "At its limit"}
            {until ? ` until ${resetText(until, now)}${left(until, now) ? ` · ${left(until, now)}` : ""}` : " · reset not reported"}
          </span>
        ) : (
          <span className="muted">Not paused</span>
        )}
      </div>
      {paused && (
        <div className="row wrap" style={{ gap: 8 }}>
          <span className="hint grow">{paused.reason}. Its Then… steps, workflow steps and factory stations wait{until ? ", then go on by themselves" : " until you resume them"}. What you send yourself still goes.</span>
          {paused.kind === "limit" && <button className="btn small" disabled={busy} onClick={() => run(api().limitsResume(a.id))}>Resume now</button>}
        </div>
      )}

      <div className="limit-section">
        <h3>Plan, as {a.label} reports it</h3>
        {a.plan?.windows.length ? (
          <>
            {a.plan.overage && <span className="hint"><b>Using usage credits:</b> past a limit, {a.label} goes on, paid from your usage credits, as it reports it. Nothing waits for that.</span>}
            {a.plan.windows.map((w) => <Window key={w.id} agent={a.id} w={w} now={now} />)}
            <span className="hint">{a.plan.sourceLabel}, {now - Date.parse(a.plan.at) < 60_000 ? "just now" : `at ${resetText(a.plan.at, now)}`}.</span>
          </>
        ) : (
          <span className="hint">
            <b>Not reported by this agent</b>{a.reports.windows ? " yet" : ""}. {a.reports.text}
          </span>
        )}
      </div>

      <div className="limit-section">
        <h3>Last limit reached</h3>
        {a.hit ? (
          <span>
            {a.hit.limitName ? `Its ${a.hit.limitName}` : "A usage limit"}, at {resetText(a.hit.at, now)}
            {a.hit.resetsAt ? `; resets ${resetText(a.hit.resetsAt, now)}` : "; it did not say when it resets"}
            <span className="hint"> · {a.hit.sourceLabel}</span>
          </span>
        ) : (
          <span className="hint">None in effect: none reported in the last week, or you resumed it.</span>
        )}
      </div>

      {a.context && (
        <div className="limit-section">
          <h3>Context and cost</h3>
          <span>
            {a.context.used !== null && a.context.size ? `${tokens(a.context.used)} of ${tokens(a.context.size)} tokens of context` : "Context not reported"}
            {a.context.cost ? ` · ${a.context.cost.amount.toLocaleString([], { maximumFractionDigits: 4 })} ${a.context.cost.currency}, the agent's own figure for its latest session` : ""}
            <span className="hint"> · {a.context.sourceLabel}</span>
          </span>
        </div>
      )}

      <div className="limit-section">
        <h3>Measured here</h3>
        <Counts label="Today" c={a.measured.today} cacheIncluded={a.driver === "claude"} />
        <Counts label="Last 7 days" c={a.measured.week} cacheIncluded={a.driver === "claude"} />
        <span className="hint">{a.measured.sourceLabel}: turns and agent time from this app's own record; tokens only as the agent reported them per turn.</span>
      </div>
      {error && <span className="error">{error}</span>}
    </div>
  );
}

/** The "Plans and limits" section of Agents and settings. */
export function PlansAndLimits({ limits }: { limits: LimitsState | undefined }) {
  const now = useNow(15_000);
  const agents = limits?.agents ?? [];
  return (
    <section aria-label="Plans and limits" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <h2>Plans and limits</h2>
      <p className="hint" style={{ margin: 0 }}>
        How much of each plan's limits you are using and when they reset, only as each agent reports it in its own output, and what Sochen Board measured here. Nothing is read from a login, asked of a vendor or sent anywhere. When an agent reaches a limit, or a cap you set below, work the app starts on its own waits for the reset and then goes on.
      </p>
      {agents.length ? agents.map((a) => <AgentLimitsCard key={a.id} a={a} now={now} />) : <span className="hint">No agent is set up yet.</span>}
    </section>
  );
}

/** The sidebar's meter: the fullest window each reporting agent has, and any pause. */
export function LimitMeter({ limits, onOpen }: { limits: LimitsState | undefined; onOpen: () => void }) {
  const now = useNow(30_000);
  const rows = limits?.meter ?? [];
  if (!rows.length) return null;
  return (
    <button type="button" className="limit-meter" onClick={onOpen} aria-label={`Plans and limits: ${rows.map((m) => `${m.label}, ${m.paused ? (m.paused.kind === "cap" ? "waiting at your cap" : "waiting for its limit to reset") : m.window ? `${Math.round(m.window.usedPct)}% of its ${m.window.label.toLowerCase()} used` : ""}`).join("; ")}`}>
      <span>Plans, as agents report them</span>
      {rows.map((m) => (
        <span key={m.id} className="line">
          <span className="ellipsis">{m.label}</span>
          {m.paused ? (
            <span className="mono limit-paused" title={m.paused.kind === "cap" ? "At your cap" : "At its limit"}>{m.paused.until && left(m.paused.until, now) ? `waits ${left(m.paused.until, now)}` : "waits"}</span>
          ) : m.window ? (
            <span className="mono" title={`${m.window.label}${m.window.resetsAt ? `, resets ${resetText(m.window.resetsAt, now)}` : ""}`}>{Math.round(m.window.usedPct)}% {m.window.id === "five_hour" ? "5h" : m.window.id.startsWith("seven_day") ? "wk" : ""}</span>
          ) : null}
        </span>
      ))}
    </button>
  );
}

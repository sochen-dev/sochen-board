/**
 * The fleet — many agents, one queue.
 *
 * Working with five running agents fails for one reason: every surface
 * shows you five terminals, so you end up polling all of them, and the
 * bookkeeping costs more than the work. The fleet inverts that. Sochen Board
 * drives each agent itself — it sends the prompts, receives the stream,
 * and answers permission requests — so it knows, exactly and in real
 * time, which agent is blocked on you, which one's tests just went red,
 * and which is fine and should be left alone. The UI shows that as a
 * queue, not a grid.
 *
 * Drivers own the transport; the session core owns everything else:
 *   claude      Claude Code natively (stream-json; permissions via an MCP
 *               relay), the user's own CLI on their own login
 *   codex-exec  Codex natively (`codex exec --json`, one run per turn)
 *   acp         any agent that speaks ACP over stdio: Kiro,
 *               OpenCode, Goose, Hermes, OpenClaw, or a command you name
 *
 * Whatever the driver, every frame is recorded, the document is built
 * by the same builders the archive replays, and evidence (tests red or
 * green, errors, files edited) is read strictly from exit codes and the
 * runner's own counts.
 *
 * After a turn, the repo's own tests are run by Sochen Board (verify.mjs).
 * A session can hold a queue of next prompts: the next one goes out only
 * when that check is green, and is held, with the reason, when it isn't.
 *
 * A running turn can be steered by the person (steer()): into the turn
 * where the driver takes input mid-turn, or by stopping it and sending the
 * message next. A stopped turn is never green and sends nothing queued.
 *
 * Some agents may only be driven by the person (agent-policy.mjs). For
 * those, every launch must say it is the person's, and nothing here
 * sends them a prompt the person did not type: no queue, no handoff.
 */
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import { AGENTS, Recorder, acpArchiveDir, resolveAgent } from "./acp.mjs";
import { REGISTRY } from "./agents/registry.mjs";
import { launchRefusal } from "./agents/official.mjs";
import { TranscriptBuilder } from "./acp-doc.mjs";
import { commandFromLine, resolveAgentBinary } from "./agent-bin.mjs";
import { AgentUseError, INTERACTIVE, policyFor, useRefusal } from "./agent-policy.mjs";
import { ClaudeStreamBuilder } from "./claude-stream.mjs";
import { ContextLink, handoffPrompt } from "./context-link.mjs";
import { CodexExecBuilder } from "./codex-exec-doc.mjs";
import { commandOf, validationKey } from "./outcome.mjs";
import { claudeExitCode, readTestRun } from "./test-run.mjs";
import { verifyRepo } from "./verify.mjs";
import { createWorktree, git, mergeWorktree, removeWorktree, repoRoot, worktreeChanges } from "./worktree.mjs";
import { DevRun } from "./dev-run.mjs";
import { PortBlocks, portEnv } from "./ports.mjs";
import { PlanLimits, errorKind, readLimitFrame } from "./plan-limits.mjs";
import { RANK } from "./switch-agent.mjs";
import { createAcpDriver } from "./drivers/acp.mjs";
import { claudeSpec, createClaudeDriver } from "./drivers/claude.mjs";
import { codexSpec, createCodexExecDriver } from "./drivers/codex-exec.mjs";

/**
 * What the new-task form offers, from the agent registry. Raw commands
 * are treated as ACP agents. Personal assistants (`assistant`) have no
 * tests to gate on.
 */
export const FLEET_AGENTS = Object.fromEntries(
  REGISTRY.map((e) => [
    e.id,
    e.kind === "native"
      ? { label: e.label, driver: e.driver }
      : { label: e.label, driver: "acp", acp: e.acpKey, assistant: Boolean(e.assistant) },
  ]),
);

// "checking" too: the repo's tests are running in that checkout.
const WRITER_ACTIVE = new Set(["starting", "idle", "working", "blocked", "checking"]);
const pathKey = (value) => process.platform === "win32" ? value.toLowerCase() : value;

// A folder's checkout, once git has named it: a folder does not move between checkouts.
const checkouts = new Map();
const CHECKOUTS_KEPT = 1_000;
const remember = (workdir, key) => {
  if (checkouts.size >= CHECKOUTS_KEPT) checkouts.delete(checkouts.keys().next().value);
  checkouts.set(workdir, key);
  return key;
};

/** Synchronous because Fleet.launch is intentionally immediate. This guards
    the direct Agents API too; workspace launches perform the same check while
    holding their durable state lock. Git is asked once per folder (and
    launchTask asks it ahead, without blocking: checkoutKeyAsync). */
export function checkoutKey(cwd) {
  const workdir = resolve(cwd);
  if (checkouts.has(workdir)) return checkouts.get(workdir);
  try {
    const top = String(execFileSync("git", ["-C", workdir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 3_000,
      stdio: ["ignore", "pipe", "ignore"],
    })).trim();
    if (top) return remember(workdir, pathKey(resolve(top)));
  } catch {
    // A non-Git working directory is its own checkout (not kept: it may become one).
  }
  return pathKey(workdir);
}

/** checkoutKey without blocking the event loop; what it learns, checkoutKey reuses. */
export async function checkoutKeyAsync(cwd) {
  const workdir = resolve(cwd);
  if (checkouts.has(workdir)) return checkouts.get(workdir);
  const top = await git(workdir, ["rev-parse", "--show-toplevel"], { timeout: 3_000 }).catch(() => "");
  return top ? remember(workdir, pathKey(resolve(top))) : pathKey(workdir);
}

const TRANSPORT = { claude: "native", "codex-exec": "native", acp: "acp" };

/** What the composer says about steering, per driver: one line. */
const STEER_HINTS = {
  claude: "Send now reaches it after the step under way; Stop and send ends the turn first, in the same conversation.",
  "codex-exec": "Codex reads one prompt per run: Stop and send ends this run and goes on in the same conversation.",
  acp: "Its protocol takes nothing mid-turn: Stop and send cancels the turn, then sends.",
};

/**
 * How a running turn can be steered with this driver: `now` sends a
 * message into the turn under way, `stop` ends the turn and sends it as
 * the next prompt. "Send after this turn" (the queue) is always there.
 */
export function steeringOf(driver, driverKind) {
  const now = Boolean(driver?.steering?.now && typeof driver.steer === "function");
  const stop = Boolean(driver?.steering?.stop);
  return { now, stop, hint: now || stop ? (STEER_HINTS[driverKind] ?? null) : null };
}

/** Multiple transports for one underlying agent are one review family. */
export const agentFamily = (id) => id === "claude-acp" ? "claude" : id === "codex-acp" ? "codex" : id;

function commandExists(command, env = process.env) {
  if (!command) return false;
  const names = process.platform === "win32"
    ? ["", ...String(env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";")]
    : [""];
  const direct = isAbsolute(command) || /[\\/]/.test(command);
  const roots = direct ? [""] : String(env.PATH ?? "").split(delimiter).filter(Boolean);
  return roots.some((root) => names.some((extension) => existsSync(root ? join(root, command + extension) : command + extension)));
}

/** Honest local readiness; no child process is started by this check. */
export function fleetAgentCatalog(env = process.env, policy = policyFor) {
  const overrideCommand = (name) => commandFromLine(env[name])?.command ?? null;
  const found = (command) => commandExists(command, env) || resolveAgentBinary(command, { env }) !== null;
  const requirementsFor = (id, entry) => {
    if (id === "claude") return [overrideCommand("SOCHEN_CLAUDE") ?? "claude"];
    if (id === "codex") return [overrideCommand("SOCHEN_CODEX") ?? "codex"];
    const spec = AGENTS[entry.acp];
    const command = (spec.fixed ? null : overrideCommand(`SOCHEN_ACP_${entry.acp.toUpperCase()}`)) ?? spec.command;
    // An adapter fetched by npx also needs the CLI it wraps.
    if (entry.acp === "claude" || entry.acp === "codex") return [command, entry.acp];
    return [command];
  };
  return Object.entries(FLEET_AGENTS).map(([id, entry]) => {
    const p = policy(id);
    const base = {
      id, label: entry.label, driver: entry.driver, assistant: Boolean(entry.assistant),
      use: p.use, why: p.why, billing: p.billing, note: p.note ?? null, auth: p.signIn ?? "plan", onPlan: Boolean(p.onPlan), keyChoice: Boolean(p.keyChoice), detected: Boolean(p.detected),
    };
    const missing = requirementsFor(id, entry).filter((command) => !found(command));
    const available = missing.length === 0;
    return { ...base, available, status: available ? "ready" : "setup", reason: available ? null : `missing command: ${missing.join(", ")}` };
  });
}

const now = () => new Date().toISOString();

/** What a raw command is called on screen. */
function labelOf(agent) {
  try {
    return resolveAgent(agent).label;
  } catch {
    return String(agent);
  }
}

const freshEvidence = () => ({
  testsPassed: 0,
  testsFailed: 0,
  errors: 0,
  edited: 0,
});

/** The running tally of a turn's evidence: what each tool call adds, in order. */
const freshTally = () => ({ edited: new Set(), validations: new Map(), errors: 0 });
const copyTally = (t) => ({ edited: new Set(t.edited), validations: new Map(t.validations), errors: t.errors });

/** Fold one part into the tally. */
function tallyPart(t, part) {
  if (part.kind !== "tool") return;
  const tool = part.tool;
  const isEdit =
    /^(edit|Edit|Write|MultiEdit|NotebookEdit)$/.test(tool.name) ||
    typeof tool.input.old_string === "string" ||
    typeof tool.input.new_string === "string";
  if (isEdit && tool.input.file_path) {
    t.edited.add(String(tool.input.file_path));
    // Validation proves a particular code state. Any later edit makes all
    // earlier results stale until their suites run again.
    t.validations.clear();
  }
  const command = commandOf(tool);
  const exitCode = typeof tool.exitCode === "number" ? tool.exitCode : claudeExitCode(tool.result, tool.isError);
  const run = readTestRun({ command, output: tool.result ?? "", exitCode });
  if (run.kind) {
    const key = validationKey(command) ?? `${run.kind}:${command.trim().toLowerCase()}`;
    t.validations.set(key, {
      key,
      kind: run.kind,
      command: command.slice(0, 200),
      outputTail: String(tool.result ?? "").slice(-1200),
      tested: true,
      passed: run.verdict === "green",
      failed: run.verdict === "red",
      verdict: run.verdict,
      reason: run.reason,
      counts: run.counts,
      isError: tool.isError,
    });
  } else if (tool.isError) {
    t.errors++;
  }
}

function reportOf(t) {
  const items = [...t.validations.values()];
  const ev = freshEvidence();
  ev.testsFailed = items.filter((item) => item.failed).length;
  ev.testsPassed = items.filter((item) => item.passed).length;
  ev.errors = t.errors + items.filter((item) => item.isError).length;
  ev.edited = t.edited.size;
  return { evidence: ev, validations: items };
}

/** Present-tense evidence plus the final-code validation suites behind it. */
export function evidenceReportFor(cell) {
  if (!cell) return { evidence: freshEvidence(), validations: [] };
  const t = freshTally();
  for (const part of cell.parts) tallyPart(t, part);
  return reportOf(t);
}

/** A part whose evidence can no longer change: not a tool call, or one whose result is in. */
const settled = (part) => part.kind !== "tool" || ((part.tool.status === "completed" || part.tool.status === "failed") && part.tool.result !== undefined);

/**
 * evidenceReportFor, kept up as a turn grows: the parts that can no longer
 * change are read once, and only the ones after them (tool calls still
 * running) on each frame. Reading every part on every frame made a long
 * turn quadratic, with test output parsed again each time.
 */
export class EvidenceTally {
  constructor() {
    this.cell = null;
    this.done = 0; // leading parts already folded into this.base
    this.base = freshTally();
  }

  report(cell) {
    if (!cell) return evidenceReportFor(null);
    if (cell !== this.cell || this.done > cell.parts.length) {
      this.cell = cell;
      this.done = 0;
      this.base = freshTally();
    }
    while (this.done < cell.parts.length && settled(cell.parts[this.done])) tallyPart(this.base, cell.parts[this.done++]);
    if (this.done === cell.parts.length) return reportOf(this.base);
    const t = copyTally(this.base);
    for (let i = this.done; i < cell.parts.length; i++) tallyPart(t, cell.parts[i]);
    return reportOf(t);
  }
}

const CELLS_KEPT = 50; // turns a live session keeps in memory (the thread shows the last 40)
const PROMPTS_KEPT = 200; // first lines of earlier prompts, for the merge commit's message

/**
 * Bound a live session's transcript in memory. Everything stays in the
 * session's recording on disk (acp.mjs Recorder; the archive replays it):
 * here, only the last 50 turns are kept, the first line of each earlier
 * prompt (for the merge message), and tool output only in the turn under
 * way, the one evidence is read from. Without this, a long session grew
 * by every reply and up to 20,000 characters per tool call, for good.
 */
export function trimTranscript(builder, earlier, { keep = CELLS_KEPT } = {}) {
  const cells = builder.cells;
  if (cells.length > keep) {
    const gone = cells.splice(0, cells.length - keep);
    earlier.cells += gone.length;
    for (const c of gone) {
      const line = String(c.prompt ?? "").trim().split(/\r?\n/)[0];
      if (line && earlier.prompts.length < PROMPTS_KEPT) earlier.prompts.push(line);
      for (const p of c.parts) if (p.kind === "tool" && p.tool?.id) builder.toolsById?.delete(p.tool.id);
    }
  }
  for (const c of cells) {
    if (c === builder.current) continue;
    for (const p of c.parts) {
      if (p.kind !== "tool" || !p.tool || p.tool.result === undefined || p.tool.status === "in_progress") continue;
      delete p.tool.result;
      builder.toolsById?.delete(p.tool.id);
    }
  }
}

/** The agent's latest words in a turn, trimmed for a row in the inbox. */
function lastText(cell) {
  const parts = cell?.parts ?? [];
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i].kind === "text" && parts[i].text?.trim()) return parts[i].text.trim().slice(0, 2000);
  }
  return null;
}

/** Summary kept stable for attention ranking and existing API consumers. */
export function evidenceFor(cell) {
  return evidenceReportFor(cell).evidence;
}


/** Shorten to at most `max` characters, ending on a whole word. */
export function clip(text, max) {
  const t = String(text ?? "").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1).replace(/\s+\S*$/, "");
  return `${cut || t.slice(0, max - 1)}…`;
}

/** A task's name from its first sentence: "Fix add() in src/math.mjs…". */
export function nameFromPrompt(prompt) {
  const line = String(prompt ?? "").split(/\r?\n/).find((l) => l.trim()) ?? "";
  const sentence = line.trim().split(/[.!?](?:\s|$)/)[0].trim();
  return sentence ? clip(sentence, 32) : null;
}

/**
 * What a fleet agent would launch, for launchRefusal: an ACP agent's
 * command, or Claude Code's and Codex's own, including a SOCHEN_CLAUDE or
 * SOCHEN_CODEX override, which is checked like any other command.
 */
function launchOf(agent, driver) {
  if (driver === "claude") return claudeSpec();
  if (driver === "codex-exec") return codexSpec();
  return resolveAgent(FLEET_AGENTS[agent]?.acp ?? agent);
}

/** A short throttle is retried this many times in a row, a minute apart and doubling, before the person decides. */
const THROTTLE_TRIES = 5;

/** What a task's agent is told when its turn was cut short by a short-lived rate limit. */
export const THROTTLE_RESUME_PROMPT =
  "Your last turn stopped because requests were being rate limited for a moment. " +
  "Check what is already done (git status, the files you were changing) and carry on with the task from where you stopped.";

/** What a task's agent is told when its turn was cut short by a usage limit that has since reset. */
export const LIMIT_RESUME_PROMPT =
  "Your last turn stopped because a usage limit was reached. The limit has reset now. " +
  "Check what is already done (git status, the files you were changing) and carry on with the task from where you stopped.";

export class AgentSession extends EventEmitter {
  constructor({
    id,
    name,
    named = false,
    agent,
    cwd,
    relay = null,
    settingSources = null,
    codexModel = null,
    model = null,
    permission = "ask",
    resume = null,
    verify = true,
    testTrust = null,
    worktree = null,
    portBlocks = null,
    record = true,
    recordDir = acpArchiveDir(),
    context = null,
    handoffFrom = null,
    step = null,
    policy = policyFor(agent),
    inbox = null,
    limits = null,
    // A reset nearer than `floorMs` is not waited on by itself (the person
    // resumes); the queue looks again `slackMs` after a reset. Tests shorten them.
    limitTiming = { floorMs: 60_000, slackMs: 5_000, backoffMs: 15 * 60_000, throttleMs: 60_000 },
    log = () => {},
  }) {
    super();
    this.id = id;
    // The fleet's plan limits (plan-limits.mjs): what this agent reports
    // feeds them, and a limit holds this task's queued steps.
    this.limits = limits;
    this.limitTiming = { floorMs: 60_000, slackMs: 5_000, backoffMs: 15 * 60_000, throttleMs: 60_000, ...limitTiming };
    this.turnLimit = null; // a limit hit the agent reported in the turn under way or just ended
    this.turnTokens = null; // { input, output } as the agent reported them for that turn
    this.tokenTotal = null; // Codex reports its thread's total: the last one seen
    this.resumed = Boolean(resume);
    this.limitTimer = null;
    this.limitStreak = 0; // limits hit again right after a reset, in a row
    this.throttleStreak = 0; // turns cut short by a throttle, in a row
    this.afterLimit = []; // { prompt, by }: what the person sent while the agent waited for a limit
    this.turnThrottle = null;
    this.limitResumed = false;
    this.name = name;
    // The person typed this name (New task). Only such a name is shared with a team.
    this.named = Boolean(named);
    // A workflow step's place in its run: { runId, workflow, step, index, total, repo }.
    this.step = step;
    this.agent = agent;
    this.cwd = cwd;
    this.record = record;
    this.recordDir = recordDir;
    this.log = (m) => log(`[${name}] ${m}`);

    const entry = FLEET_AGENTS[agent];
    // What a driver is built from, kept so the task can move to another agent (switchAgent).
    this.launchWith = { relay, settingSources, codexModel, inbox };
    // The task's own variables (its PORT), filled in by start() before the
    // agent spawns; drivers read them at spawn time.
    this.portBlocks = portBlocks;
    this.ports = null; // { base, last } once start() has taken a block
    this.taskEnv = {};
    this.devRun = null; // the task's dev server, once Run is pressed
    this.permission = permission;
    // Context help: a client for the local context server, or a link a
    // resumed agent carries on with. Null leaves the agent on its own.
    this.context = context instanceof ContextLink
      ? context
      : context
        ? new ContextLink({ client: context, repo: worktree?.repo ?? cwd, root: cwd, harness: entry ? agent : "acp", model: model ?? "", log: this.log })
        : null;
    // The link of an earlier agent on this task, when a fresh one takes over.
    this.handoffFrom = handoffFrom;
    this.handoffText = null;
    this.inboxOff = null; // why the driver let go of the inbox tools, if it did
    this.returned = null; // { at, texts }: messages sent mid-turn that a stop handed back, for the composer
    this.bindAgent(agent, { permission, model, resume, policy });
    this.verifyEnabled = verify && !this.assistant;
    this.verifyWanted = verify;
    // Set when the task moved to another agent: who it came from, and why (switchAgent).
    this.switchedFrom = null;
    // Set once, from the first read of a handed-over tab until the task is closed: { at, why }. See mark().
    this.marked = null;
    // The app's record of which test command the person approved per repo (test-trust.mjs).
    this.testTrust = testTrust;
    this.queue = []; // next prompts, sent one per green turn
    this.held = null; // { reason } when the queue is waiting on you
    this.verified = null; // the repo's own test run after the last turn
    this.takingIn = null; // { was } while a helper's work is being merged into this task's worktree (holdForTakeIn)
    this.worktree = worktree; // { repo, path, branch, base } when the task has its own checkout
    this.changes = null; // { files, added, removed } in the worktree since it started

    this.status = "starting"; // starting | idle | working | blocked | checking | done | exited | error
    this.startedAt = now();
    this.turnStartedAt = null;
    this.afterStop = null; // { prompt, by }: Stop and send, waiting for the turn to end
    this.stopping = false;
    this.doneAt = null;
    this.blockedSince = null;
    this.endedAt = null;
    this.lastActivityAt = this.startedAt;
    this.exitCode = null;
    this.error = null;
    this.stopReason = null;
    this.pendingPermission = null;
    this.evidence = freshEvidence();
    this.validations = [];
    this.tally = new EvidenceTally();
    this.recorder = null;
    // Turns let go of to bound memory: they stay in the recording on disk.
    this.earlier = { cells: 0, prompts: [] };
  }

  get turns() {
    return this.earlier.cells + this.builder.cells.length;
  }

  /**
   * The driver, builder and labels for `agent`, not yet in use: what the
   * constructor binds at the start and switchAgent swaps in later. Throws
   * (the task is left as it was) for a mode the agent cannot keep.
   */
  makeAgent(agent, { permission, model = null, resume = null, policy = policyFor(agent) }) {
    const { relay, settingSources, codexModel, inbox } = this.launchWith;
    const { id, cwd } = this;
    const entry = FLEET_AGENTS[agent];
    const driverKind = entry?.driver ?? "acp";
    const hooks = {
      env: this.taskEnv,
      log: this.log,
      // A driver that has been replaced says nothing more: its last frames must not land in the new agent's thread.
      // Checked by the driver itself, not its kind, so switching back to an agent never lets the closed one through.
      onFrame: (dir, msg) => {
        if (this.driver === driver) this.onFrame(dir, msg);
      },
      onPermission: (p) => this.onPermission(p),
      // The app's inbox tools ({ url, token }), for an agent that takes MCP servers; null leaves them out.
      inbox,
      // The driver let go of them (an older Codex): why, for the task and the log.
      onInboxOff: (reason) => {
        this.inboxOff = reason;
        this.emit("event", { type: "inbox-off", reason });
        this.changed();
      },
      // Messages sent mid-turn that a stop left untaken: not sent, back to the person.
      onSteerReturned: (list) => this.steerReturned(list),
    };
    let label;
    let driver;
    let builder;
    if (driverKind === "claude") {
      label = entry.label;
      driver = createClaudeDriver({ id, cwd, fleetUrl: relay?.url, fleetToken: relay?.token, settingSources, model, permission, resume, contextHook: Boolean(this.context), ...hooks });
      builder = new ClaudeStreamBuilder({ cwd });
    } else if (driverKind === "codex-exec") {
      label = entry.label;
      driver = createCodexExecDriver({ cwd, model: model ?? codexModel, permission, resume, ...hooks });
      builder = new CodexExecBuilder();
    } else {
      // ACP has no common way to set a mode, and a mode that is only
      // claimed is worse than none: these agents ask, through the protocol.
      if (permission !== "ask") throw new Error(`${entry?.label ?? agent} only runs with permission "ask"`);
      if (resume) throw new Error(`${entry?.label ?? agent} cannot resume a session here`);
      const spec = resolveAgent(entry?.acp ?? agent);
      label = entry?.label ?? spec.label;
      driver = createAcpDriver({ spec, cwd, id: entry ? agent : null, passEnv: policy.passEnv ?? [], ...hooks });
      builder = new TranscriptBuilder();
    }
    return { agent, driverKind, label, driver, builder, permission, policy, requestedModel: model ?? (driverKind === "codex-exec" ? codexModel : null), assistant: Boolean(entry?.assistant) };
  }

  /** Put `next` (makeAgent's) in use: this task's agent, its driver and what hangs off them. */
  useAgent(next) {
    this.agent = next.agent;
    this.driverKind = next.driverKind;
    this.label = next.label;
    this.driver = next.driver;
    this.builder = next.builder;
    this.permission = next.permission;
    this.requestedModel = next.requestedModel;
    this.assistant = next.assistant;
    // "interactive": every prompt is one the person typed. The test gate
    // still runs and shows its verdict; it just never sends anything.
    this.policy = next.policy;
    this.use = next.policy.use;
    this.interactive = next.policy.use === INTERACTIVE;
  }

  bindAgent(agent, opts) {
    this.useAgent(this.makeAgent(agent, opts));
  }

  /** The agent process's id, or null (the desktop checks a connection to its tools comes from this process or one under it). */
  get agentPid() {
    try {
      return this.driver?.pid?.() ?? null;
    } catch {
      return null;
    }
  }

  get sessionId() {
    return this.driver.sessionId ?? null;
  }

  changed() {
    this.emit("change", this);
  }

  async start() {
    if (this.portBlocks) {
      this.ports = await this.portBlocks.take();
      Object.assign(this.taskEnv, portEnv(this.ports));
    }
    await this.openRecording();
    this.context?.start();
    // A fresh agent taking over: what the last one left, asked for while this one boots.
    const handoff = this.takeHandoff();
    try {
      await this.startDriver();
      await handoff;
      if (this.status === "starting") this.status = "idle";
      this.changed();
    } catch (err) {
      this.fail(err.message);
    }
  }

  /** The task's recording on disk: one file, a new header line each time the agent changes. */
  async openRecording() {
    if (!this.record) return;
    // Owner-only, as each recording in it is.
    await mkdir(this.recordDir, { recursive: true, mode: 0o700 });
    this.recorder = new Recorder(join(this.recordDir, `${this.id}.jsonl`), {
      type: "sochen-acp",
      version: 1,
      driver: this.driverKind,
      id: this.id,
      name: this.name,
      agent: this.label,
      cwd: this.cwd,
      startedAt: this.startedAt,
    });
  }

  /** Start the driver in use. A driver the task has since moved off no longer decides how the task ends. */
  startDriver() {
    const driver = this.driver;
    return driver.start({
      onExit: (code, err) => {
        if (driver !== this.driver) return;
        // Merge stops the agent on purpose; the task is removed right after.
        if (this.merging || this.status === "exited" || this.status === "error") return;
        this.exitCode = code;
        this.endedAt = now();
        this.status = err || code !== 0 ? "error" : "exited";
        if (err) this.error = err.message;
        else if (code !== 0) this.error ??= `agent exited with code ${code}`;
        this.log(this.error ?? "exited");
        this.changed();
      },
    });
  }

  /**
   * Move this task to another agent, in the same folder, branch, queue and
   * thread. Only the agent underneath changes: the driver and its builder
   * are swapped, and the turns so far stay in the thread, each marked with
   * the agent that took it. Nothing in the folder is touched. The task's
   * mode never goes up: `permission` must be the task's own or stricter
   * (switch-agent.mjs says which are open for the target).
   *
   * Only an agent that is idle or has finished its turn can be moved: a
   * turn under way is stopped first by the caller (interrupt). The new
   * agent starts a conversation of its own; what it knows comes from the
   * handoff the person sends it next.
   *
   * @param {string} agent  the agent that takes over
   * @param {{ permission?: string, model?: string|null, why?: object|null }} [o]
   */
  async switchAgent(agent, { permission = this.permission, model = null, why = null, policy = policyFor(agent) } = {}) {
    if (this.cancelled) throw new Error("the task was stopped");
    if (this.marked) throw new Error("this task has read a tab the person handed over, so it stays on its own agent and mode until it ends");
    if (this.status !== "idle" && this.status !== "done") throw new Error(`wait for ${this.label} to finish or stop it first (the task is ${this.status})`);
    if (agent === this.agent) throw new Error(`the task is already on ${this.label}`);
    if (policy.use === INTERACTIVE) throw new AgentUseError(`${FLEET_AGENTS[agent]?.label ?? agent} runs only when you drive it, so a task cannot be moved onto it.`, { agent, by: "person" });
    if (RANK[permission] === undefined || RANK[permission] > (RANK[this.permission] ?? 0)) {
      throw new Error(`the task's mode is "${this.permission}"; a switch never makes it looser than that`);
    }
    const next = this.makeAgent(agent, { permission, model, policy });
    const before = { agent: this.agent, label: this.label };
    const limit = why?.kind === "limit" ? { window: why.window ?? null, resetsAt: why.until ?? null } : null;
    // The old driver goes quietly: its exit is not the task's.
    const old = this.driver;
    this.recorder?.close();
    // The earlier turns stay in the thread, each with the agent that took it.
    for (const c of this.builder.cells) {
      c.agent ??= before.label;
      if (this.builder.model) c.model ??= this.builder.model;
    }
    next.builder.cells.push(...this.builder.cells);
    this.useAgent(next);
    old.close();
    // The old process's connections to the task's tools end with it, so the new one is the only one the board has seen.
    this.resetInbox?.();
    // Whatever waited on the old agent's limit is the next agent's now: prompts sent while it waited go first.
    this.clearLimitTimer();
    if (this.afterLimit.length) this.queue.unshift(...this.afterLimit.map((x) => x.prompt));
    this.afterLimit = [];
    if (this.held?.limit) this.held = null;
    this.turnLimit = null;
    this.turnThrottle = null;
    this.limitStreak = 0;
    this.throttleStreak = 0;
    this.tokenTotal = null;
    this.resumed = false;
    this.switchedFrom = { agent: before.agent, label: before.label, at: now(), limit };
    this.verifyEnabled = this.verifyWanted && !this.assistant;
    this.status = "starting";
    this.stopReason = null;
    this.changed();
    await this.openRecording();
    try {
      await this.startDriver();
    } catch (err) {
      this.fail(err.message);
      throw err;
    }
    if (this.status === "starting") this.status = "idle";
    this.emit("event", { type: "switched", from: before.agent, to: agent, fromLabel: before.label, toLabel: this.label, permission, ...(limit ? { limit } : {}) });
    this.changed();
  }

  /**
   * The task has read page text from a tab the person handed over. From now until the task is closed it
   * only does what the person drives: its mode never goes up (a switch to another agent is refused, and
   * so is ExitPlanMode), nothing is sent to it on its own (no queue, no limit resume, no automatic
   * delivery), and its words stay out of the context server. There is no unmark: the page text stays in the
   * agent's own history until the task ends. Once marked, always marked.
   */
  mark(why = "a handed-over tab") {
    if (this.marked) return this.marked;
    this.marked = { at: now(), why: String(why).slice(0, 80) };
    this.clearLimitTimer();
    if (this.held?.limit) this.held = null;
    this.emit("event", { type: "marked", why: this.marked.why });
    this.changed();
    return this.marked;
  }

  async takeHandoff() {
    const from = this.handoffFrom;
    if (!from) return;
    this.handoffFrom = null;
    try {
      this.handoffText = await from.summary();
    } finally {
      await from.end({ resolved: false });
    }
  }

  /**
   * The agent compacted its own history (Claude Code's SessionStart hook
   * with source "compact" asks here). The context server's summary goes
   * in after it, or null leaves the agent's own compaction alone.
   */
  async contextAfterCompaction() {
    if (!this.context || this.marked) return null;
    const summary = await this.context.summary();
    if (summary) this.log("context help: summary added after compaction");
    return summary;
  }

  fail(message) {
    this.status = "error";
    this.error = message;
    this.endedAt = now();
    this.log(message);
    this.changed();
  }

  /** Every frame, either direction, from whichever driver. */
  onFrame(dir, msg) {
    this.recorder?.frame(dir, msg);
    const cells = this.builder.cells.length;
    this.builder.feed(dir, msg, now());
    // Each turn says which agent took it: the thread goes on across a switch.
    if (this.builder.current && !this.builder.current.agent) this.builder.current.agent = this.label;
    if (this.builder.cells.length !== cells) trimTranscript(this.builder, this.earlier);
    // Once marked, nothing the agent reads or writes goes to the context server: page text stays out of project memory.
    if (!this.marked) this.context?.see(this.builder.current);
    const report = this.tally.report(this.builder.current);
    this.evidence = report.evidence;
    this.validations = report.validations;
    this.lastActivityAt = now();
    for (const obs of readLimitFrame(this.driverKind, dir, msg)) this.sawLimit(obs);
    this.changed();
  }

  /** Something the agent reported about its plan, its limits or its tokens. */
  sawLimit(obs) {
    if (obs.type === "tokens") {
      let { input, output } = obs;
      if (obs.total) {
        // Codex's thread total: this turn's is what it grew by. The first
        // total of a thread resumed from before is not this app's to count.
        const before = this.tokenTotal;
        this.tokenTotal = { input, output };
        if (!before && this.resumed) return;
        if (before && input >= before.input && output >= before.output) {
          input -= before.input;
          output -= before.output;
        }
      }
      this.turnTokens = { input: (this.turnTokens?.input ?? 0) + input, output: (this.turnTokens?.output ?? 0) + output };
      return;
    }
    if (obs.type === "throttle") {
      // A short-lived rate limit, not the plan's: the turn is retried after a short wait.
      this.turnThrottle = obs;
      return;
    }
    if (obs.type === "limit") {
      // A second report of the same hit keeps the reset time the first one had.
      // The fleet's limits keep it (and the journal hears it from them); the turn's event carries it too.
      this.turnLimit = { ...obs, resetsAt: obs.resetsAt ?? this.turnLimit?.resetsAt ?? null };
    }
    this.limits?.observe(this.agent, obs);
  }

  /** A turn that failed: an agent whose only word is its error (an ACP agent's) may say there that it hit a limit. */
  errorLimit(text) {
    if (this.turnLimit || this.turnThrottle || !text) return;
    const said = errorKind(text);
    if (!said) return;
    const source = this.driverKind === "claude" ? "claude-error" : this.driverKind === "codex-exec" ? "codex-error" : "agent-error";
    if (said.kind === "throttle") this.sawLimit({ type: "throttle", source, text: said.text });
    else this.sawLimit({ type: "limit", source, ...said.hit });
  }

  onPermission(p) {
    this.pendingPermission = p;
    this.status = "blocked";
    this.blockedSince = now();
    this.changed();
  }

  /** Refuse `by` when this agent is driven only by the person. */
  checkUse(by) {
    const refusal = this.interactive ? useRefusal(this.agent, by, { label: this.label, policy: this.policy }) : null;
    if (refusal) throw new AgentUseError(refusal, { agent: this.agent, by });
  }

  /** Send a prompt now. `by` is who it comes from; the app's own calls are the person's.
      `steer` ("after-stop") marks a prompt sent by Stop and send, for the thread. */
  prompt(text, { by = "person", steer = null } = {}) {
    this.checkUse(by);
    // A task that holds handed-over text takes only the person's words, and messages the person let through.
    if (this.marked && by !== "person" && by !== "message") throw new Error("this task has read a tab the person handed over, so nothing is sent to it on its own");
    if (this.cancelled) throw new Error("session was stopped");
    if (this.status !== "idle" && this.status !== "done") {
      throw new Error(`session is ${this.status}`);
    }
    if (this.handoffText) {
      text = handoffPrompt(this.handoffText, text);
      this.handoffText = null;
    }
    this.status = "working";
    this.stopping = false;
    this.turnStartedAt = now();
    this.doneAt = null;
    this.stopReason = null;
    this.held = null;
    this.verified = null;
    this.evidence = freshEvidence();
    this.validations = [];
    this.turnLimit = null;
    this.turnThrottle = null;
    this.turnTokens = null;
    this.limitResumed = false; // set by resumeAfterLimit right after it sends
    this.clearLimitTimer();
    if (steer) this.onFrame("c2a", { type: "steer", how: steer });
    this.driver
      .prompt(text)
      .then((r) => {
        this.stopReason = r?.stopReason ?? "end_turn";
        if (r?.error) this.error = r.error;
        if (this.stopReason === "error") this.errorLimit(r?.error);
        if (this.status === "working" || this.status === "blocked") {
          this.pendingPermission = null;
          return this.afterTurn();
        }
        this.changed();
      })
      .catch((err) => {
        if (this.status === "working" || this.status === "blocked") {
          this.stopReason = "error";
          this.evidence.errors++;
          this.log(`turn failed: ${err.message}`);
          this.errorLimit(err.message);
          return this.afterTurn();
        }
        this.changed();
      });
    this.changed();
  }

  /**
   * The repo's own tests, if the person approved this command for this repo.
   * The repo is the person's own folder, never the worktree: an agent can
   * rewrite what the worktree says to run, and so what it asks for.
   */
  runVerify() {
    return verifyRepo(this.cwd, { repo: this.worktree?.repo ?? this.cwd, trust: this.testTrust });
  }

  /**
   * The person just answered a test command's approval: look again. A turn that
   * waited for it gets its verdict now, and a held next prompt goes if it is green.
   */
  async recheckTests() {
    if (this.status !== "done" || this.verified?.verdict !== "unapproved") return false;
    this.status = "checking";
    this.changed();
    try {
      this.verified = await this.runVerify();
    } catch (err) {
      this.log(`verify failed: ${err.message}`);
      this.verified = null;
    }
    if (this.status !== "checking") return true;
    this.status = "done";
    this.doneAt = now();
    // The turn itself was journaled as "unapproved", which is not green. Its tests have a verdict now, so the log says so:
    // a "recheck" counts toward the day's green (journal.mjs) but is not a second turn, and it happens once per held turn.
    if (this.verified?.verdict === "green") this.emit("event", { type: "recheck", verdict: "green" });
    if (this.held && !this.held.limit) this.held = null;
    if (this.queue.length) {
      const gate = this.gate();
      if (gate.open) {
        const next = this.queue.shift();
        this.log(`queue: sending the next prompt (${gate.reason})`);
        this.emit("event", { type: "queue-sent", reason: gate.reason });
        this.prompt(next, { by: "queue" });
        return true;
      }
      this.hold(gate);
    }
    this.changed();
    return true;
  }

  /**
   * A turn ended: check it with the repo's own tests, then send the next
   * queued prompt only on green. Anything else holds the queue, with the
   * reason, until the person decides.
   */
  async afterTurn() {
    if (this.verifyEnabled && this.stopReason !== "error" && this.stopReason !== "cancelled") {
      this.status = "checking";
      this.changed();
      try {
        this.verified = await this.runVerify();
      } catch (err) {
        this.log(`verify failed: ${err.message}`);
        this.verified = null;
      }
    }
    if (this.worktree) this.changes = await worktreeChanges(this.worktree).catch(() => this.changes);
    if (!["checking", "working", "blocked"].includes(this.status)) return;
    this.status = "done";
    this.doneAt = now();
    this.context?.flush();
    // A turn sent after a limit's reset that hits a limit again: the next wait grows.
    const cutShort = this.stopReason !== "end_turn";
    if (this.turnLimit && cutShort) this.limitStreak = this.limitResumed ? this.limitStreak + 1 : 0;
    else this.limitStreak = 0;
    this.throttleStreak = this.turnThrottle && !this.turnLimit && cutShort ? this.throttleStreak + 1 : 0;
    // A turn that went well: a limit the agent hit without naming a reset is over.
    if (this.stopReason === "end_turn") this.limits?.worked(this.agent);
    // Stop and send: the person's message goes next, before anything queued.
    const after = this.afterStop;
    this.afterStop = null;
    this.stopping = false;
    this.emit("event", {
      type: "turn",
      verdict: this.verified?.verdict ?? null,
      stopReason: this.stopReason,
      ms: this.turnStartedAt ? Date.now() - Date.parse(this.turnStartedAt) : 0,
      // Which agent, and what it reported for this turn: its tokens, and a limit it hit.
      agentId: this.agent,
      ...(this.turnTokens ? { tokens: this.turnTokens } : {}),
      ...(this.turnLimit && this.stopReason !== "end_turn" ? { limit: { window: this.turnLimit.window ?? null, resetsAt: this.turnLimit.resetsAt ?? null, source: this.turnLimit.source } } : {}),
      ...(this.turnThrottle && !this.turnLimit && this.stopReason !== "end_turn" ? { throttled: true } : {}),
      ...(after ? { steered: true } : {}),
    });
    if (after) {
      try {
        this.prompt(after.prompt, { by: after.by, steer: "after-stop" });
        this.emit("event", { type: "steer", how: "after-stop", prompt: after.prompt });
      } catch (err) {
        this.log(`stop and send: ${err.message}`);
        this.changed();
      }
      return;
    }
    // What the person chose to send while the agent waited for a limit (CI's failure, say) goes
    // first once nothing holds the agent: it is theirs, so the test gate does not hold it.
    if (this.afterLimit.length) {
      const gate = this.gate();
      if (!gate.limit) return void this.sendAfterLimit();
      this.hold(gate);
      this.changed();
      return;
    }
    if (this.queue.length) {
      const gate = this.gate();
      if (gate.open) {
        const next = this.queue.shift();
        this.log(`queue: sending the next prompt (${gate.reason})`);
        this.emit("event", { type: "queue-sent", reason: gate.reason });
        this.prompt(next, { by: "queue" });
        return;
      }
      this.hold(gate);
    }
    this.changed();
  }

  /**
   * A prompt the person chose to send (CI's failure, say) while the agent
   * waits for a usage limit or cap: it is not sent into the limit, it waits
   * for the reset and goes first then. False when nothing holds the agent
   * (send it as usual), or for an agent the person drives, which they send
   * to themselves.
   */
  deferForLimit(text, { by = "person" } = {}) {
    if (this.interactive || this.cancelled || this.marked) return false;
    const prompt = String(text ?? "").trim();
    if (!prompt) throw new Error("a prompt is required");
    const pause = this.limits?.pausedFor(this.agent) ?? null;
    const heldForLimit = this.status === "done" && this.held?.limit && this.held.kind !== "cap" ? this.held : null;
    if (!pause && !heldForLimit) return false;
    this.afterLimit.push({ prompt, by });
    this.emit("event", { type: "deferred", reason: (pause ?? heldForLimit).reason });
    if ((this.status === "done" || this.status === "idle") && !this.held?.limit && pause) {
      this.hold({ open: false, limit: true, kind: pause.kind, until: pause.until, reason: pause.reason });
    }
    this.changed();
    return true;
  }

  /** Send the first prompt that waited for a limit, as its sender's. */
  sendAfterLimit() {
    const next = this.afterLimit.shift();
    this.emit("event", { type: "limit-resumed", agentId: this.agent });
    this.prompt(next.prompt, { by: next.by });
    this.limitResumed = true;
  }

  /**
   * Hold the queue. A hold for a limit waits for the reset the agent named:
   * the timer looks again a few seconds after it. A reset that is unknown,
   * already past or under a minute away is never waited on by itself (the
   * person resumes): no time is made up for it. A turn sent after a reset
   * that hits a limit again waits at least 15 minutes, doubling (at most 6
   * hours), and a short-lived throttle a minute, doubling; those holds are
   * the app's own retries (`retry`), and say so. So a limit can never turn
   * into a quick loop of retries.
   */
  hold(gate) {
    if (!gate.limit) {
      this.clearLimitTimer();
      this.held = { reason: gate.reason };
      this.emit("event", { type: "held", reason: gate.reason });
      return;
    }
    const nowMs = Date.now();
    const said = gate.until ? Date.parse(gate.until) : null;
    let until = said && said > nowMs + this.limitTiming.floorMs ? gate.until : null;
    let retry = Boolean(gate.retry);
    if (retry) until = gate.until;
    else if (until && this.limitStreak > 0) {
      // Hit again right after the reset it named: at least the backoff, whatever it says now.
      const backoff = Math.min(this.limitTiming.backoffMs * 2 ** (this.limitStreak - 1), 6 * 3_600_000);
      if (nowMs + backoff > said) {
        until = new Date(nowMs + backoff).toISOString();
        retry = true;
      }
    }
    const held = { reason: gate.reason, limit: true, until, kind: gate.kind ?? "limit", ...(retry ? { retry: true } : {}) };
    // The same hold again (a look that found nothing new): no new event, the timer stays.
    if (this.held?.limit && this.held.until === held.until && this.held.kind === held.kind && this.held.reason === held.reason && (this.limitTimer || !until)) return;
    this.held = held;
    this.emit("event", { type: "held", reason: gate.reason, limit: true, until, ...(retry ? { retry: true } : {}) });
    this.clearLimitTimer();
    if (until) {
      this.limitTimer = setTimeout(() => {
        this.limitTimer = null;
        this.resumeAfterLimit();
      }, Math.min(Date.parse(until) - Date.now() + this.limitTiming.slackMs, 2_147_000_000));
      this.limitTimer.unref?.();
    }
  }

  clearLimitTimer() {
    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.limitTimer = null;
  }

  /**
   * After a limit's reset (or the person's Resume now, `force`), carry on:
   * a turn the limit cut short continues first, then the queue goes on as
   * after any turn. Nothing happens while the agent is still paused, for
   * an agent the person drives, or with nothing queued. `ended`: the
   * limits say the pause is over, which is enough for a hold at the
   * person's own cap (they raised it); a hold for a limit the agent hit
   * still waits for its own time. True when a prompt went out.
   */
  resumeAfterLimit({ force = false, ended = false } = {}) {
    if (!this.held?.limit || this.status !== "done" || this.interactive || this.cancelled || this.marked) return false;
    if (!force) {
      const capEnded = ended && this.held.kind === "cap";
      if (!capEnded && (!this.held.until || Date.parse(this.held.until) > Date.now())) return false;
      const still = this.limits?.pausedFor(this.agent);
      if (still) {
        // Another window is still at its limit or cap: wait for that one.
        this.hold({ reason: still.reason, limit: true, until: still.until, kind: still.kind });
        this.changed();
        return false;
      }
    }
    const cut = (this.turnLimit || this.turnThrottle) && this.stopReason !== "end_turn";
    if (cut) {
      const throttled = !this.turnLimit;
      this.log(throttled ? "rate limit eased: continuing the turn it cut short" : "limit reset: continuing the turn it cut short");
      this.emit("event", { type: "limit-resumed", agentId: this.agent });
      this.prompt(throttled ? THROTTLE_RESUME_PROMPT : LIMIT_RESUME_PROMPT, { by: "queue" });
      this.limitResumed = true;
      return true;
    }
    if (this.afterLimit.length) {
      this.sendAfterLimit();
      return true;
    }
    if (!this.queue.length) {
      this.held = null;
      this.changed();
      return false;
    }
    const gate = this.gate({ limits: false });
    if (!gate.open) {
      this.hold(gate);
      this.changed();
      return false;
    }
    this.emit("event", { type: "limit-resumed", agentId: this.agent });
    this.emit("event", { type: "queue-sent", reason: gate.reason });
    this.prompt(this.queue.shift(), { by: "queue" });
    this.limitResumed = true;
    return true;
  }

  /** May the next queued prompt go out on its own? `limits`: false leaves the agent's plan limits out. */
  gate({ limits = true } = {}) {
    if (this.marked) return { open: false, reason: "this task has read a tab you handed over, so nothing is sent on its own" };
    if (this.interactive) return { open: false, reason: "you drive this agent, so nothing is sent on its own" };
    if (limits) {
      // A limit the turn hit, or one the agent (or the person's cap) says still holds: wait for its reset.
      const paused = this.limits?.pausedFor(this.agent) ?? null;
      if (this.turnLimit && this.stopReason !== "end_turn") {
        const until = paused?.until ?? this.turnLimit.resetsAt ?? null;
        const reason = paused?.reason ?? `${this.label} reached a usage limit${until ? "" : " and did not say when it resets"}`;
        return { open: false, limit: true, kind: "limit", until, reason };
      }
      if (this.turnThrottle && this.stopReason !== "end_turn" && !paused) {
        const n = this.throttleStreak;
        if (n > THROTTLE_TRIES) return { open: false, reason: `${this.label} was rate limited ${n} times in a row; send the next step yourself once it has eased` };
        const wait = Math.min(this.limitTiming.throttleMs * 2 ** Math.max(0, n - 1), 30 * 60_000);
        return { open: false, limit: true, kind: "throttle", retry: true, until: new Date(Date.now() + wait).toISOString(), reason: `${this.label} was rate limited for a moment (a short throttle, not its plan's limit)` };
      }
      if (paused) return { open: false, limit: true, kind: paused.kind, until: paused.until, reason: paused.reason };
    }
    if (this.stopReason === "error") return { open: false, reason: "the turn ended with an error" };
    if (this.stopReason === "cancelled") return { open: false, reason: "the turn was stopped" };
    if (this.assistant) return { open: false, reason: "waiting for you to read the reply" };
    const v = this.verified;
    if (v) {
      if (v.verdict === "green") return { open: true, reason: `tests green: ${v.reason}` };
      // The test command was not run for want of the person's OK: held, and it says so.
      if (v.verdict === "unapproved") return { open: false, reason: v.reason };
      return { open: false, reason: v.verdict === "red" ? `tests red: ${v.reason}` : `tests unclear: ${v.reason}` };
    }
    // No test command we could run: fall back to the agent's own runs.
    const runs = this.validations.filter((item) => item.kind === "test");
    if (runs.length && runs.every((item) => item.verdict === "green")) {
      return { open: true, reason: "the agent's own test runs were green" };
    }
    return { open: false, reason: "no green test run to go on" };
  }

  /** How this session's running turn can be steered (steeringOf). */
  get steering() {
    return steeringOf(this.driver, this.driverKind);
  }

  /**
   * Hold the next turn to "ask", for text the app is about to send that
   * other people wrote (an attached Slack thread): a task that edits freely
   * asks for this one turn, then goes back. Throws, so nothing is sent, when
   * the agent cannot be held. A read-only task is already stricter; Codex
   * and ACP agents have no mode between ask and edits to move.
   */
  async holdAsk() {
    if (this.status !== "idle" && this.status !== "done") throw new Error(`wait for the agent to finish first (the session is ${this.status})`);
    if (typeof this.driver.holdAsk !== "function") return;
    if (!(await this.driver.holdAsk())) throw new Error("could not switch the agent to asking before this turn; nothing was sent");
  }

  /**
   * A message for the turn under way, typed by the person. `how`:
   *   "now"   into the turn, where the agent takes input mid-turn
   *   "stop"  end the turn (it stays resumable), then send it as the next
   *           prompt; the stopped turn is not green and runs nothing queued
   * "Send after this turn" is enqueue(). Each steer is an event, and the
   * thread marks it ("sent mid-turn", "after stopping").
   */
  steer(text, { how = "now", by = "person" } = {}) {
    this.checkUse(by);
    const prompt = String(text ?? "").trim();
    if (!prompt) throw new Error("a prompt is required");
    if (this.cancelled) throw new Error("session was stopped");
    if (this.status !== "working" && this.status !== "blocked") throw new Error(`no turn is running (the session is ${this.status})`);
    const can = this.steering;
    if (how === "now") {
      if (!can.now) throw new Error(`${this.label} takes no message mid-turn: stop and send it, or send it after this turn`);
      if (!this.driver.steer(prompt)) throw new Error("the turn has just ended: send it as a reply");
      this.emit("event", { type: "steer", how: "mid-turn", prompt });
      this.changed();
      return { sent: "mid-turn" };
    }
    if (how === "stop") {
      if (!can.stop) throw new Error(`${this.label} cannot be stopped and continued here`);
      // A second Stop and send before the turn has ended adds to the first.
      this.afterStop = this.afterStop ? { prompt: `${this.afterStop.prompt}\n\n${prompt}`, by } : { prompt, by };
      if (!this.stopping) {
        this.stopping = true;
        this.interrupt();
      }
      this.changed();
      return { sent: "after-stop" };
    }
    throw new Error(`unknown way to send: ${how}`);
  }

  /** Line up a prompt for after the next green turn. */
  enqueue(text) {
    // A queued step goes out later without the person: that is automation.
    if (this.interactive) throw new AgentUseError(`${this.label} takes only prompts you send yourself, when it is free: wait for this turn to end, then send it.`, { agent: this.agent, by: "queue" });
    const prompt = String(text ?? "").trim();
    if (!prompt) throw new Error("a prompt is required");
    this.queue.push(prompt);
    // Idle with nothing in flight: there is no turn to wait for.
    if (this.status === "idle" && this.queue.length === 1 && !this.held) {
      this.prompt(this.queue.shift());
      return;
    }
    this.changed();
  }

  /** Rewrite a queued prompt in place. */
  editQueued(index, text) {
    const prompt = String(text ?? "").trim();
    if (index < 0 || index >= this.queue.length) throw new Error("no such queued prompt");
    if (!prompt) throw new Error("a prompt is required");
    this.queue[index] = prompt;
    this.changed();
  }

  /** Move a queued prompt to another place in the line. */
  moveQueued(from, to) {
    if (from < 0 || from >= this.queue.length || to < 0 || to >= this.queue.length) throw new Error("no such queued prompt");
    const [prompt] = this.queue.splice(from, 1);
    this.queue.splice(to, 0, prompt);
    this.changed();
  }

  /** Drop a queued prompt by position. */
  dequeue(index) {
    if (index < 0 || index >= this.queue.length) throw new Error("no such queued prompt");
    this.queue.splice(index, 1);
    if (!this.queue.length) this.held = null;
    this.changed();
  }

  /** Bring this task's worktree onto the person's branch as one commit,
      then remove it. Returns the new commit's short hash. With `into`
      (another task's worktree: the task this one helped) the commit lands
      on that task's branch instead (worktree.mjs mergeWorktree). */
  async merge({ into = null, title = null } = {}) {
    if (!this.worktree) throw new Error("this task works in your checkout directly; there is nothing to merge");
    if (["starting", "working", "blocked", "checking"].includes(this.status)) throw new Error("wait for the agent to finish first");
    // A running dev server writes into the worktree and, on Windows, holds it open.
    await this.stopRun();
    // `title`: what the commit is named after, where the first prompt is not the person's words (a helper's is the board's brief).
    const asked = title ?? this.earlier.prompts[0] ?? this.builder.cells[0]?.prompt ?? this.name;
    const subject = clip(`${this.label}: ${asked.split(/\r?\n/)[0].trim()}`, 72);
    // The body tells the whole story: every prompt sent, and the last check.
    const prompts = [...this.earlier.prompts, ...this.builder.cells.map((c) => c.prompt?.trim()).filter(Boolean)];
    const body = [
      prompts.length > 1 ? `Prompts:\n${prompts.map((p) => `- ${p.split(/\r?\n/)[0]}`).join("\n")}` : null,
      this.verified ? this.verified.verdict === "unapproved" ? `Sochen Board did not run the tests: ${this.verified.reason}.` : `Checked by Sochen Board: ${this.verified.line ?? "tests"} ${this.verified.verdict}, ${this.verified.reason}.` : null,
    ].filter(Boolean).join("\n\n");
    const sha = await mergeWorktree(this.worktree, { message: body ? `${subject}\n\n${body}` : subject, into });
    this.emit("event", { type: "merged", sha, ...(this.changes ?? {}) });
    this.merged = sha;
    // The agent goes first: on Windows its process holds the folder open.
    // Only the process stops; the task stays "done" until it is removed, so
    // nothing flashes as exited.
    const worktree = this.worktree;
    this.merging = true;
    this.driver.close();
    await removeWorktree(worktree);
    this.worktree = null;
    this.changed();
    return sha;
  }

  /** Throw this task's worktree away. */
  async discard() {
    if (!this.worktree) throw new Error("this task has no worktree to discard");
    await this.stopRun();
    this.cancel();
    this.close();
    await removeWorktree(this.worktree);
    this.worktree = null;
    this.changed();
  }

  /** Start the repo's dev server for this task, in its folder, on its PORT. */
  async startRun() {
    if (!this.devRun) {
      this.devRun = new DevRun({ cwd: this.cwd, port: this.ports?.base ?? null, env: this.taskEnv });
      this.devRun.on("change", () => this.changed());
    }
    await this.devRun.start();
  }

  /** Stop the dev server and everything it started; resolves once it has exited. */
  async stopRun() {
    await this.devRun?.stop();
  }

  /** The person overrides a hold: send the next queued prompt now. */
  sendNext() {
    if (!this.queue.length) throw new Error("nothing is queued");
    this.prompt(this.queue.shift(), { by: this.interactive ? "queue" : "person" });
  }

  /** Answer the pending request: an option id, or free text when the
      agent asked a question (`answer: "text"`). */
  answerPermission(optionId, text) {
    const p = this.pendingPermission;
    if (!p) throw new Error("no permission is pending");
    if (p.answer === "text") {
      if (typeof text !== "string" || !text.trim()) throw new Error("an answer is required");
    } else if (p.options.length && !p.options.some((o) => o.optionId === optionId)) {
      throw new Error(`unknown option ${optionId}`);
    }
    this.driver.answerPermission(p.requestId, optionId, text?.trim());
    this.pendingPermission = null;
    this.blockedSince = null;
    this.status = "working";
    this.changed();
  }

  /** Native Claude Code asks through the permission relay. */
  ask(args) {
    if (typeof this.driver.ask !== "function") {
      throw new Error("this driver does not relay permissions");
    }
    // Leaving plan mode would raise the task's mode. An id the driver does not know is answered "no" by decision().
    if (this.marked && /^ExitPlanMode$/.test(String(args?.tool_name ?? ""))) {
      this.log("refused: a marked task may not leave plan mode");
      return `refused-${randomBytes(4).toString("hex")}`;
    }
    return this.driver.ask(args);
  }

  decision(requestId) {
    if (typeof this.driver.decision !== "function") return { decided: true, allow: false };
    return this.driver.decision(requestId);
  }

  /**
   * Interrupt the turn in flight but keep the session, so another prompt
   * can follow (a workflow's nudge to an agent that went quiet). Unlike
   * cancel(), the session stays usable. False when no turn is in flight.
   */
  interrupt() {
    if (this.status !== "working" && this.status !== "blocked") return false;
    const pendingRequestId = this.pendingPermission?.requestId;
    this.pendingPermission = null;
    this.blockedSince = null;
    // `then`: Stop and send, the person's message follows the stop.
    this.driver.cancel({ pendingRequestId, then: Boolean(this.afterStop) });
    this.changed();
    return true;
  }

  /**
   * Work is about to land in this task's worktree from outside its own turns: a helper's, merged
   * by the person ("Use this one"). The task holds still until tookIn(): it is "checking", so no
   * prompt is sent to it (they queue), it cannot be merged, and a second helper's work waits.
   */
  holdForTakeIn() {
    if (!this.worktree) throw new Error("this task works in your checkout directly");
    if (this.takingIn || !["idle", "done", "failed", "stopped"].includes(this.status)) throw new Error(`wait for "${this.name}" to finish first: this changes its files`);
    // The last verdict is about files about to change: it is not shown while they do.
    this.takingIn = { was: this.status, verified: this.verified };
    this.status = "checking";
    this.verified = null;
    this.changed();
  }

  /**
   * The work came in (`landed`), or did not. When it did, the last test verdict no longer says
   * anything about these files: it is dropped, the changes are counted again, and the repo's tests
   * run again as after a turn. A green verdict lets the next queued prompt go, as after a turn.
   */
  async tookIn({ landed = true } = {}) {
    if (!this.takingIn) return;
    const { was, verified } = this.takingIn;
    if (!landed) {
      this.takingIn = null;
      if (this.status === "checking") {
        this.status = was;
        this.verified = verified;
      }
      this.changed();
      return;
    }
    this.changes = await worktreeChanges(this.worktree).catch(() => this.changes);
    this.changed();
    let verdict = null;
    if (this.verifyEnabled) {
      try {
        verdict = await this.runVerify();
      } catch (err) {
        this.log(`verify failed: ${err.message}`);
      }
    }
    this.takingIn = null;
    // Stopped or closed meanwhile: what the tests said is no longer this task's.
    if (this.status !== "checking") return;
    this.verified = verdict;
    this.status = "done";
    this.doneAt = now();
    this.emit("event", { type: "took-in", verdict: verdict?.verdict ?? null });
    if (this.queue.length && !this.held) {
      const gate = this.gate();
      if (gate.open) {
        const next = this.queue.shift();
        this.emit("event", { type: "queue-sent", reason: gate.reason });
        this.prompt(next, { by: "queue" });
        return;
      }
      this.hold(gate);
    }
    this.changed();
  }

  /**
   * Put a card in this task's thread (card-part.mjs): a frame, so the
   * recording holds it, and an event, so the journal does and a thread
   * read back from the store shows it.
   */
  addCard(card) {
    this.onFrame("c2a", { type: "card", card });
    this.emit("event", { type: "card", card });
  }

  /**
   * Messages the person sent mid-turn ("Send now") that the agent had not
   * taken when the turn was stopped: they were not sent. The thread marks
   * them so (a frame, so the recording says so too), and they go back to
   * the person's composer (`returned`), with an event for the journal.
   */
  steerReturned(list) {
    const texts = list.map((m) => m.text).filter(Boolean);
    if (!texts.length) return;
    for (const m of list) this.onFrame("c2a", { type: "steer-returned", uuid: m.uuid ?? null, text: m.text });
    this.returned = { at: now(), texts };
    this.log(`${texts.length === 1 ? "a message" : `${texts.length} messages`} sent mid-turn not taken before the stop: back to the composer`);
    this.emit("event", { type: "steer-returned", prompts: texts });
    this.changed();
  }

  /**
   * Stop means stop. A turn in flight is interrupted through the driver;
   * a session that has not been given one yet is shut down instead, so an
   * agent still booting when you press stop never receives its prompt and
   * never touches the repository.
   */
  cancel() {
    const pendingRequestId = this.pendingPermission?.requestId;
    this.pendingPermission = null;
    this.blockedSince = null;
    this.cancelled = true;
    // Stop means stop: a message waiting on Stop and send is not sent.
    this.afterStop = null;
    if (this.status === "working" || this.status === "blocked") {
      this.driver.cancel({ pendingRequestId });
      this.changed();
      return;
    }
    if (this.status === "starting" || this.status === "idle") {
      this.stopReason ??= "cancelled";
      this.close(); // close() emits its own change
      return;
    }
    this.changed();
  }

  close() {
    this.devRun?.stop();
    this.clearLimitTimer();
    if (this.status !== "exited" && this.status !== "error") {
      this.status = "exited";
      this.endedAt = now();
    }
    this.driver.close();
    this.recorder?.close();
    this.changed();
  }

  snapshot() {
    return {
      id: this.id,
      name: this.name,
      named: this.named,
      agent: this.agent,
      agentLabel: this.label,
      driver: this.driverKind,
      url: this.driver.url ?? null,
      cwd: this.cwd,
      status: this.status,
      stopReason: this.stopReason,
      activity: this.builder.activity,
      plan: this.builder.plan ?? null,
      pendingPermission: this.pendingPermission,
      evidence: this.evidence,
      validations: this.validations,
      verified: this.verified,
      queue: [...this.queue],
      // Prompts the person sent while the agent waited for a limit: they go first after the reset.
      waitingForLimit: this.afterLimit.map((x) => x.prompt),
      held: this.held,
      // Whether automation waits for this agent now (its limit, or the person's cap), and until when.
      limit: this.limits?.pausedFor(this.agent) ?? null,
      steer: this.steering,
      stopping: Boolean(this.stopping && this.afterStop),
      assistant: this.assistant,
      use: this.use,
      worktree: this.worktree ? { branch: this.worktree.branch, repo: this.worktree.repo } : null,
      // The task this one is a helper for, when another task's agent started it.
      helperOf: this.helperOf ?? null,
      // The repo the work is for, even when it runs in a workflow's own worktree.
      repo: this.step?.repo ?? this.worktree?.repo ?? this.cwd,
      step: this.step ?? null,
      ports: this.ports,
      run: this.devRun?.snapshot() ?? null,
      // Whether the agent was given the inbox tools (send_message, list_inbox, ask_person).
      inboxTools: Boolean(this.driver.inboxTools),
      ...(this.inboxOff ? { inboxOff: this.inboxOff } : {}),
      // Messages sent mid-turn that a stop handed back, for the composer (newest `at` wins).
      returned: this.returned,
      changes: this.changes,
      merged: this.merged ?? null,
      lastPrompt: this.builder.current?.prompt ?? null,
      lastReply: lastText(this.builder.current),
      model: this.builder.model ?? this.requestedModel ?? null,
      permission: this.permission,
      // Whether the task has read a tab the person handed over (mark()): it is held to the person's own words from then on.
      marked: Boolean(this.marked),
      // Set when the task moved to another agent: who it came from, when, and the limit that was hit.
      switchedFrom: this.switchedFrom,
      outputTokens: this.builder.totalOutputTokens ?? 0,
      costUsd: typeof this.builder.costUsd === "number" ? this.builder.costUsd : null,
      turns: this.turns,
      startedAt: this.startedAt,
      turnStartedAt: this.turnStartedAt,
      doneAt: this.doneAt,
      blockedSince: this.blockedSince,
      endedAt: this.endedAt,
      lastActivityAt: this.lastActivityAt,
      exitCode: this.exitCode,
      error: this.error,
    };
  }

  doc() {
    const model = this.builder.model ? ` · ${this.builder.model}` : "";
    return {
      cells: this.builder.cells,
      meta: {
        cwd: this.cwd,
        agent: `${this.label}${model} · ${TRANSPORT[this.driverKind] ?? this.driverKind}`,
        startedAt: this.startedAt,
        endedAt: this.endedAt ?? undefined,
        totalOutputTokens: this.builder.totalOutputTokens ?? 0,
        entryCount: this.builder.entryCount,
        earlierCells: this.earlier.cells,
        skippedLines: 0,
      },
    };
  }
}

export class Fleet extends EventEmitter {
  constructor({ record = true, recordDir, log = () => {}, defaults = {}, policy = policyFor, limits = null, limitTiming = undefined } = {}) {
    super();
    this.limitTiming = limitTiming;
    this.resumeGapMs = limitTiming?.gapMs ?? 1_500;
    // Which agents may run on their own; a parameter only so tests can name one.
    this.policy = policy;
    // Every agent's plan usage and limits, from what the agents report (plan-limits.mjs).
    this.limits = limits ?? new PlanLimits({ label: (a) => FLEET_AGENTS[a]?.label ?? labelOf(a) });
    // A pause that ended (a reset, the person's Resume now): queues held for it go on.
    this.limits.on("reset", (agent) => {
      // A little apart, so the tasks of one agent do not all ask it at the same instant.
      let i = 0;
      for (const s of this.sessions.values()) {
        if (s.agent !== agent || !s.held?.limit) continue;
        const t = setTimeout(() => s.resumeAfterLimit({ ended: true }), i++ * this.resumeGapMs);
        t.unref?.();
      }
    });
    this.record = record;
    this.recordDir = recordDir;
    this.log = log;
    // Launch options every session gets unless a launch says otherwise:
    // { relay, settingSources, codexModel, verify }.
    this.defaults = defaults;
    this.sessions = new Map();
    this.counter = 0;
    this.portBlocks = new PortBlocks();
    // Context links of closed sessions, by handoff key, for the next agent on the task.
    this.parked = new Map();
  }

  /**
   * Why this launch may not happen under the agent's policy, or null.
   * `by` is who starts it (agent-policy STARTED_BY); only "person" may
   * start an interactive agent, and even then not with queued steps or
   * another agent's handoff, since neither is the person typing.
   */
  refusal({ agent = "claude", by = null, queue = [], handoff = null } = {}) {
    const policy = this.policy(agent);
    const label = FLEET_AGENTS[agent]?.label ?? labelOf(agent);
    const refuse = (who) => useRefusal(agent, who, { label, policy });
    // Login-copying options and unofficial adapters, preset, override or a named command.
    const driver = FLEET_AGENTS[agent]?.driver ?? "acp";
    return launchRefusal(launchOf(agent, driver))
      ?? refuse(by ?? "unnamed")
      ?? (queue.some((q) => String(q).trim()) ? refuse("queue") : null)
      ?? (handoff ? refuse("handoff") : null);
  }

  /** Spawn a session; returns at once — the agent boots in the background.
      A `prompt` is sent as soon as it is up; `queue` lines up the ones after.
      `by` says who starts it: "person" for New task, else the automation. */
  launch({ agent = "claude", cwd = process.cwd(), name, named = false, prompt, queue = [], fleetUrl, id: givenId, worktree = null, handoff = null, step = null, by = null, helperOf = null, shareCheckout = false, ...options } = {}) {
    const refusal = this.refusal({ agent, by, queue, handoff });
    if (refusal) throw new AgentUseError(refusal, { agent, by });
    const opts = { ...this.defaults, ...options };
    const relay = opts.relay ?? (fleetUrl ? { url: fleetUrl } : null);
    const capability = this.agents().find((entry) => entry.id === agent);
    if (capability && !capability.available) throw new Error(`${capability.label} is not ready: ${capability.reason}`);
    const key = checkoutKey(cwd);
    // A helper that shares its parent's checkout (read-only, set by the caller) is the one launch that may sit beside another writer.
    const occupant = shareCheckout ? null : [...this.sessions.values()].find((session) =>
      WRITER_ACTIVE.has(session.status) && checkoutKey(session.cwd) === key);
    if (occupant) throw new Error(`workspace is busy with ${occupant.name || occupant.agent || "another agent"}`);
    const id = givenId ?? randomBytes(6).toString("hex");
    // `handoff` names the task across agents. A resumed agent keeps the
    // earlier context session; a fresh one gets its summary, then it ends.
    const parked = handoff ? this.parked.get(handoff) : null;
    const client = opts.context ?? null;
    const resumes = Boolean(opts.resume);
    // Only tasks get the inbox tools: a workflow step's agent answers to its run. `by` goes along so the browser tools
    // are offered only to a task a person started.
    // A session that fails to construct leaves a token for no task, which the inbox refuses.
    const inbox = step ? null : (opts.mcp?.open?.(id, { by, agent, permission: opts.permission ?? "ask" }) ?? null);
    const s = new AgentSession({
      id,
      name: name?.trim() || nameFromPrompt(prompt) || `${basename(worktree?.repo ?? cwd) || "agent"}-${++this.counter}`,
      named: Boolean(named && name?.trim()),
      agent,
      cwd,
      relay,
      settingSources: opts.settingSources ?? null,
      codexModel: opts.codexModel ?? null,
      model: opts.model ?? null,
      permission: opts.permission ?? "ask",
      resume: opts.resume ?? null,
      verify: opts.verify ?? true,
      testTrust: opts.testTrust ?? null,
      worktree,
      portBlocks: this.portBlocks,
      record: this.record,
      recordDir: this.recordDir,
      context: client ? (resumes && parked ? parked : client) : null,
      handoffFrom: client && parked && !resumes ? parked : null,
      step,
      policy: this.policy(agent),
      inbox,
      limits: this.limits,
      ...(this.limitTiming ? { limitTiming: this.limitTiming } : {}),
      log: this.log,
    });
    if (parked) {
      this.parked.delete(handoff);
      if (!client) parked.end();
    }
    s.handoffKey = handoff;
    // A helper thread: the task that started it ({ id, name }), kept here so every view can say whose helper it is.
    s.helperOf = helperOf ? { id: String(helperOf.id), name: String(helperOf.name ?? "") } : null;
    s.queue.push(...queue.map((q) => String(q).trim()).filter(Boolean));
    // The task's inbox token goes once: when its agent exits or fails, when the
    // driver lets go of the tools, or when the task closes, whichever comes first.
    let revoked = !inbox;
    s.revokeInbox = () => {
      if (revoked) return;
      revoked = true;
      opts.mcp?.close?.(id);
    };
    s.resetInbox = () => opts.mcp?.reset?.(id);
    s.on("change", () => {
      // An agent that is gone has no use for its token; a task that lingers on the board must not keep it.
      if (s.status === "exited" || s.status === "error") s.revokeInbox();
      this.emit("change", s);
    });
    s.on("event", (event) => {
      // A driver that let go of the inbox tools: its token goes now, not when the task closes.
      if (event.type === "inbox-off") s.revokeInbox();
      this.emit("event", { ...event, id, name: s.name, agent: s.label });
    });
    this.sessions.set(id, s);
    this.emit("change", s);
    s.start()
      .then(() => {
        if (prompt && s.status === "idle") s.prompt(prompt, { by: by ?? "unnamed" });
      })
      .catch((err) => s.fail(err.message));
    return s.snapshot();
  }

  /** Launch, in the task's own git worktree when asked and the folder is a
      repo, so several agents can work on one repo at once. */
  async launchTask({ worktree = false, branch = null, base = null, cwd = process.cwd(), ...rest } = {}) {
    // Refused before a worktree is made for it.
    const refusal = this.refusal(rest);
    if (refusal) throw new AgentUseError(refusal, { agent: rest.agent, by: rest.by ?? null });
    // launch() asks git which checkout each folder is in; ask it here first, without blocking.
    await Promise.all([cwd, ...[...this.sessions.values()].map((x) => x.cwd)].map(checkoutKeyAsync));
    if (!worktree || !(await repoRoot(cwd))) return this.launch({ cwd, ...rest });
    const id = randomBytes(6).toString("hex");
    const wt = await createWorktree({ cwd, id, branch, base });
    await checkoutKeyAsync(wt.path);
    try {
      return this.launch({ ...rest, cwd: wt.path, id, worktree: wt });
    } catch (err) {
      await removeWorktree(wt);
      throw err;
    }
  }

  /**
   * Move a task to another agent in the same folder (AgentSession.switchAgent).
   * Refused like a launch is: an agent that runs only when the person drives
   * it, one that is not set up here, or an unofficial adapter.
   */
  async switchAgent(id, agent, options = {}) {
    const s = this.sessions.get(id);
    if (!s) throw new Error("that task is gone");
    const refusal = this.refusal({ agent, by: "person" });
    if (refusal) throw new AgentUseError(refusal, { agent, by: "person" });
    const capability = this.agents().find((entry) => entry.id === agent);
    if (capability && !capability.available) throw new Error(`${capability.label} is not ready: ${capability.reason}`);
    await s.switchAgent(agent, { ...options, policy: this.policy(agent) });
    return s.snapshot();
  }

  /**
   * The person says `agent` may go again (Resume now): its limit hit is set
   * aside, and its tasks held for a limit carry on. A cap of the person's
   * still holds until they change it.
   */
  resumeAgent(agent) {
    this.limits.clear(agent);
    let sent = 0;
    for (const s of this.sessions.values()) {
      if (s.agent !== agent || !s.held?.limit || s.status !== "done") continue;
      const still = this.limits.pausedFor(agent);
      if (still) {
        // The person's cap still holds: the task now waits for that, and says so.
        s.hold({ reason: still.reason, limit: true, until: still.until, kind: still.kind });
        s.changed();
        continue;
      }
      if (s.resumeAfterLimit({ force: true })) sent++;
    }
    return sent;
  }

  get(id) {
    return this.sessions.get(id) ?? null;
  }

  list() {
    return [...this.sessions.values()].map((s) => s.snapshot());
  }

  agents() {
    return fleetAgentCatalog(process.env, this.policy);
  }

  close(id) {
    const s = this.sessions.get(id);
    if (!s) return false;
    s.close();
    s.revokeInbox?.();
    this.releaseContext(s);
    this.portBlocks.release(s.ports);
    this.sessions.delete(id);
    this.emit("change");
    return true;
  }

  /** A closed session's context: kept for the next agent on its task, or ended. */
  releaseContext(s) {
    if (!s.context) return;
    const resolved = Boolean(s.merged) || s.verified?.verdict === "green";
    // Closed before it booted: the earlier agent's context was never read.
    if (s.handoffFrom) s.handoffFrom.end({ resolved: false });
    if (!s.handoffKey) return void s.context.end({ resolved });
    const before = this.parked.get(s.handoffKey);
    if (before && before !== s.context) before.end({ resolved: before.resolved });
    s.context.resolved = resolved;
    this.parked.set(s.handoffKey, s.context);
  }

  async closeAll() {
    for (const id of [...this.sessions.keys()]) this.close(id);
    const parked = [...this.parked.values()];
    this.parked.clear();
    await Promise.all(parked.map((link) => link.end({ resolved: link.resolved })));
  }
}

let singleton = null;

/** The one fleet per process. The first caller's options stick. */
export function getFleet(opts) {
  singleton ??= new Fleet(opts);
  return singleton;
}

export { AGENTS as ACP_AGENTS };

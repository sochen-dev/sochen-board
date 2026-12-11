/** The shapes the main process sends, and the bridge preload.cjs exposes. */
import type { ThreadLog, ThreadMessage } from "../../shared/thread-ops.mjs";

export type { CellView, PartView, ThreadLog, ThreadMessage } from "../../shared/thread-ops.mjs";
import type { FormSpec, FormValue } from "../../shared/genui.mjs";
export type { CardNode, FormField, FormSpec, FormValue, ThreadCard } from "../../shared/genui.mjs";

/** "unapproved": the repo's test command was not run, because the person has not OK'd it. Never green. */
export type Verdict = "green" | "red" | "unknown" | "unapproved";
export type Permission = "read-only" | "ask" | "edits";

export interface TestRun {
  verdict: Verdict;
  reason: string;
  counts: { total: number; passed: number; failed: number } | null;
  line?: string;
  source?: string;
  outputTail?: string;
}

/** A task's dev server, started with Run. */
export interface RunState {
  status: "idle" | "starting" | "running" | "stopped" | "failed";
  line: string | null;
  url: string | null;
  port: number | null;
  exitCode: number | null;
  error: string | null;
  tail: string;
}

export interface PlanItem {
  content: string;
  status?: string;
}

export interface SwitchOffer {
  kind: "out" | "back";
  from: { id: string; label: string };
  to: string;
  until?: string | null;
  window?: string | null;
  choices: { id: string; label: string; limited: boolean }[];
  text: string;
}

export interface SwitchMode {
  id: Permission;
  label: string;
  note: string | null;
  /** Codex cannot ask: this mode is "as it was", in its sandbox, and says so. */
  noAsk: boolean;
  same: boolean;
}

/** What the switch preview shows: who may take the task, in which mode, and the handoff as it would go. */
export interface SwitchPreview {
  from: { id: string; label: string };
  targets: { id: string; label: string; limited: boolean; options: SwitchMode[] }[];
  to: string;
  permission: Permission;
  current: Permission;
  mustStop: boolean;
  why: { kind: "limit" | "back" | "choice"; until?: string | null; window?: string | null };
  handoff: { text: string; size: number; cut: string | null; cap: number };
  steering: { action: "create" | "prepend"; file: string; after: string; diff: string; where: string } | null;
  worktree: boolean;
}

export interface Session {
  id: string;
  name: string;
  /** The person typed the name; only then is it shared with a team. */
  named?: boolean;
  agent: string;
  agentLabel: string;
  cwd: string;
  status: "starting" | "idle" | "working" | "blocked" | "checking" | "done" | "exited" | "error";
  stopReason: string | null;
  activity: { kind: string; text: string } | null;
  plan: PlanItem[] | null;
  pendingPermission: {
    requestId: string;
    toolCall?: { title?: string; kind?: string };
    options: { optionId: string; name: string; kind?: string }[];
    answer?: "text";
  } | null;
  evidence: { testsPassed: number; testsFailed: number; errors: number; edited: number };
  verified: TestRun | null;
  validations: { key: string; command: string; verdict: Verdict; reason: string }[];
  queue: string[];
  /** Why the queue waits; `limit`: for the agent's usage limit (or the person's cap), until `until` (null: until the person resumes). */
  held: { reason: string; limit?: boolean; until?: string | null; kind?: "limit" | "cap" | "throttle"; retry?: boolean } | null;
  /** Whether automation waits for this task's agent now: a limit it reported, or the person's cap. */
  limit?: LimitPause | null;
  /** Prompts you sent (CI's failure, say) while the agent waited for a limit: they go first after the reset. */
  waitingForLimit?: string[];
  /** How a running turn can be steered: "now" into it, "stop" ends it and sends next; a one-line hint. */
  steer?: { now: boolean; stop: boolean; hint: string | null };
  /** Stop and send was pressed: the turn is ending, the message goes next. */
  stopping?: boolean;
  assistant: boolean;
  /** "interactive": every prompt comes from you; nothing is queued or sent on its own. */
  use?: AgentUse;
  worktree: { branch: string; repo: string } | null;
  /** The task this one is a helper for, when another task's agent started it. */
  helperOf?: { id: string; name: string } | null;
  ports: { base: number; last: number } | null;
  run: RunState | null;
  /** Whether the agent was given the inbox tools (send_message, list_inbox, ask_person). */
  inboxTools?: boolean;
  /** Why the agent's inbox tools were turned off after it started (an older Codex), if they were. */
  inboxOff?: string;
  /** Messages sent mid-turn that a stop handed back before the agent took them: they go back in the composer. */
  returned?: { at: string; texts: string[] } | null;
  changes: { files: number; added: number; removed: number } | null;
  merged: string | null;
  model: string | null;
  permission?: Permission;
  /** Set when the task moved to another agent: who it came from, when, and the limit that was hit. */
  switchedFrom?: { agent: string; label: string; at: string; limit: { window: string | null; resetsAt: string | null } | null } | null;
  /** The offer to move the task: its agent hit a usage limit ("out"), or the first agent is back ("back"). */
  switchOffer?: SwitchOffer;
  costUsd?: number | null;
  lastPrompt: string | null;
  lastReply: string | null;
  turns: number;
  startedAt: string;
  turnStartedAt: string | null;
  doneAt: string | null;
  blockedSince: string | null;
  error: string | null;
  /** A Claude Code session the person started in their own terminal. */
  external?: boolean;
  /** The repo the work is for, even when it runs in a workflow's own worktree. */
  repo?: string;
  /** A workflow step's place in its run. */
  step?: StepPlace | null;
  attention: { tier: 0 | 1 | 2 | 3; reason: string; since: string | null };
}

/** Automation waits for an agent: a usage limit it reported, or the person's cap on a window it reports. */
export interface LimitPause {
  kind: "limit" | "cap";
  /** When it resets, as the agent said; null when it did not say. */
  until: string | null;
  window?: string | null;
  reason: string;
  source?: string;
}

/** One of an agent's plan windows, as the agent reported it. */
export interface PlanWindow {
  id: string;
  label: string;
  /** Percent of the window used, as reported; null when not reported. */
  usedPct: number | null;
  resetsAt: string | null;
  status: "allowed" | "allowed_warning" | "rejected" | null;
  /** False once its reset has passed: the report is stale. */
  current?: boolean;
  /** The person's soft cap on it, in percent. */
  cap: number | null;
}

export interface UseCounts {
  turns: number;
  agentMs: number;
  input: number;
  output: number;
  /** Turns that came with a token report from the agent. */
  tokenTurns: number;
}

/** Plans and limits for one agent: each value with where it came from. */
export interface AgentLimits {
  id: string;
  label: string;
  driver: string;
  reports: { windows: boolean; text: string };
  plan: { at: string; source: string; sourceLabel: string; status: string | null; overage?: boolean; windows: PlanWindow[] } | null;
  hit: { at: string; source: string; sourceLabel: string; window: string | null; limitName: string | null; resetsAt: string | null; text: string | null } | null;
  paused: LimitPause | null;
  context: { at: string; sourceLabel: string; used: number | null; size: number | null; cost: { amount: number; currency: string } | null } | null;
  measured: { today: UseCounts; week: UseCounts; sourceLabel: string };
  caps: Record<string, number>;
}

export interface LimitsState {
  agents: AgentLimits[];
  at: string;
  /** The sidebar's meter: the fullest current window per reporting agent, and pauses. */
  meter: { id: string; label: string; window: { id: string; label: string; usedPct: number; resetsAt: string | null } | null; paused: { kind: "limit" | "cap"; until: string | null } | null }[];
}

/** Whether automation may start an agent, or only the person driving it. */
export type AgentUse = "any" | "interactive";

export interface Agent {
  id: string;
  label: string;
  driver: string;
  assistant: boolean;
  available: boolean;
  status: "ready" | "setup";
  reason: string | null;
  /** As it is signed in now: a personal plan may be stricter than an API key. */
  use: AgentUse;
  /** Why it has that use, in a sentence. */
  why: string;
  /** What a launch is paid with: "Your subscription", "API key, pay per use". */
  billing: string;
  /** A short caution, such as "For heavy automation, an API key is safer." */
  note: string | null;
  /** How it is signed in, for its policy: a plan login, an API key or an enterprise account. */
  auth: "plan" | "api-key" | "enterprise";
  /** Signed in with a personal plan: workflows and factories default to one at a time. */
  onPlan: boolean;
  /** The person may say they sign in with an API key (Settings). */
  keyChoice: boolean;
  /** The app reads how it is signed in from the agent's own settings. */
  detected: boolean;
  permissions: { id: Permission; label: string; hint: string }[];
  permissionNote: string | null;
}

/** Where a workflow step's agent sits in its run. */
export interface StepPlace {
  runId: string;
  workflow: string;
  step: string;
  index: number;
  total: number;
  repo: string;
}

export interface AgentInfo extends Agent {
  path: string | null;
  version: string | null;
  signIn: { state: "signed-in" | "signed-out" | "unknown"; detail: string; source: string | null } | null;
  login: string | null;
  /** How to sign in, in a sentence, from the agent registry. */
  signInHow: string | null;
  /** Not installed: its maker's install command for this computer (null: see the docs), to copy. */
  install: { command: string | null; docs: string } | null;
  /** Names of its own key variables that are set; never their values. */
  keysSet: string[];
  /** Which key variables reach it, in a sentence. */
  envNote: string;
}

export type StepKind = "agent" | "gate" | "person" | "fanout" | "join" | "merge" | "wait";
export type StepStatus = "pending" | "running" | "waiting" | "succeeded" | "failed" | "canceled";

/** One workflow run, as the orchestrator describes it. */
/** Where a task or run came from: an issue, an error, a ticket. */
export interface SourceRef {
  service: string;
  ref: string;
  url: string | null;
  title: string | null;
}

export interface Run {
  id: string;
  /** What the run works on, in the person's words. */
  title: string;
  workflow: string | null;
  version: number | null;
  repo: string;
  inputs: Record<string, string>;
  source?: SourceRef | null;
  notifications?: { to: string | null; on: string; status: "pending" | "sent" | "uncertain" | "failed"; url: string | null; error: string | null }[];
  status: "queued" | "running" | "succeeded" | "failed" | "canceled";
  reason: string | null;
  worktree: string | null;
  branch: string | null;
  attemptsUsed: number;
  maxAttempts: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  steps: {
    name: string;
    kind: StepKind;
    parent: string | null;
    needs: string[];
    attempts: number;
    status: StepStatus;
    reason: string | null;
    strikes: number;
    attempt: { id: number; generation: number; status: string; cause: string; reason: string | null } | null;
    ask?: string;
    answer?: "approve" | "text";
    wakeAt?: string;
    /** A fan-out held to one child at a time on a personal plan, and how to allow more. */
    note?: string;
    output: Record<string, unknown> | null;
  }[];
  /** Person steps waiting on an answer. */
  waiting: { step: string; ask: string; answer: "approve" | "text" }[];
}

export interface Checkpoint {
  step: string;
  seq: number;
  label: string;
  commit: string;
  createdAt: string;
}

/** A workflow found in a repo's .sochen/workflows. */
export interface WorkflowInfo {
  id: number;
  name: string;
  version: number;
  description: string | null;
  inputs: Record<string, { description: string | null; required: boolean; default: string | null; from?: string[] }>;
}

/** A field a post may carry, and whether it is ticked unless the person says otherwise. */
export interface PostField {
  key: string;
  label: string;
  default: boolean;
  sensitive?: boolean;
}

/** One service, as the main process shows it: never its token. */
export interface Integration {
  id: "github" | "linear" | "sentry" | "posthog" | "hubspot" | "slack";
  label: string;
  docs: string;
  secret: { label: string; hint: string };
  fields: { key: string; label: string; placeholder?: string; options?: [string, string][] }[];
  hosts: string[];
  sends: string[];
  sources: Record<string, { label: string; params: string[] }>;
  signals: Record<string, { label: string; params: string[] }>;
  actions: Record<string, { label: string; params: string[]; dedupe?: string }>;
  connected: boolean;
  values: Record<string, string>;
  account: string | null;
  scopes: string[] | null;
  detail: string | null;
  checkedAt: string | null;
  error: string | null;
  /** The run fields ticked for posts to this service. */
  ticked: string[];
  needFields: string[];
  notifyNeeds: boolean;
  notifyRuns: boolean;
}

/** Something a connected service has that can become a task. */
export interface SourceItem {
  ref: string;
  title: string;
  url: string | null;
  meta: string[];
}

export interface Settings {
  repos: { path: string; name: string }[];
  defaultAgent: string;
  apiKeyAgents: string[];
  /** Soft caps on agents' reported plan windows: agent → window → percent. */
  limitCaps?: Record<string, Record<string, number>>;
  useMySettings: boolean;
  codexModel: string | null;
  openAtLogin: boolean;
  notify: boolean;
  theme: "system" | "dark" | "light";
  pill: boolean;
  shortcut: string;
  pauseRunsOnBattery: boolean;
  /** Draw with the graphics card; read at start. */
  hardwareAcceleration?: boolean;
  quietHours: { on: boolean; from: string; to: string };
  mutedProjects: string[];
  defaultPermission: Record<string, Permission>;
  zoom: "1h" | "today" | "since";
  collapsedAgents: string[];
  contextHelp: boolean;
  contextServerPath: string | null;
  teamSharedRepos: string[];
  teamPlainVault: boolean;
  displayName: string | null;
  useSochenName: boolean;
  setupDone: boolean;
  checkForUpdates: boolean | null;
  lastUpdateCheck: string | null;
  /** Repos whose merges wait for CI to be green on the pushed head (changed only through ciGate). */
  ciGate?: string[];
  /** Repos the person said yes to pushing task branches to. */
  pushRepos?: string[];
}

/** The daily update check (main/updates.mjs): on unless the person said no; nothing is sent before the first-run notice. */
export interface UpdateStatus {
  choice: boolean;
  /** This copy checks at all (installed copies); `supported` is the narrower: it can also install by itself. */
  checks: boolean;
  /** A .deb, .rpm or portable copy: told that a new version exists, with a link, nothing downloaded. */
  manual: boolean;
  supported: boolean;
  kind: "nsis" | "appimage" | null;
  reason: string | null;
  status: "unsupported" | "notice" | "off" | "idle" | "checking" | "downloading" | "ready" | "available" | "current" | "error";
  version: string | null;
  percent: number | null;
  error: string | null;
  lastCheck: string | null;
  releasesUrl: string;
}

/** The local context server, as the main process sees it. */
export interface ContextStatus {
  state: "disabled" | "idle" | "missing" | "starting" | "running" | "restarting" | "failed" | "off";
  reason: string | null;
  command: string | null;
  via: "settings" | "bundled" | "build" | "path" | null;
  version: string | null;
  path: string | null;
}

export interface Digest {
  green: number;
  red: number;
  redNames: string[];
  errors: number;
  queueSent: number;
  held: number;
  merged: number;
  answeredFromNotifications: number;
  agentMs: number;
}

export interface Editor {
  id: string;
  label: string;
}

export type Tone = "pass" | "failed" | "plain" | "needs" | "working";

/** One thing waiting on the person, with what can be done about it. */
export interface NeedItem {
  key: string;
  source: "task" | "run" | "stored" | "team" | "inbox" | "testcmd" | "browserform" | "cloudjob" | "slack" | "crew";
  id: string;
  /** For a helper ask: the task whose agent wants it. */
  taskId?: string;
  name: string;
  step?: string;
  /** For a limit hit: the agent to continue with (the one click opens the switch preview). */
  switch?: { kind: "out" | "back"; to: string; toLabel: string };
  kind: "switch" | "testcmd" | "browserform" | "cloudjob" | "permission" | "question" | "held" | "red" | "stopped" | "ready" | "review" | "person" | "stored" | "team-request" | "team-result" | "team-handoff" | "inbox-held" | "inbox-outgoing" | "inbox-question" | "slack-start" | "crew-start";
  tier: number;
  since: string | null;
  title: string;
  /** For a permission or a test command: the command or edit it asks about. */
  command?: string;
  meta: string;
  detail: string | null;
  state: string;
  agent?: string;
  /** The agent's name for its chip, or "Workflow". */
  agentLabel?: string;
  project: string | null;
  chips: { text: string; tone: Tone }[];
  /** `form`: a question's fields, filled in instead of typed (an answer like any other: never primary, never risky). */
  actions: { id: string; label: string; primary?: boolean; risky?: boolean; option?: string; needsText?: boolean; form?: FormSpec }[];
  reply: boolean;
  note: string | null;
  failing: string[];
  queue: string[];
  /** Answered in the main window only: never from the tray, the pill or a notification. */
  windowOnly?: boolean;
  /** A question about a handed-over tab: buttons wake after a moment, no shortcut key answers it. */
  guarded?: boolean;
  /** A message that came from a Slack mention. */
  slack?: boolean;
}

export interface DigestItem {
  key: string;
  kind: string;
  taskId: string | null;
  runId?: string;
  title: string;
  body: string;
  at: string;
}

export interface HistoryTask {
  id: string;
  title: string;
  agent: string | null;
  status: string;
  verdict: Verdict | null;
  project: string | null;
  updatedAt: string;
  /** The agent to carry on with by hand: set for agents that run only when you drive them. */
  continueWith?: string | null;
}

export interface RepoInfo {
  path: string;
  name: string;
  tasks: number;
  worktrees: number;
  needs: number;
}

/** A teammate's task, exactly as they share it. */
export interface SharedTask {
  id: string;
  title: string;
  agent: string;
  status: "starting" | "idle" | "working" | "checking" | "waiting" | "done" | "stopped";
  owner: string;
  paths: string[];
  gate: { verdict: Verdict; passed: number | null; total: number | null } | null;
  branch: string | null;
  repo: string;
  repoTag: string | null;
  since: string | null;
}

export interface Teammate {
  key: string;
  name: string;
  at: string;
  tasks: SharedTask[];
}

export interface TeamMember {
  key: string;
  name: string;
  /** Over all four public keys once their post-quantum keys are known; over the Ed25519 key otherwise. */
  fingerprint: string;
  /** In a team from 0.1.0: the fingerprint a teammate still on 0.1.0 sees for them. */
  classicFingerprint: string | null;
  you: boolean;
  owner: boolean;
  trusted: boolean;
  /** Whether they have post-quantum keys (Sochen Board 0.1.1 or later); null until heard from. */
  pq: boolean | null;
  joinedAt: string | null;
  seenAt: string | null;
}

export interface TeamRequest {
  id: string;
  kind: "review" | "run" | "handoff";
  direction: "in" | "out";
  peer: string;
  peerName: string;
  title: string;
  repo: string;
  note: string;
  state: "waiting" | "accepted" | "declined" | "done" | "sent" | "kept";
  at: string;
  taskId: string | null;
  patchLines: number;
  promptPreview: string | null;
  /** A handoff's summary, its start only. */
  summaryPreview?: string | null;
  /** A handoff: the commit it starts from, and the parts that went. */
  base?: string | null;
  parts?: { summary: boolean; diff: boolean; repo: boolean; note: boolean; prompt: boolean };
  result: { text: string; branch: string | null; at: string; patchLines: number } | null;
}

export interface PatchStats {
  files: number;
  added: number;
  removed: number;
  bytes: number;
  paths: string[];
}

/** What a handoff of a task would carry, for the person to tick. */
export interface HandoffDraft {
  title: string;
  summary: string;
  /** Why the summary is blank: the task read a handed-over tab, so its own words are left out. */
  held?: string;
  prompt: string | null;
  diff: PatchStats;
  repo: { name: string; base: string } | null;
  limitKb: number;
  sizeKb: number;
}

/** A received handoff's diff: all of it, and the files that steer agents or run code here. */
export interface HandoffDiff extends PatchStats {
  parsed: DiffFile[];
  flags: { path: string; why: string[] }[];
  warning: string | null;
}

export interface HandoffDetails {
  handoff: TeamRequest & { summary: string | null; prompt: string | null; diff: HandoffDiff };
  repos: { path: string; name: string; match: "remote" | "name" | null }[];
  agents: { id: string; label: string; use: "any" | "interactive"; permissions: { id: Permission; label: string }[] }[];
  defaultAgent: string | null;
  firstPrompt: string;
}

export interface InboxParty {
  address: string;
  kind: "person" | "agent";
  name: string;
  task?: { id: string; name: string } | null;
}

export interface InboxMessage {
  id: string;
  thread: string;
  at: string;
  direction: "local" | "in" | "out";
  from: InboxParty;
  to: { address: string; name: string };
  text: string;
  state: "held" | "queued" | "delivered" | "dropped" | "refused" | "failed" | "sending" | "sent" | "unread" | "asked" | "answered";
  reason: string | null;
  read: boolean;
  who: string;
  question?: boolean;
}

export interface InboxThread {
  address: string;
  name: string;
  kind: "me" | "task" | "mate" | "mate-task";
  unread: number;
  held: number;
  count: number;
  last: { text: string; at: string; state: string; from: string } | null;
}

export interface InboxView {
  threads: InboxThread[];
  unread: number;
  messages: InboxMessage[];
  addresses: { address: string; name: string; kind: string; note?: string }[];
  auto: string[];
}

export interface TeamView {
  available: { ok: boolean; weak: boolean; reason: string | null; fallback?: boolean };
  name: string | null;
  team: {
    id: string;
    name: string;
    server: string;
    plainHttp: boolean;
    you: string;
    fingerprint: string;
    classicFingerprint: string | null;
    owner: boolean;
    members: TeamMember[];
    invites: { id: string; expiresAt: string }[];
    generation: number;
    /** 2: hybrid post-quantum. 1: a team from 0.1.0, until `needUpdate` members have updated. */
    version: 1 | 2;
    needUpdate: number;
  } | null;
  teammates: Teammate[];
  requests: TeamRequest[];
  connection: { state: "idle" | "connecting" | "online" | "offline"; error: string | null; at: string | null };
  notice: string | null;
}

/** Another live task on the same files. */
export interface Overlap {
  key: string;
  owner: string;
  mine: boolean;
  title: string;
  agent: string;
  paths: string[];
}

export type FactoryItemStatus = "queued" | "running" | "merged" | "done" | "failed" | "rejected" | "dismissed" | "skipped" | "unrouted";

export interface FactoryItem {
  id: number;
  source: string;
  ref: string;
  title: string;
  url: string | null;
  labels: string[];
  untrusted: boolean;
  status: FactoryItemStatus;
  reason: string | null;
  station: string | null;
  runId: string | null;
  tries: number;
  claimedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  mergeSha: string | null;
  /** For a running item: the step its run is on, and whether that waits on a person. */
  step?: string | null;
  waiting?: boolean;
}

export interface Measure { value: number | null; n: number }

export type FactoryMetric = "merged" | "lead" | "first_pass" | "attempts" | "person_wait" | "reverted" | "followup" | "sentry_new" | "posthog";

export interface FactoryView {
  id: number;
  name: string;
  description: string | null;
  repo: string;
  file: string;
  digest: string;
  paused: { at: string; by: "person" | "stop-rule"; reason: string } | null;
  intake: { kind: string; label: string; checkedAt: string | null; error: string | null; everyMs: number | null }[];
  nextSchedule: string | null;
  stations: { id: string; workflow: string; when: { labels: string[]; from: string[]; title: string | null } | null; agent: string | null; permission: Permission | null; fallback?: string | null; paused?: { agent: string; kind: "limit" | "cap"; until: string | null; reason: string; toFallback: boolean } | null }[];
  people: string[];
  limits: {
    /** Runs at once now: the file's own, or the default for its agents' sign-in. */
    concurrent: number;
    /** The file sets concurrent itself. */
    set: boolean;
    /** Why it runs one at a time (a personal plan), and how to allow more. */
    note: string | null;
    daily: { attempts: number; timeMs: number };
    quiet: string | null;
    retries: number;
    stop: { reverts: number | null; red: number | null; last: number } | null;
    now: { why: string | null; active: number; slots: number; attempts: number; timeMs: number; quietNow: boolean; quietEndsAt: string | null };
  };
  stop: {
    last: number;
    reverts: { limit: number | null; n: number; count: number; rate: number | null };
    red: { limit: number | null; n: number; count: number; gates: number; rate: number | null };
    tripped: boolean;
  } | null;
  items: FactoryItem[];
  measures: {
    summary: Record<FactoryMetric, Measure>;
    series: Record<FactoryMetric, { day: string; value: number | null; n: number }[]>;
    minSample: number;
    followupDays: number;
    sentry: { configured: boolean; connected: boolean };
    posthog: { configured: boolean; connected: boolean; insight?: string };
  };
}

export interface FactorySpec {
  name: string;
  intake: { github?: { repo: string; label: string }; linear?: { team: string; label: string }; sentry?: { project: string }; schedule?: { cron: string; task: string } };
  routing: { bugs?: { label: string; workflow: string }; rest: string };
  limits: { concurrent?: number; attempts?: number; quiet?: string; retries?: number; reverts?: number; red?: number };
}

/** Whether integration tokens can be kept (secrets.mjs): `fallback`, the fixed key can be chosen; `weak`, it was. */
export interface Keyring {
  ok: boolean;
  weak?: boolean;
  fallback?: boolean;
  reason: string | null;
}

export interface AppState {
  sessions: Session[];
  agents: Agent[];
  editors: Editor[];
  settings: Settings;
  hooks: { on: boolean; error: string | null };
  context: ContextStatus | null;
  updates: UpdateStatus | null;
  /** Whether this copy can start at login (autostart.mjs): not the portable zip, not from source. */
  loginItem: { supported: boolean; reason: string | null };
  /** Whether git runs here (git --version at start and when a repo is added). */
  git: { installed: boolean; version: string | null };
  today: Digest;
  usage: { agentMs: number; turns: number; green: number; merged: number; costUsd: number | null };
  runs: Run[];
  factories: { factories: FactoryView[]; errors: Record<string, string[]> };
  needs: NeedItem[];
  digest: DigestItem[];
  history: HistoryTask[];
  repos: RepoInfo[];
  away: (Digest & { minutes: number }) | null;
  sinceLeft: string | null;
  counts: { needs: number; working: number };
  team: TeamView | null;
  conflicts: Record<string, Overlap[]>;
  teamShare: { repos: { path: string; name: string; shared: boolean }[]; preview: SharedTask[] };
  inbox: InboxView | null;
  /** CI of each task's latest push, for the dot on its row (main/ci.mjs). */
  ci?: { tasks: Record<string, CiLine> };
  /** Plans and limits, per agent (main/plan-limits.mjs). */
  limits?: LimitsState;
  /** The name the person chose (null until they do), and what setup suggests. */
  me: {
    name: string | null;
    suggested: string;
    /** The Sochen account's profile while signed in (main/profile.mjs); the picture is a small data: URL. */
    sochen: SochenProfile | null;
    useSochenName: boolean;
    /** Whether Sochen sign-in is part of this build, whether the person is signed in, and whether Sochen refused the profile (an older sign-in). */
    sochenAccount: { enabled: boolean; connected: boolean; notShared: boolean };
  };
  passkeys: number;
  platform: string;
  /** This copy's version, from its package. */
  appVersion: string;
  /** When this copy was built and how many days ago (null from source); read from the app itself, no network. */
  build: { builtAt: string | null; ageDays: number | null; oldAfterDays: number };
  window: { maximized: boolean };
}

// ── CI of pushed work (main/ci.mjs, @sochen/integrations src/ci) ─────

export type CiState = "none" | "queued" | "running" | "success" | "failure" | "cancelled" | "skipped";

export interface CiFailing {
  run: string | null;
  runId: number | null;
  job: string | null;
  jobId: number | null;
  url: string | null;
  step: string | null;
  check?: boolean;
}

/** A task's row: its latest push's CI. */
export interface CiLine {
  sha: string;
  state: CiState;
  green: boolean;
  pushes: number;
  pr: { number: number | null; url: string | null } | null;
  failing: CiFailing[];
  at: string | null;
}

export interface CiJob {
  id: number;
  name: string;
  state: CiState;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  url: string | null;
}

export interface CiNode {
  id: string;
  label: string;
  state: CiState;
  matrix: boolean;
  jobs: CiJob[];
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  url: string | null;
  needs: string[];
  column: number;
}

export interface CiPipeline {
  nodes: CiNode[];
  edges: { from: string; to: string }[];
  columns: number;
  edgesKnown: boolean;
}

export interface CiRun {
  id: number;
  name: string;
  title: string | null;
  event: string | null;
  url: string | null;
  attempt: number;
  state: CiState;
  startedAt: string | null;
  updatedAt: string | null;
  edgesKnown: boolean;
  attempts: { attempt: number; latest: boolean; state: CiState; pipeline: CiPipeline }[];
}

export interface CiView {
  sha: string;
  repo: string;
  state: CiState;
  complete: boolean;
  /** Finished, and nothing changed for a minute: no late run is expected. */
  settled: boolean;
  green: boolean;
  failing: CiFailing[];
  runs: CiRun[];
  checks: { id: number | string; name: string; app: string | null; url: string | null; state: CiState }[];
  checkedAt: string;
  error: string | null;
  errorPermanent?: boolean;
  note: string | null;
  paused: boolean;
  nextAt: number | null;
}

export interface CiPush {
  sha: string;
  at: string | null;
  branch: string | null;
  remote: string;
  slug: string | null;
  view: CiView | null;
}

/** The CI tab. */
export interface CiTaskView {
  repo: string | null;
  remote: string | null;
  provider: { id: string; label: string; slug: string; permissions: { name: string; access: string; why: string; optional?: boolean }[] } | null;
  connected: boolean;
  mayPush: boolean;
  gate: boolean;
  pushes: CiPush[];
  pr: { number: number | null; url: string | null } | null;
}

/** The first push to a repo: what the person is asked before it goes. */
export interface PushConfirm {
  repo: string;
  remote: string;
  url: string;
  branch: string;
  ci: string | null;
  /** Commits on the branch the remote does not have yet, the person's own unpushed ones included. */
  unpushed: number | null;
}

/** The Repos page: the latest runs on a repo's default branch. */
export interface CiRepoRuns {
  provider: string | null;
  slug?: string;
  branch?: string;
  reason: string | null;
  runs: { id: number; name: string; title: string | null; url: string | null; event: string | null; sha: string | null; attempt: number; status: string | null; conclusion: string | null; startedAt: string | null; updatedAt: string | null }[];
}

export interface Clip {
  kind: "turn" | "wait" | "held";
  from: number;
  to: number | null;
  label: string | null;
  verdict?: string | null;
}

export interface TimelineRow {
  taskId: string;
  name: string;
  agent: string;
  agentLabel: string;
  owner: string;
  teammate?: boolean;
  overlaps: Overlap[];
  branch?: string | null;
  gate?: SharedTask["gate"];
  paths?: string[];
  project: string;
  external: boolean;
  status: Session["status"] | SharedTask["status"];
  mark: "needs" | "working" | "failed" | "idle";
  reason: string;
  tier: number;
  queued: number;
  clips: Clip[];
}

export interface Timeline {
  start: number;
  end: number;
  now: number;
  ticks: number[];
  zoom: Settings["zoom"];
  sinceLeft: number | null;
  groups: { agent: string; label: string; teammate?: boolean; rows: TimelineRow[]; working: number; needs: number }[];
  done: { taskId: string; name: string; at: number; verdict: Verdict | null }[];
}

export interface ThreadPart {
  /** "steer": a message the person sent while the turn ran, taken into it. */
  kind: "text" | "thinking" | "tool" | "steer";
  text?: string;
  at?: string;
  tool?: {
    id: string;
    name: string;
    input: Record<string, unknown>;
    result?: string;
    isError: boolean;
    status?: string;
    /** What it did, in plain words: "Read src/total.mjs". */
    label?: string;
    group?: "read" | "edit" | "run" | "search" | "web" | "plan" | "helper" | "other";
    /** A message sent mid-turn that a stop left untaken: it was not sent, and went back to the composer. */
  unsent?: boolean;
};
}

export interface Thread {
  cells: { prompt: string; promptAt?: string; parts: ThreadPart[]; stopReason?: string; steer?: "after-stop"; agent?: string; model?: string }[];
  plan: PlanItem[] | null;
  model: string | null;
  total: number;
  external?: boolean;
  stored?: boolean;
}

export interface DiffLine {
  kind: "add" | "del" | "ctx";
  text: string;
  old: number | null;
  new: number | null;
}

export interface DiffFile {
  path: string;
  oldPath: string | null;
  status: "added" | "deleted" | "renamed" | "modified";
  binary: boolean;
  added: number;
  removed: number;
  hunks: { header: string; lines: DiffLine[] }[];
}

export interface TaskUi {
  tab?: "diff" | "terminal" | "preview" | "ci";
  scroll?: number;
  diffFile?: string;
  diffLine?: number;
  diffScroll?: number;
  drafts?: Record<string, string>;
  composer?: string;
}

export interface SwitchItem {
  id: string;
  title: string;
  agent: string | null;
  project: string | null;
  state: string;
  tier: number;
  live: boolean;
  run?: boolean;
  /** A workflow step's place, as small text. */
  step?: string;
  visitedAt?: string;
  field?: string;
  snippet?: string;
  teammate?: boolean;
  owner?: string;
  branch?: string | null;
  paths?: string[];
}

export interface LeftOff {
  youSaid: { text: string; at: string } | null;
  since: { text: string; tone: Tone }[];
  more: number;
  now: { text: string; tone: Tone };
  visitedAt: string | null;
  restore: TaskUi;
  title: string;
}

export interface Challenge {
  challenge: string;
  /** A merge's files that steer agents or run code (hooks, scripts, test commands, CI), with why. */
  files?: { path: string; why: string[] }[];
  filesWarning?: string | null;
  rpId: string;
  user: string;
  userId: string;
  mode: "register" | "assert";
  credentials: string[];
  typedAllowed: boolean;
  /** Said first, before the key or the typed name: a merge whose last test run was not green. */
  warning?: string | null;
  expected: string;
  describe: string;
}

export type Proof =
  | { kind: "register"; challenge: string; clientDataJSON: string; attestationObject: string }
  | { kind: "assert"; challenge: string; credentialId: string; clientDataJSON: string; authenticatorData: string; signature: string }
  | { kind: "typed"; challenge: string; text: string };

export type Go = { route?: Route; taskId?: string; runId?: string };
export type Route = "timeline" | "needs" | "inbox" | "threads" | "task" | "workflows" | "repos" | "team" | "accounts" | "integrations" | "factory" | "settings" | "new" | "browser";

export type SlackKind = "member" | "guest" | "external" | "bot" | "unknown";
export interface SlackPreview {
  id: string;
  workspace: string | null;
  channel: { id: string; name: string | null; shared: boolean | null };
  permalink: string | null;
  truncated: boolean;
  messages: { ts: string; name: string; kind: SlackKind; text: string; files: string[]; tick: boolean }[];
}
export interface SlackTask {
  attached: boolean;
  channel?: string;
  shared?: boolean | null;
  permalink?: string | null;
  count?: number;
  auto?: boolean;
  autoAllowed?: boolean;
  over?: boolean;
  result?: { status: string; tests: { passed: number; failed: number } | null; url: string | null; text: string } | null;
  summary?: string | null;
}

/** The listener for Slack mentions, as Settings shows it. Never a token. */
export interface SlackApp {
  keyring: { ok: boolean; weak?: boolean; fallback?: boolean; reason: string | null };
  hasToken: boolean;
  listen: boolean;
  /** Slack is connected with a bot token (xoxb-), which mentions need. */
  bot: boolean;
  socket: { status: "off" | "connecting" | "connected" | "refused" | "error"; reason: string | null; connections: number | null; since: string | null };
  link: { userId: string | null; pending: boolean };
}
/** One mention that would start a task: the thread as the preview shows it, and what may be started. */
export interface SlackOffer {
  offer: { id: string; author: { name: string; kind: SlackKind }; mentionTs: string; thread: Omit<SlackPreview, "id"> & { id: null } };
  repos: { path: string; name: string }[];
  agents: { id: string; label: string; use: string; permissions: string[] }[];
  defaultAgent: string | null;
}
export interface SlackStatusView {
  attached: boolean;
  allowed?: boolean;
  on?: boolean;
  posted?: boolean;
}

/** What main gives for a tool call's MCP App view (main/mcp-apps.mjs McpAppHost.open). */
export interface McpAppView {
  view: string;
  url: string;
  server: string;
  tool: { name: string; description?: string; inputSchema?: unknown };
  prefersBorder?: boolean;
  input: Record<string, unknown>;
  result: { content: { type: "text"; text: string }[] };
}

export type Result<T = object> = Promise<({ ok: true } & T) | { error: string }>;

/** Sochen Cloud (main/cloud.mjs): the connection, the cloud computer and the terminal. No token ever reaches a window. */
export interface CloudTerminal {
  open: boolean;
  mode: "view" | "control" | null;
  status: "connecting" | "open" | "cut" | "closed";
  note: string | null;
}
export interface SochenProfile {
  name: string | null;
  email: string | null;
  image: string | null;
  plan: string | null;
  syncedAt: string | null;
}
export interface CloudView {
  enabled: boolean;
  connected: boolean;
  connectedAt: string | null;
  keyring: { ok: boolean; weak?: boolean; fallback?: boolean; reason: string | null };
  terminal: CloudTerminal;
}
export interface CloudCredits {
  credits: number;
  plan: string;
  spent_today: number;
  spent_today_with_running: number;
  daily_cap: number;
}
export interface CloudComputer {
  exists: boolean;
  /** none, creating, running, sleeping, stopped. */
  state: string;
  idle_stop_minutes: number;
}
export type CloudTerminalEvent = { type: "data"; bytes: Uint8Array } | { type: "state"; terminal: CloudTerminal };

/** The in-app browser (main/browser.mjs). Main owns the tabs; the page draws the interface and sends what the person did. */
export interface BrowserTab {
  id: number;
  title: string;
  url: string;
  /** The real origin of the page, as a prompt shows it: "slack.com", "localhost:3000". */
  origin: string;
  secure: boolean;
  loading: boolean;
  pinned: boolean;
  /** Not loaded: it loads when shown. */
  discarded: boolean;
  canBack: boolean;
  canForward: boolean;
  audible: boolean;
  popup: boolean;
  pip: boolean;
  fullscreen: boolean;
  focused: boolean;
  find: { matches: number; ordinal: number } | null;
  /** A page the app draws in place of the site: an error, a blocked address, an http site waiting for a yes. */
  page: { kind: "error" | "blocked" | "http" | "age"; title?: string; message?: string; detail?: string; url?: string; origin?: string } | null;
}
export interface BrowserPrompt {
  id: string;
  kind: "permission" | "download" | "external" | "screen";
  tabId: number;
  origin?: string;
  top?: string;
  embedded?: boolean;
  kinds?: string[];
  labels?: string[];
  name?: string;
  size?: number | null;
  risky?: boolean;
  scheme?: string;
  url?: string;
  audio?: boolean;
  choices?: { id: string; name: string; thumb: string | null }[];
  board?: { id: string; name: string; thumb: string | null }[];
}
export interface BrowserSettings {
  searchEngine: string;
  searchCustom: string | null;
  discardMinutes: number;
  maxTabs: number;
  pinned: string[];
  dockWidth: number;
}
/** The tabs agents drive on their own (main/agent-browser.mjs): one group per task, apart from the person's own tabs. */
export interface AgentTab {
  id: number;
  title: string;
  url: string;
  origin: string;
  secure: boolean;
  loading: boolean;
  discarded: boolean;
  popup: boolean;
  waiting: boolean;
  /** A tab the person handed to the task: they sign in there and can type in it. */
  handover?: boolean;
}
export interface AgentTask {
  taskId: string;
  name: string;
  agent: string | null;
  /** The person stopped it: the task's tabs are closed and its browser tools refuse until it is let back on. */
  stopped: boolean;
  tabs: AgentTab[];
}
export interface AgentBrowserSettings {
  devServer: boolean;
  publicSites: boolean;
  deniedSites: string[];
  /** Handovers can only be made stricter here: switched off, or a shorter cap or pause (never longer than 30 and 5 minutes). */
  handover: { off: boolean; minutes: number; idleMinutes: number };
}
/** A tab the person handed to one task. `state`: signin (not armed), armed, paused, ending (sign-out offer), ended. */
export interface HandoverInfo {
  id: string;
  taskId: string;
  state: "starting" | "signin" | "armed" | "paused" | "ending" | "ended";
  origin: string | null;
  startUrl: string;
  tabId: number | null;
  pauseReason: string | null;
  armedAt: string | null;
  endsAt: string | null;
  idleAt: string | null;
  arms: number;
  reads: number;
  chars: number;
  charsCap: number;
  signOut: { url: string; via: string; until: string } | null;
  note: string | null;
  endReason: string | null;
}
export interface HandoverView {
  /** False on a system where handovers are not offered (or switched off). */
  available: boolean;
  /** The one sentence a system that cannot do it shows, and nothing else. */
  refusal: string | null;
  keys: number;
  offers: { taskId: string; name: string; refusal: string | null }[];
  live: HandoverInfo[];
  ended: HandoverInfo[];
  cap: string[];
}
/** "What was done in your name": every action in a handed-over tab, and what page text went to the agent's vendor. */
export interface HandoverRecord {
  empty: boolean;
  entries?: { at: string; handover: string; op: string; target?: string; url?: string; ok: boolean; approvedBy: string; chars?: number; typed?: number; why?: string }[];
  reads?: number;
  chars?: number;
  vendor?: string;
}
/** What a task's browser handed its agent: sizes and places only. It goes on to the agent's vendor with the rest of the conversation. */
export interface AgentRecord {
  empty: boolean;
  agent: string | null;
  reads?: number;
  actions?: number;
  pictures?: number;
  refused?: number;
  textChars?: number;
  pictureBytes?: number;
  sites?: { origin: string; n: number }[];
  recent?: { at: string; op: string; url: string; chars: number; pictureBytes: number; ok: boolean }[];
}
export interface AgentBrowserView {
  settings: AgentBrowserSettings;
  builtIn: string[];
  handover: HandoverView | null;
  /** Per task, how much the browser has handed its agent (the page for it is the task's Browser tab). */
  records: Record<string, { reads: number; actions: number; pictures: number; textChars: number }>;
  tasks: AgentTask[];
}
export interface BrowserView {
  /** The agents' tabs, a separate group from the tabs above. */
  agent: AgentBrowserView;
  active: number | null;
  tabs: BrowserTab[];
  prompts: BrowserPrompt[];
  notices: { id: string; kind: "private"; tabId: number; site: string | null; host: string; reason: string }[];
  downloads: { id: string; name: string; size: number | null; origin?: string; risky?: boolean; state: "asking" | "saving" | "done" | "failed" | "cancelled"; received: number; error?: string }[];
  age: { state: "ok" | "warn" | "block"; days: number | null; warnAfterDays: number; overridden?: boolean };
  settings: BrowserSettings;
  engines: { id: string; label: string }[];
  remembered: { key: string; kind: string; origin: string; top: string; value: "allow" | "deny" }[];
  allowed: { http: string[]; sites: string[] };
}
export type BrowserUi = "address" | "find" | "new-tab" | "toggle";

export interface Bridge {
  state(): Promise<AppState>;
  /** Say what this window draws; all of it comes back, and from then on onState sends only what changed. */
  subscribe(view: "full" | "panel" | "pill"): Promise<Partial<AppState> | null>;
  /** Needs you in full: windows are sent only its top. */
  needsAll(): Result<{ needs: NeedItem[] }>;
  start(spec: { agent: string; cwd: string; prompt: string; name?: string | null; queue?: string[]; worktree?: boolean; branch?: string | null; model?: string | null; permission?: Permission; attachments?: string[]; source?: SourceRef | null; slackAttach?: string | null }): Result<{ session: Session }>;
  answer(id: string, optionId: string, text?: string): Result;
  prompt(id: string, text: string, opts?: { slackAttach?: string | null }): Result<{ sent?: boolean; queued?: boolean }>;
  comment(id: string, comment: { path: string; line: number | null; text: string; code?: string }): Result<{ sent?: boolean; queued?: boolean }>;
  enqueue(id: string, text: string): Result;
  /** Into the running turn ("now"), or stop it and send next ("stop"). */
  steer(id: string, text: string, how: "now" | "stop"): Result<{ sent: "mid-turn" | "after-stop" }>;
  dequeue(id: string, index: number): Result;
  editQueued(id: string, index: number, text: string): Result;
  moveQueued(id: string, from: number, to: number): Result;
  sendNext(id: string): Result;
  cancel(id: string): Result;
  close(id: string): Result;
  seen(id: string, turns: number): Result;
  openFolder(id: string): Result;
  openIn(id: string, editor: string): Result;
  run(id: string): Result;
  stopRun(id: string): Result;
  openPreview(id: string): Result;
  /** `into`: the task this helper worked for ("Use this one"); its work then lands on that task's branch. */
  merge(id: string, proof: Proof, options?: { into?: string }): Result<{ sha: string; into?: string }>;
  /** Push the task's branch with your own git; the first time for a repo it answers `confirm` instead. */
  push(id: string, confirmed?: boolean): Result<{ confirm?: PushConfirm; pushed?: { sha: string; branch: string; remote: string } }>;
  openPr(id: string): Result<{ pr: { number: number | null; url: string | null }; existed: boolean }>;
  ciTask(id: string): Result<{ ci: CiTaskView }>;
  ciRepo(repo: string): Result<{ ci: CiRepoRuns }>;
  ciRefresh(id: string, sha: string): Result;
  /** The person's click: the failing step's log, fenced, as the agent's next prompt. */
  ciSendFailure(id: string, sha: string, jobId: number): Result<{ sent?: boolean; queued?: boolean; waiting?: "limit" }>;
  ciGate(repo: string, on: boolean): Result;
  ciOpenLink(url: string): Result;
  discard(id: string): Result;
  thread(id: string): Result<Thread>;
  /** Follow a task's thread: all of it now, then only what changed (onThread). */
  threadOpen(id: string): Result<{ thread: ThreadLog }>;
  threadClose(id: string): Promise<unknown>;
  diff(id: string): Result<{ base: string; files: DiffFile[]; truncated: boolean }>;
  confirmBegin(request: { action: "merge" | "runApprove" | "handoverStart" | "handoverArm"; id: string; step?: string; url?: string; into?: string }): Result<Challenge>;
  passkeyAddBegin(): Result<Challenge>;
  passkeyAdd(proof: Proof): Result<{ next?: Challenge; added?: string }>;
  act(key: string, actionId: string, payload?: { text?: string; proof?: Proof; option?: string; values?: Record<string, FormValue> }): Result;
  timeline(zoom: Settings["zoom"]): Result<{ timeline: Timeline }>;
  switcher(request: { text?: string; current?: string | null }): Result<{ groups: { id: string; label: string; items: SwitchItem[] }[] }>;
  leftOff(id: string): Result<{ card: LeftOff }>;
  uiEnter(id: string): Result<{ state: TaskUi }>;
  uiSet(id: string, patch: Partial<Record<keyof TaskUi, unknown>>): Result<{ state: TaskUi }>;
  uiLast(current: string | null): Result<{ taskId: string | null }>;
  workflows(repo: string): Result<{ workflows: WorkflowInfo[]; errors: string[] }>;
  /** The example workflow the app can add to a repo with none: its name, where it goes and its text. */
  workflowExample(): Result<{ name: string; path: string; text: string }>;
  /** Writes the example into the repo's .sochen/workflows; never replaces a file. */
  addExampleWorkflow(repo: string): Result<{ file: string }>;
  startRun(spec: { repo: string; workflow: number; inputs: Record<string, string>; source?: SourceRef | null }): Result<{ runId: string }>;
  answerRun(runId: string, step: string, approve: boolean, text?: string, proof?: Proof): Result;
  cancelRun(runId: string): Result;
  retryRun(runId: string): Result;
  checkpoints(runId: string): Result<{ checkpoints: Checkpoint[] }>;
  rollback(runId: string, step: string, seq?: number): Result<{ restored: Checkpoint }>;
  factoryPause(id: number): Result;
  factoryResume(id: number): Result;
  factoryAdd(id: number, work: { title: string; task: string }): Result<{ itemId: number }>;
  factoryDismiss(itemId: number): Result;
  factoryRequeue(itemId: number): Result;
  factoryCheck(): Result;
  factoryReload(): Result;
  factoryCreate(repo: string, spec: FactorySpec): Result<{ file: string }>;
  pickRepo(): Result<{ picked: string | null }>;
  inspectRepo(path: string): Result<{ repo: string | null; branch: string | null; test: { line: string; source: string } | null; workflows: WorkflowInfo[]; errors: string[] }>;
  pickFiles(): Result<{ files: string[] }>;
  setSettings(patch: Partial<Settings>): Result;
  /** Resume now: the agent may go again after a usage limit it reported. */
  limitsResume(agent: string): Result<{ sent: number }>;
  /** A soft cap on a window the agent reports; null clears it. */
  limitsCap(spec: { agent: string; window: string; pct: number | null }): Result;
  refreshAgents(): Result;
  describeAgents(): Result<{ agents: AgentInfo[] }>;
  /** Opens the agent's install (or sign-in) docs from the registry in the browser. */
  openAgentDocs(id: string, which?: "install" | "signIn"): Result;
  copy(text: string): Result;
  /** Opens THIRD-PARTY-NOTICES.txt from the app's resources. */
  openLicences(): Result;
  /** Opens the project's releases page in the browser. */
  openReleases(): Result;
  /** Opens the Git download page in the browser. */
  openGitInstall(): Result;
  /** One file of a task's diff, to the clipboard. */
  copyFileDiff(id: string, path: string): Result;
  hooksPlan(): Result<{ plan: { file: string; adds: unknown } }>;
  hooksEnable(): Result;
  hooksDisable(): Result;
  integrations(): Result<{ integrations: Integration[]; keyring: Keyring; fields: { run: PostField[]; need: PostField[] } }>;
  connectIntegration(id: string, input: { token: string; values: Record<string, string> }): Result<{ integration: Integration }>;
  testIntegration(id: string): Result<{ integration: Integration }>;
  disconnectIntegration(id: string): Result<{ integration: Integration }>;
  configureIntegration(id: string, patch: { values?: Record<string, string>; fields?: string[]; needFields?: string[]; notifyNeeds?: boolean; notifyRuns?: boolean }): Result<{ integration: Integration }>;
  sendTestPost(id: string): Result;
  browseSource(id: string, source: string, params?: Record<string, string>): Result<{ items: SourceItem[] }>;
  sourceItem(id: string, source: string, ref: string): Result<{ prompt: string; source: SourceRef; label: string }>;
  /** Reads a pasted Slack thread link for the preview. Sends nothing to any agent. */
  slackPreview(link: string): Result<{ preview: SlackPreview }>;
  /** The person's ticks: the thread's text is kept in the main process and named by `attachId`. */
  slackConfirm(previewId: string, ticked: string[]): Result<{ attachId: string; count: number; shared: boolean | null }>;
  slackTask(id: string): Result<{ slack: SlackTask }>;
  slackPostResult(id: string): Result<{ text: string }>;
  slackPostSummary(id: string, text: string): Result<{ text: string }>;
  slackAuto(id: string, on: boolean): Result;
  cloud(): Result<{ cloud: CloudView }>;
  cloudConnect(): Result<{ cloud: CloudView }>;
  cloudDisconnect(): Result<{ cloud: CloudView }>;
  cloudProfileSync(): Result<{ result: "ok" | "not-shared" | "offline" | "signed-out"; cloud: CloudView }>;
  cloudCredits(): Result<{ credits: CloudCredits }>;
  cloudComputer(): Result<{ computer: CloudComputer }>;
  cloudStart(): Result<{ computer: object }>;
  cloudStop(): Result<{ computer: object }>;
  /** Opens the terminal: "view" first; "control" only from the person's click. */
  cloudTerminalOpen(mode: "view" | "control", cols: number, rows: number): Result<{ terminal: CloudTerminal }>;
  cloudTerminalInput(data: string): Result<{ sent: boolean }>;
  cloudTerminalResize(cols: number, rows: number): Result<{ sent: boolean }>;
  cloudTerminalClose(): Result;
  cloudOpenLink(url: string): Result<{ opened: boolean }>;
  /** A link in a card an agent showed: https only, shown in full and confirmed first, then your own browser. */
  cardOpenLink(url: string): Result<{ opened: boolean }>;
  /** A tool call's MCP App view: where its sealed frame loads from, and the call's input and result to hand it. */
  mcpAppOpen(taskId: string, toolId: string): Result<McpAppView>;
  /** A view's tools/call, after the person clicked in it: only a tool its server marks for apps. */
  /** `focusedAt`: when the focus went into the view's frame; main matches it with the window's real mouse press. */
  mcpAppCall(view: string, name: string, args: unknown, focusedAt: number): Result<{ result: unknown }>;
  mcpAppClose(view: string): Result;
  /** A view's ui/open-link, after the person clicked in it: shown in full and confirmed first. */
  mcpAppOpenLink(url: string, focusedAt: number): Result<{ opened: boolean }>;
  onCloudTerminal(fn: (event: CloudTerminalEvent) => void): () => void;
  slackApp(): Result<{ app: SlackApp }>;
  slackAppToken(token: string): Result<{ app: SlackApp }>;
  slackAppListen(on: boolean): Result<{ app: SlackApp }>;
  slackAppRemove(): Result<{ app: SlackApp }>;
  slackOffer(id: string): Result<SlackOffer>;
  slackOfferStart(spec: { id: string; repo: string; agent: string; prompt: string; permission: string | null; ticked: string[] }): Result<{ taskId: string }>;
  slackCheck(id: string): Result<{ edited: boolean }>;
  slackLinkBegin(userId: string): Result<{ sent: boolean }>;
  slackLinkConfirm(code: string): Result<{ userId: string }>;
  slackLinkClear(): Result;
  slackStatus(id: string): Result<{ status: SlackStatusView }>;
  slackStatusSet(id: string, on: boolean): Result;
  teamCreate(spec: { server: string; teamName: string; name: string }): Result;
  teamJoin(spec: { code: string; name: string }): Result;
  teamName(name: string): Result;
  teamUsePlainVault(): Result;
  teamInvite(): Result<{ code: string; expiresAt: string }>;
  teamRevokeInvite(id: string): Result;
  teamLeave(): Result;
  teamRemove(key: string): Result;
  teamDismiss(id: string): Result;
  teamClearNotice(): Result;
  teamShare(repo: string, on: boolean): Result;
  teamRequestReview(taskId: string, spec: { to: string; note?: string }): Result;
  teamRequestRun(spec: { to: string; repo: string; prompt: string; title?: string; note?: string }): Result;
  teamSavePatch(id: string): Result<{ saved: string | null }>;
  teamCopyResult(id: string): Result;
  reviewLocal(taskId: string, agent: string): Result<{ taskId: string }>;
  switchPreview(taskId: string, spec: { to?: string; permission?: Permission; note?: string }): Result<{ preview: SwitchPreview }>;
  switchTask(taskId: string, spec: { to: string; permission: Permission; text: string; stop?: boolean; ack?: boolean }): Result<{ session: Session }>;
  switchDismiss(taskId: string, agent: string): Result<unknown>;
  steeringApply(taskId: string): Result<unknown>;
  handoffDraft(taskId: string): Result<{ draft: HandoffDraft }>;
  handoffSend(taskId: string, spec: { to: string; title: string; summary: string; note: string; parts: Record<"summary" | "diff" | "repo" | "note" | "prompt", boolean> }): Result<{ request: TeamRequest }>;
  handoffGet(id: string): Result<HandoffDetails>;
  handoffAccept(id: string, spec: { repo: string; agent: string; prompt: string; permission?: Permission | null; fetch?: boolean }): Result<{ taskId?: string; needsFetch?: boolean; reason?: string }>;
  inboxSend(spec: { to: string; text: string }): Result<{ message: InboxMessage }>;
  inboxRead(thread: string): Result;
  inboxAuto(taskId: string, on: boolean): Result;
  dismissDigest(): Result;
  clearDigest(): Result;
  updatesChoose(on: boolean): Result;
  updatesCheck(): Result<{ checked: boolean }>;
  updatesRestart(): Result<{ restarted: boolean }>;
  browserState(): Result<{ view: BrowserView }>;
  browserOpen(): Result<{ view: BrowserView }>;
  browserDo(spec: { action: string; id?: number; text?: string; on?: boolean; forward?: boolean; next?: boolean; notice?: string; download?: string; key?: string }): Result<{ id?: number }>;
  browserBounds(rect: { x: number; y: number; width: number; height: number; visible: boolean }): Result;
  browserAnswer(spec: { id: string; choice: string }): Result;
  browserSettings(patch: Partial<BrowserSettings>): Result;
  browserHistory(): Result<{ history: { url: string; title: string; at: string }[] }>;
  agentBrowserDo(spec: { action: "stop" | "resume" | "close"; taskId: string; tabId?: number }): Result;
  agentBrowserRecord(taskId: string): Result<{ record: AgentRecord }>;
  handoverStart(spec: { taskId: string; url: string; proof: Proof }): Result<{ handover: HandoverInfo }>;
  handoverArm(spec: { id: string; proof: Proof }): Result<{ handover: HandoverInfo }>;
  handoverDo(spec: { action: "stop" | "takeBack" | "signOut" | "pause"; id: string; yes?: boolean }): Result;
  handoverRecord(taskId: string): Result<{ record: HandoverRecord }>;
  agentBrowserBounds(rect: { x: number; y: number; width: number; height: number; visible: boolean; tabId?: number }): Result;
  agentBrowserSettings(patch: Partial<AgentBrowserSettings>): Result;
  panelHeight(height: number): void;
  openFull(go?: Go): void;
  openPanel(): void;
  pillExpand(open: boolean): void;
  hidePanel(): void;
  minimize(): void;
  maximize(): void;
  closeWindow(): void;
  quit(): void;
  /** The slices of the state that changed since this window was last sent them. */
  onState(fn: (state: Partial<AppState>) => void): () => void;
  onThread(fn: (msg: ThreadMessage) => void): () => void;
  onGo(fn: (go: Go) => void): () => void;
  onBrowser(fn: (msg: { view: BrowserView; ui?: BrowserUi; watch?: { taskId: string; tabId: number } }) => void): () => void;
  onWindow(fn: (w: { maximized: boolean; focused: boolean }) => void): () => void;
}

declare global {
  interface Window {
    sochen: Bridge;
  }
}

export const api = (): Bridge => window.sochen;

/** "12s", "4m", "2h", "3d": how long ago, short. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}

/** "2h 14m", "45m", "under a minute". */
export function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** A clock time in the person's own locale: "10:42". */
export const clock = (ms: number | string) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** The folder's own name, for a row's meta line. */
export const folderName = (path: string | null | undefined) => String(path ?? "").split(/[\\/]/).findLast(Boolean) ?? String(path ?? "");

/** Two letters for an agent's neutral chip: "CC", "CX". */
export function monogram(label: string | null | undefined): string {
  const l = String(label ?? "").trim();
  if (/^claude/i.test(l)) return "CC";
  if (/^codex/i.test(l)) return "CX";
  if (/^workflow/i.test(l)) return "WF";
  const words = l.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return l.slice(0, 2).toUpperCase() || "AG";
}

/** The repo a task's work is for. */
export const repoOf = (s: Pick<Session, "repo" | "worktree" | "cwd">) => s.repo ?? s.worktree?.repo ?? s.cwd;

/** Where a workflow step sits, as small secondary text: "implement · step 1 of 5 in implement-review-merge". */
export function stepLine(step: StepPlace | null | undefined): string | null {
  if (!step?.step) return null;
  const where = step.index && step.total ? ` · step ${step.index} of ${step.total}` : "";
  return `${step.step}${where}${step.workflow ? ` in ${step.workflow}` : ""}`;
}

export const isError = (r: unknown): r is { error: string } => Boolean(r && typeof r === "object" && "error" in r);

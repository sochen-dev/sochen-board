/**
 * Switch agent, in the app: the facts the board holds about a task, the
 * preview the person reads, and the switch itself. The text that goes to
 * the new agent is written by the engine's pure builder
 * (switch-handoff.mjs) from these facts; this module only gathers them
 * (the store's events, git read-only, the task's snapshot) and carries out
 * what the person confirmed. Nothing here switches a task on its own.
 *
 * Also the one-line fix that lets Claude Code read the repo's AGENTS.md
 * (`@AGENTS.md` in CLAUDE.md), offered as a diff the person approves.
 */
import { lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "@sochen/engine/worktree.mjs";
import { buildSwitchHandoff, cutNote } from "@sochen/engine/switch-handoff.mjs";
import { limitedNow, permissionOptions, permissionRefusal, switchOffer, switchTargets } from "@sochen/engine/switch-agent.mjs";

/** The most the person may send as the handoff after editing it. */
export const SEND_CAP = 40_000;

/** Prompts in a task's record that the person did not type: another agent's, CI's, a teammate's, or a handoff's own. */
const NOT_TYPED = new Set(["inbox", "ci", "switch", "team"]);

/**
 * The person's own prompts in a task, word for word, oldest first, from
 * the store's events: the prompt it started with, each one sent after,
 * and each sent mid-turn. What the app or another agent wrote is left out.
 */
export function personPrompts(events) {
  const out = [];
  for (const e of events) {
    const p = e.payload ?? {};
    if (!["started", "prompted", "steer"].includes(e.kind)) continue;
    if (typeof p.prompt !== "string" || !p.prompt.trim()) continue;
    if (NOT_TYPED.has(p.from) || p.handoffFrom) continue;
    out.push(p.prompt);
  }
  return out;
}

/** Turns the task's agent took since the last switch, from the record, for "Switch back". */
export function turnsSince(events, switchedAt) {
  const at = Date.parse(switchedAt ?? "");
  if (!Number.isFinite(at)) return 0;
  return events.filter((e) => e.kind === "turn" && Date.parse(e.ts) > at).length;
}

/** `git diff --numstat` and `--name-status` read together: one row per changed file. */
export function parseChanges(numstat, nameStatus) {
  const status = new Map();
  for (const line of String(nameStatus ?? "").split(/\r?\n/).filter(Boolean)) {
    const [code, ...rest] = line.split("\t");
    status.set(rest.join("\t"), { A: "added", D: "deleted", M: "modified" }[code[0]] ?? "modified");
  }
  const files = [];
  for (const line of String(numstat ?? "").split(/\r?\n/).filter(Boolean)) {
    const [a, r, ...rest] = line.split("\t");
    const path = rest.join("\t");
    const binary = a === "-" && r === "-";
    files.push({ path, added: binary ? 0 : Number.parseInt(a, 10) || 0, removed: binary ? 0 : Number.parseInt(r, 10) || 0, binary, status: status.get(path) ?? "modified" });
  }
  return files;
}

/** Commits from `git log --format=%H%x09%s`, newest first. */
export function parseCommits(log) {
  return String(log ?? "").split(/\r?\n/).filter(Boolean).map((line) => {
    const [sha, ...rest] = line.split("\t");
    return { sha, subject: rest.join("\t") };
  });
}

/**
 * What git says about the task's folder against where the task started
 * (or the last commit, for a task in the person's own checkout). Read
 * only: nothing is staged, reset or stashed. `run` is git, injectable.
 */
export async function readWork({ cwd, base = null, run = git }) {
  const against = base ?? "HEAD";
  const [numstat, nameStatus, others, log] = await Promise.all([
    run(cwd, ["diff", "--numstat", "--no-renames", against]).catch(() => ""),
    run(cwd, ["diff", "--name-status", "--no-renames", against]).catch(() => ""),
    run(cwd, ["ls-files", "--others", "--exclude-standard"]).catch(() => ""),
    base ? run(cwd, ["log", "--format=%H%x09%s", "-n", "60", `${base}..HEAD`]).catch(() => "") : Promise.resolve(""),
  ]);
  const files = parseChanges(numstat, nameStatus);
  // New files an agent made and never staged show as untracked, once, not as changes: leave out the ones already listed.
  const listed = new Set(files.map((f) => f.path));
  const untracked = String(others).split(/\r?\n/).filter((p) => p && !listed.has(p));
  return { diff: { base, files, untracked }, commits: parseCommits(log) };
}

// ── The one line that lets Claude Code read AGENTS.md ────────────────

/** Text with fenced blocks and inline code taken out, so an `@AGENTS.md` shown as an example does not count. */
const bare = (text) => String(text).replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, "").replace(/`[^`\n]*`/g, "");

/** Whether CLAUDE.md pulls AGENTS.md in with Claude Code's `@` import. */
export const importsAgents = (claude) => /(^|\s)@(\.\/)?AGENTS\.md(?=\s|$|[.,;:)])/m.test(bare(claude));

/**
 * Claude Code reads CLAUDE.md, not AGENTS.md; Codex reads AGENTS.md. A
 * repo with AGENTS.md and no import gives the two agents different
 * instructions. This says what one added line would fix, as a diff.
 *
 * @param {{ agents: string|null, claude: string|null, claudeIsLink?: boolean }} o  file texts (null: no such file)
 * @returns {null | { action: "create" | "prepend", file: string, after: string, diff: string }}
 */
export function steeringCheck({ agents, claude, claudeIsLink = false }) {
  if (agents === null || claudeIsLink) return null;
  if (claude !== null && importsAgents(claude)) return null;
  if (claude === null) {
    return { action: "create", file: "CLAUDE.md", after: "@AGENTS.md\n", diff: "--- /dev/null\n+++ b/CLAUDE.md\n@@ -0,0 +1 @@\n+@AGENTS.md\n" };
  }
  const after = claude.trim() ? `@AGENTS.md\n\n${claude}` : "@AGENTS.md\n";
  const context = claude.split("\n").slice(0, 3);
  const diff = ["--- a/CLAUDE.md", "+++ b/CLAUDE.md", `@@ -1,${context.length} +1,${context.length + 2} @@`, "+@AGENTS.md", "+", ...context.map((l) => ` ${l}`)].join("\n") + "\n";
  return { action: "prepend", file: "CLAUDE.md", after, diff };
}

/** Read AGENTS.md and CLAUDE.md in a folder, without following a link out of it. */
export async function readSteering(dir) {
  const read = async (name) => {
    try {
      const st = await lstat(join(dir, name));
      if (st.isSymbolicLink()) return { text: null, link: true, present: true };
      return { text: await readFile(join(dir, name), "utf8"), link: false, present: true };
    } catch {
      return { text: null, link: false, present: false };
    }
  };
  const [agents, claude] = await Promise.all([read("AGENTS.md"), read("CLAUDE.md")]);
  return {
    present: [agents.present && "AGENTS.md", claude.present && "CLAUDE.md"].filter(Boolean),
    check: steeringCheck({ agents: agents.link ? "" : agents.text, claude: claude.text, claudeIsLink: claude.link }),
  };
}

/**
 * The switch, for the app. `deps` are the pieces index.mjs already holds:
 *
 * @param {object} deps
 * @param {import("@sochen/engine/fleet.mjs").Fleet} deps.fleet
 * @param {{ add(e: object): void }} deps.journal
 * @param {{ events(q: object): object[] }} deps.store
 * @param {() => object[]} deps.catalog   the app's agent list, with each agent's modes
 * @param {(taskId: string) => { title: string, detail?: string }[]} deps.needsFor  what waits on the person in this task
 * @param {(line: string) => void} [deps.log]
 */
export function createSwitcher({ fleet, journal, store, catalog, needsFor, log = () => {}, run = git }) {
  const dismissed = new Set();

  /** The offer a task shows (limit hit, or the other agent back), or null. */
  const offerOf = (snap, { limits = fleet.limits.view(), now = Date.now() } = {}) => switchOffer({ task: snap, catalog: catalog(), limits, now, dismissed });

  /** Snapshots with their offers, for the windows. */
  const withOffers = (sessions) => {
    if (!sessions.length) return sessions;
    const limits = fleet.limits.view();
    const list = catalog();
    const now = Date.now();
    return sessions.map((s) => {
      const offer = switchOffer({ task: s, catalog: list, limits, now, dismissed });
      return offer ? { ...s, switchOffer: offer } : s;
    });
  };

  function target(snap, to) {
    const list = switchTargets({ task: snap, catalog: catalog(), limits: fleet.limits.view() });
    const found = list.find((t) => t.id === to);
    if (!found) throw new Error("that agent cannot take this task: it is not set up on this computer, it runs only when you drive it, or it cannot keep the task's mode");
    return found;
  }

  /** Why the task moves, from what the board knows now. */
  function whyOf(snap, limits = fleet.limits.view()) {
    if (limitedNow(limits, snap.agent)) {
      const hit = limits[snap.agent].hit;
      return { kind: "limit", until: hit.resetsAt ?? null, window: hit.window ?? null };
    }
    if (snap.switchedFrom?.limit) return { kind: "back" };
    return { kind: "choice" };
  }

  async function facts(s, snap, to, note, why) {
    const events = store.events({ taskId: snap.id });
    const work = await readWork({ cwd: s.cwd, base: s.worktree?.base ?? null, run });
    const steering = await readSteering(s.cwd);
    const since = snap.switchedFrom?.limit ? { label: snap.agentLabel, turns: turnsSince(events, snap.switchedFrom.at), at: snap.switchedFrom.at } : null;
    return {
      steering,
      input: {
        from: { label: snap.agentLabel },
        to: { label: to.label },
        taskName: snap.name,
        prompts: personPrompts(events),
        ...work,
        check: snap.verified,
        needs: needsFor(snap.id),
        lastReply: snap.lastReply,
        steering: steering.present,
        why,
        since,
        note,
      },
    };
  }

  /** Everything the preview shows: who may take the task, in which mode, and the handoff text as it would go. */
  async function preview(id, { to, permission = null, note = "" } = {}) {
    const s = fleet.get(id);
    if (!s) throw new Error("that task is gone");
    const snap = s.snapshot();
    const targets = switchTargets({ task: snap, catalog: catalog(), limits: fleet.limits.view() });
    const chosen = targets.find((t) => t.id === to) ?? targets[0];
    if (!chosen) throw new Error("no other agent is set up here that can take this task");
    const why = whyOf(snap);
    const { input, steering } = await facts(s, snap, chosen, note, why);
    const built = buildSwitchHandoff(input);
    const mode = chosen.options.find((o) => o.id === permission) ?? chosen.options.find((o) => o.same) ?? chosen.options[0];
    return {
      from: { id: snap.agent, label: snap.agentLabel },
      targets: targets.map(({ id: tid, label, limited, options }) => ({ id: tid, label, limited, options })),
      to: chosen.id,
      permission: mode.id,
      current: snap.permission,
      // A turn under way is stopped first, with the person's say-so.
      mustStop: ["working", "blocked", "checking", "starting"].includes(snap.status),
      why,
      handoff: { text: built.text, size: built.size, cut: cutNote(built.cut), cap: SEND_CAP },
      steering: steering.check && s.worktree ? { ...steering.check, where: s.worktree.branch } : null,
      worktree: Boolean(s.worktree),
    };
  }

  /** Wait for a stopped turn to end (the agent's own stop, then the board's test run). */
  async function settle(s, ms = 20_000) {
    const t0 = Date.now();
    while (["working", "blocked", "checking"].includes(s.status)) {
      if (Date.now() - t0 > ms) throw new Error(`${s.label} did not stop in time; try again in a moment`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /**
   * Switch, as the person confirmed it: `text` is the handoff as they
   * left it, `stop` their yes to stopping a turn under way, `ack` their
   * having read that Codex does not ask before editing.
   */
  async function switchTo(id, { to, permission, text, stop = false, ack = false } = {}) {
    const s = fleet.get(id);
    if (!s) throw new Error("that task is gone");
    const first = s.snapshot();
    const t = target(first, to);
    const body = String(text ?? "").replace(/\r\n?/g, "\n").trim();
    if (!body) throw new Error("the handoff is empty: the new agent would not know what it is for");
    if (body.length > SEND_CAP) throw new Error(`the handoff is ${body.length.toLocaleString("en-US")} characters; at most ${SEND_CAP.toLocaleString("en-US")} go`);
    const refusal = permissionRefusal({ current: first.permission, permission, driver: t.driver, modes: t.options.map((o) => o.id), ack });
    if (refusal) throw new Error(refusal);
    if (["working", "blocked", "checking"].includes(s.status)) {
      if (!stop) throw new Error(`${s.label} is working: stop it first, or choose Stop and switch`);
      s.interrupt();
      await settle(s);
    } else if (s.status === "starting") {
      throw new Error(`${s.label} is still starting`);
    }
    const snap = s.snapshot();
    const why = whyOf(snap);
    await fleet.switchAgent(id, to, { permission, why });
    s.prompt(body, { by: "person" });
    journal.add({ type: "prompted", id, prompt: body, from: "switch" });
    log(`switched ${snap.name} from ${snap.agentLabel} to ${s.label}`);
    return { session: s.snapshot() };
  }

  /** Set an offer aside: "Switch back" is not asked again for this task until it moves again. */
  function dismiss(id, agent) {
    dismissed.add(`back:${id}:${agent}`);
  }

  /** The one line, written in the task's worktree, not committed. Only when the person clicked. */
  async function applySteering(id) {
    const s = fleet.get(id);
    if (!s?.worktree) throw new Error("this works for tasks that have their own worktree: Sochen Board does not edit your own checkout");
    const { check } = await readSteering(s.worktree.path);
    if (!check) throw new Error("nothing to change: CLAUDE.md already reads AGENTS.md");
    await writeFile(join(s.worktree.path, check.file), check.after);
    journal.add({ type: "steering-written", id, file: check.file, action: check.action });
    return { steering: null };
  }

  return { offerOf, withOffers, preview, switchTo, dismiss, applySteering, permissionOptions };
}

/**
 * The test commands the person approved, one per repo, kept in the app's
 * data folder (settings.json, `testApprovals`), never in a worktree.
 *
 * The board runs the repo's test command after every turn, outside any
 * sandbox, as the person; the command comes from files an agent can edit
 * (`.sochen.json`, package.json). So the first time a repo's resolved
 * command is seen, and whenever it changes from the last approved one (the
 * exact line, the script behind it, the folder it runs in), it is not run:
 * it waits in Needs you, with the exact command, for Run or Don't run.
 *
 * The engine asks through `check` (engine/src/test-trust.mjs says how a
 * verdict reads while it waits). Answers are made only through `decide`,
 * which the renderer reaches through the main window's Needs-you action.
 */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { commandId } from "@sochen/engine/test-trust.mjs";

/** A repo's key: its resolved path, compared without case on Windows. */
export const repoKey = (repo, platform = process.platform) => {
  const path = resolve(String(repo ?? ""));
  return platform === "win32" ? path.toLowerCase() : path;
};

/** The id of one ask in Needs you: the repo and the exact command, so an answer is to what was shown. */
export const askKey = (p) => createHash("sha256").update(`${p.key}\n${p.id}`).digest("hex").slice(0, 24);

export class TestTrust {
  /**
   * @param {object} o
   * @param {() => Record<string, object>} o.read   the saved approvals (settings.testApprovals)
   * @param {(next: Record<string, object>) => unknown} o.write
   * @param {() => void} [o.onChange]  the list of asks changed
   * @param {() => string} [o.now]
   */
  constructor({ read, write, onChange = () => {}, now = () => new Date().toISOString() }) {
    this.read = read;
    this.write = write;
    this.onChange = onChange;
    this.now = now;
    this.asking = new Map(); // repo key → the command waiting for the person
  }

  /** "approved" | "declined" | "pending" for this repo's resolved command. */
  check(repo, command) {
    const key = repoKey(repo);
    const id = commandId(command);
    const saved = this.read()?.[key];
    if (saved?.id === id) {
      if (this.asking.delete(key)) this.onChange();
      return saved.decision === "run" ? "approved" : "declined";
    }
    // New, or changed since the last answer: ask again, whatever was answered before.
    const waiting = this.asking.get(key);
    if (waiting?.id !== id) {
      this.asking.set(key, {
        repo: String(repo),
        key,
        id,
        line: String(command.line),
        script: command.script ?? null,
        dir: command.dir ?? "",
        source: command.source ?? null,
        since: waiting?.since ?? this.now(),
        // A command that was approved before and has changed is the one to look at hardest.
        changed: Boolean(saved),
        previous: saved ? { line: saved.line, script: saved.script ?? null, dir: saved.dir ?? "" } : null,
      });
      this.onChange();
    }
    return "pending";
  }

  /** What waits on the person: one entry per repo. */
  pending() {
    return [...this.asking.values()];
  }

  /**
   * The person's answer to the ask `ask` (askKey). It names the repo and the
   * exact command, so a command that changed after the ask was drawn is
   * never approved by an answer to the old one.
   */
  async decide(ask, decision) {
    if (decision !== "run" && decision !== "skip") throw new Error(`unknown answer ${decision}`);
    const waiting = this.pending().find((p) => askKey(p) === ask);
    if (!waiting) throw new Error("that test command changed or was already answered: look again");
    const { key, id } = waiting;
    const next = { ...(this.read() ?? {}) };
    next[key] = { id, decision, line: waiting.line, script: waiting.script, dir: waiting.dir, repo: waiting.repo, at: this.now() };
    await this.write(next);
    this.asking.delete(key);
    this.onChange();
    return waiting;
  }
}

/**
 * After the person answers a repo's test command: every task of that repo whose turn waited for the OK
 * gets its verdict now. `fleet.list()` gives snapshots, which have no methods; the live session is
 * `fleet.get`'s, so a waiting turn is never skipped for want of one.
 */
export async function recheckWaiting(fleet, key, log = () => {}) {
  for (const { id } of fleet.list()) {
    const live = fleet.get(id);
    if (live && repoKey(live.worktree?.repo ?? live.cwd) === key) await live.recheckTests().catch((err) => log(`recheck: ${err.message}`));
  }
}

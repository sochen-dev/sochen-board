/**
 * OS notifications for "your move", and the digest for everything else.
 *
 * notify-policy.mjs decides (interrupt, digest, or already told); this
 * file shows the interruption the way each OS can:
 *
 *   - Windows: a toast with Approve and Deny (or Send anyway) buttons.
 *     Buttons need a Start-menu shortcut carrying the app's
 *     AppUserModelID; the installer makes one, a development run makes
 *     its own (ensureDevShortcut in index.mjs).
 *   - Linux: libnotify's own buttons through `notify-send --action`,
 *     where that is installed and new enough; otherwise a plain
 *     notification that opens the item when clicked.
 *
 * Risky actions (merging) are never offered on a notification: they need
 * a passkey, so the notification opens the app instead.
 */
import { spawn, execFile } from "node:child_process";
import { Notification } from "electron";
import { failureLog, itemOf, notifySendArgs, runItemOf } from "./notify-policy.mjs";

/** Whether this Linux has a notify-send that knows --action. */
function linuxActions() {
  if (process.platform !== "linux") return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile("notify-send", ["--help"], { timeout: 3_000 }, (err, stdout) => resolve(!err && /--action/.test(String(stdout))));
  });
}

/**
 * @param {object} o
 * @param {import("./notify-policy.mjs").NotificationGate} o.gate
 * @param {(id: string) => object | null} o.find      a live session by id
 * @param {(event: object) => void} o.record          the journal
 * @param {(target: { taskId?: string, runId?: string }) => void} o.onOpen
 * @param {(runId: string, step: string, approve: boolean) => void} o.answerRun
 * @param {(taskId: string) => boolean} [o.windowOnly]  tasks whose approvals are answered in the main window only
 * @param {string | null} o.icon                       a PNG for the notification
 */
export function createNotifier({ gate, find, record, onOpen, answerRun, windowOnly = () => false, icon = null, log = () => {} }) {
  const live = new Set(); // keep shown notifications referenced until they close
  const children = new Set();
  const failed = failureLog(log);
  let actionsOnLinux = null;
  linuxActions().then((ok) => {
    actionsOnLinux = ok;
  });

  /** Show one item; `actions` are `{ key, label, run }`. */
  function show(item, actions) {
    const open = () => onOpen({ taskId: item.taskId ?? undefined, runId: item.runId ?? undefined, route: item.route ?? undefined });
    const pick = (key) => {
      if (key === "default" || key === undefined) return open();
      const action = actions.find((a) => a.key === key);
      try {
        action?.run();
      } catch (err) {
        log(`notification action failed: ${err.message}`);
        open();
      }
    };
    if (process.platform === "linux" && actionsOnLinux && actions.length) {
      const child = spawn("notify-send", notifySendArgs({ title: item.title, body: item.body, actions, icon }), { stdio: ["ignore", "pipe", "ignore"] });
      children.add(child);
      let out = "";
      child.stdout.on("data", (c) => (out += c));
      child.on("error", (err) => {
        children.delete(child);
        failed(err);
      });
      child.on("close", () => {
        children.delete(child);
        const key = out.trim().split(/\r?\n/).at(-1);
        if (key) pick(key);
      });
      return;
    }
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: item.title,
      body: item.body,
      ...(icon ? { icon } : {}),
      actions: process.platform === "win32" ? actions.map((a) => ({ type: "button", text: a.label })) : [],
      timeoutType: actions.length ? "never" : "default",
    });
    n.on("click", open);
    n.on("action", (details, legacyIndex) => pick(actions[details?.actionIndex ?? legacyIndex]?.key));
    n.on("close", () => live.delete(n));
    n.on("failed", (_e, error) => {
      live.delete(n);
      failed(error);
    });
    live.add(n);
    n.show();
  }

  /** The buttons an item gets on the notification itself: never a risky one. */
  function actionsFor(item) {
    const s = item.taskId ? find(item.taskId) : null;
    // A turn that carries a Slack message is answered in the main window, never from here.
    if (item.taskId && windowOnly(item.taskId)) return [];
    if (item.kind === "ask" && s) {
      const p = s.pendingPermission;
      const allow = p?.options?.find((o) => /allow/i.test(o.kind ?? o.optionId))?.optionId ?? "allow_once";
      const reject = p?.options?.find((o) => /reject/i.test(o.kind ?? o.optionId))?.optionId ?? "reject_once";
      const answer = (option, word) => () => {
        const current = find(item.taskId);
        if (current?.pendingPermission?.requestId !== p?.requestId) return;
        current.answerPermission(option);
        record({ type: "answered", from: "notification", id: item.taskId });
        log(`answered ${word} from the notification`);
      };
      return [
        { key: "approve", label: "Approve", run: answer(allow, "approve") },
        { key: "deny", label: "Deny", run: answer(reject, "deny") },
      ];
    }
    if (item.kind === "held" && s) {
      return [{ key: "send", label: "Send anyway", run: () => find(item.taskId)?.sendNext() }];
    }
    if (item.kind === "person" && !item.risky && item.answer !== "text") {
      return [
        { key: "approve", label: "Approve", run: () => answerRun(item.runId, item.step, true) },
        { key: "reject", label: "Reject", run: () => answerRun(item.runId, item.step, false) },
      ];
    }
    return [];
  }

  function consider(item) {
    if (!item) return null;
    const decision = gate.decide(item);
    if (decision === "toast") show(item, actionsFor(item));
    return decision;
  }

  return {
    /** A session changed. */
    session(session) {
      if (!session) return null;
      return consider(itemOf(typeof session.snapshot === "function" ? session.snapshot() : session));
    },
    /** A teammate's request or answer (team-board.mjs). It only ever opens the app: accepting runs an agent. */
    team(item) {
      return consider(item);
    },
    /** An agent reached its usage limit, or the pause it caused ended (limitItemOf). Opens Agents and settings; no buttons. */
    limit(item) {
      return consider(item);
    },
    /** CI went red (the person's move) or green on a task's pushed work (ci.mjs). It only opens the task. */
    ci(item) {
      return consider(item);
    },
    /** A run is waiting on the person at `waiting.step`. */
    run(run, waiting, { risky = false } = {}) {
      return consider({ ...runItemOf(run, waiting), risky, answer: waiting.answer });
    },
    close() {
      for (const child of children) child.kill();
      for (const n of live) n.close();
    },
  };
}

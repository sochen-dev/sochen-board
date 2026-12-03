/**
 * How an agent step reaches an agent: as a session in the engine's fleet.
 *
 * Each attempt is one fleet session, so it runs the person's own CLI on
 * their own login (the engine's drivers), shows on the board like any
 * task, and asks for permissions through the same relay. The orchestrator
 * sees only what it needs, through hooks:
 *
 *   event()               any frame from the agent: it is alive
 *   session(id)           the agent's own session id, for a later resume
 *   blocked(on, detail)   it is waiting on the person, or no longer is
 *   turn({ stopReason, reply, error, limit, throttled })   the turn ended (limit: a usage limit the agent reported; throttled: a short rate limit)
 *   exit(message)         the agent stopped without being asked to
 *
 * and steers it with the handle: nudge(text) interrupts the turn and
 * prompts again in the same conversation; stop() ends the session.
 *
 * A runner is anything with `start(spec, hooks) → handle`; tests use a
 * scripted one.
 */
export class FleetRunner {
  /** @param {import("@sochen/engine/fleet.mjs").Fleet} fleet */
  constructor(fleet) {
    this.fleet = fleet;
    this.launched = new Set();
  }

  /** Whether a fleet session is one this runner started for a workflow step. */
  owns(sessionId) {
    return this.launched.has(sessionId);
  }

  start({ key, name, agent, cwd, prompt, permission = "ask", resume = null, handoff = null, step = null, by = "workflow" }, hooks) {
    // `by` tells the fleet this is automation, so it refuses any agent
    // that may run only when the person drives it.
    const snap = this.fleet.launch({ agent, cwd, name, prompt, id: key, permission, resume, handoff, step, verify: false, by });
    this.launched.add(snap.id);
    const s = this.fleet.get(snap.id);
    let lastActivity = s.lastActivityAt;
    let sessionId = null;
    let blocked = false;
    let stopping = false;
    let nudge = null; // the prompt to send once the interrupted turn ends

    s.on("change", () => {
      if (stopping) return;
      if (s.lastActivityAt !== lastActivity) {
        lastActivity = s.lastActivityAt;
        hooks.event();
      }
      if (s.sessionId && s.sessionId !== sessionId) {
        sessionId = s.sessionId;
        hooks.session(sessionId);
      }
      if (!blocked && s.status === "blocked") {
        blocked = true;
        hooks.blocked(true, { title: s.pendingPermission?.toolCall?.title ?? null });
      } else if (blocked && s.status !== "blocked") {
        blocked = false;
        hooks.blocked(false, null);
      }
      if (s.status === "error" || s.status === "exited") {
        stopping = true;
        hooks.exit(s.error ?? "the agent exited");
      }
    });
    s.on("event", (event) => {
      if (stopping || event.type !== "turn") return;
      // The person stopped the turn to send a message (Stop and send): the
      // step goes on with their message, and that turn's end is reported.
      if (event.steered) return;
      if (nudge !== null) {
        const text = nudge;
        nudge = null;
        try {
          s.prompt(text);
        } catch (err) {
          hooks.turn({ stopReason: "error", reply: null, error: `the nudge could not be sent: ${err.message}` });
        }
        return;
      }
      // `limit`: the agent reported a usage limit in this turn ({ window, resetsAt, source }).
      hooks.turn({ stopReason: event.stopReason, reply: s.snapshot().lastReply, error: s.error, limit: event.limit ?? null, throttled: event.throttled === true });
    });

    return {
      key: snap.id,
      nudge: (text) => {
        if (stopping) return;
        if (s.interrupt()) nudge = text;
        else if (s.status === "idle" || s.status === "done") s.prompt(text);
      },
      stop: () => {
        if (stopping) return;
        stopping = true;
        this.fleet.close(snap.id);
      },
    };
  }
}

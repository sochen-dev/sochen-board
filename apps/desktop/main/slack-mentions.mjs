/**
 * @Sochen in Slack: what the board does with an `app_mention` that came in
 * over the Socket Mode listener (slack-socket.mjs).
 *
 * Nothing runs on its own. A mention is one of two things, by whether the
 * thread it is in is bound to a task on this board (the S1 record, see
 * slack-threads.mjs):
 *
 *   no task   an offer in Needs you, "Start a task from Slack?", with the
 *             same preview as an attached thread (authors and kinds, ticks,
 *             a note on channels shared with another organisation). Only
 *             the owner's click starts the task, held to asking for Claude
 *             Code, read-only for any other agent (startRules);
 *   a task    a message in the task's inbox that waits for the owner's
 *             Deliver, always (inbox.mjs receiveSlack). Who wrote it comes
 *             from the event's own user and team ids through authorKind;
 *             anyone who is not a member is shown and never delivered.
 *
 * Offers live in memory: when the board is closed nothing runs, and events
 * from that time are not replayed.
 *
 * The owner may link their own Slack user id, with a one-time code the bot
 * sends by direct message and the owner types here. The id is used only to
 * write "waiting on <@id>" in a status message (slack-status.mjs).
 */
import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { linkCodeText } from "@sochen/integrations";

const OFFER_MAX = 20;
const OFFER_MS = 6 * 3_600_000;
const SEEN_MAX = 300;
const RATE_MAX = 20; // mentions taken a minute; the rest are dropped, so a flood never fills Needs you
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_MS = 10 * 60_000;
const CODE_TRIES = 5;
const USER_ID = /^[UW][A-Z0-9]{2,20}$/;
const CLAUDE = "claude";

/**
 * The permission a start from Slack may have. Claude Code can be switched to
 * asking for the turn that carries the thread, so it starts asking (or
 * read-only); no other agent can be held, so for them the start is
 * read-only or it does not happen. Returns the permission to use.
 */
export function startRules(agent, permission) {
  const asked = permission || null;
  if (agent === CLAUDE) {
    if (asked && !["ask", "read-only"].includes(asked)) throw new Error("a task started from Slack asks before it edits (or is read-only)");
    return asked ?? "ask";
  }
  if (asked && asked !== "read-only") throw new Error("only Claude Code can be held to asking for a turn, so a task from Slack for any other agent is read-only");
  return "read-only";
}

/** The permissions a start from Slack offers for an agent, given the ids it supports, the safest default first; none means it cannot be started from Slack. */
export function startPermissions(agent, supported = []) {
  const wanted = agent === CLAUDE ? ["ask", "read-only"] : ["read-only"];
  return wanted.filter((id) => supported.includes(id));
}

/**
 * @param {object} o
 * @param {ReturnType<import("./slack-threads.mjs").createSlackThreads>} o.threads
 * @param {() => object} o.api  integrations.slackThreads(): reads, author, direct (throws when Slack is not connected)
 * @param {() => import("./inbox.mjs").Inbox | null} o.inbox
 * @param {() => string[]} o.liveIds  ids of this board's live tasks
 * @param {{ get(): object, set(patch: object): Promise<unknown> }} o.settings
 * @param {(offer: object) => void} [o.notify]  a new offer: told to the person without any of its words
 */
export function createSlackMentions({ threads, api, inbox, liveIds, settings, notify = () => {}, now = Date.now, log = () => {}, code = () => Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("") }) {
  const offers = new Map(); // id → { id, at, mention, author, read }
  const seen = new Set(); // events already taken (Slack may send one twice)
  const taken = []; // when each recent mention was taken, for the rate cap
  let pending = null; // the link code in flight: { user, code, at, tries }
  let lastCodeAt = 0;

  const fresh = () => {
    for (const [id, o] of offers) if (now() - o.at > OFFER_MS) offers.delete(id);
    while (offers.size > OFFER_MAX) offers.delete(offers.keys().next().value);
  };
  const remember = (key) => {
    seen.add(key);
    if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value);
  };
  const linkOf = () => settings.get().slackMentions?.link ?? null;

  return {
    /** An app_mention, as mentionIn read it. Never throws for a mention it will not act on. */
    async onMention(m) {
      const key = m.eventId ?? `${m.channel}/${m.ts}`;
      if (seen.has(key) || seen.has(`${m.channel}/${m.ts}`)) return null;
      remember(key);
      remember(`${m.channel}/${m.ts}`);
      while (taken.length && now() - taken[0] > 60_000) taken.shift();
      if (taken.length >= RATE_MAX) return log("slack mention: dropped, too many in a minute");
      taken.push(now());
      const slack = api();
      // The event's own ids say who wrote: authorKind over users.info and the user's team. The words are never read for it.
      const author = await slack.author({ user: m.user, userTeam: m.userTeam, botId: m.botId });
      if (!m.teamId || m.teamId !== author.teamId) return log("slack mention: for another workspace than the connected one; ignored");
      const root = m.threadTs ?? m.ts;
      const bound = threads.taskFor(m.channel, root, liveIds());
      if (bound) {
        const record = threads.recordFor(bound);
        const box = inbox();
        if (!box) return null;
        return box.receiveSlack({
          taskId: bound,
          from: { name: author.name, kind: author.kind, user: m.user, team: m.userTeam ?? (author.kind === "member" ? author.teamId : null) },
          text: m.text,
          channel: m.channel,
          channelName: record.channelName ?? null,
          ts: m.ts,
          threadTs: root,
          permalink: record.permalink ?? null,
          shared: record.shared ?? null,
        });
      }
      // No task here: an offer, from a read of the thread. Nothing starts.
      const read = await slack.readById({ channel: m.channel, threadTs: root, teamId: m.teamId });
      fresh();
      const offer = { id: randomBytes(8).toString("hex"), at: now(), mention: { ts: m.ts, user: m.user }, author, read };
      offers.set(offer.id, offer);
      notify(offer);
      return offer;
    },

    /** A message the board holds was edited in Slack: it still says what it said when it came in. */
    onEdit({ channel, ts }) {
      const box = inbox();
      if (!box) return;
      for (const m of box.all()) if (m.slack && m.slack.channel === channel && m.slack.ts === ts && ["held", "refused"].includes(m.state)) box.markEdited(m.id);
    },

    /** Look at one held Slack message as Slack has it now; the text kept is not changed, only "edited since" is shown. */
    async check(messageId) {
      const box = inbox();
      const m = box?.get(messageId);
      if (!m?.slack || m.state !== "held") return { edited: false };
      const current = await api().messageNow({ channel: m.slack.channel, ts: m.slack.ts });
      if (current && current.text.replace(/\r\n?/g, "\n").trim() !== m.text) box.markEdited(m.id);
      return { edited: box.edited.has(m.id) };
    },

    // ── Offers ────────────────────────────────────────────────────────

    /** Needs-you items for the offers waiting on the owner. */
    needs() {
      fresh();
      return [...offers.values()].map((o) => {
        const r = o.read;
        const chips = [{ text: r.channel.name ? `#${r.channel.name}` : "a channel", tone: "plain" }, { text: `${r.messages.length} message${r.messages.length === 1 ? "" : "s"}`, tone: "plain" }];
        if (r.channel.shared === true) chips.push({ text: "shared with another organisation", tone: "needs" });
        if (r.channel.shared === null) chips.push({ text: "sharing not checked", tone: "plain" });
        if (o.author.kind !== "member") chips.push({ text: `mentioned by ${o.author.kind === "bot" ? "a bot or app" : `a ${o.author.kind} author`}`, tone: "needs" });
        return {
          key: `slack:${o.id}`,
          source: "slack",
          id: o.id,
          kind: "slack-start",
          tier: 0,
          since: new Date(o.at).toISOString(),
          project: null,
          name: `Slack${r.channel.name ? ` · #${r.channel.name}` : ""}`,
          title: "Start a task from Slack?",
          meta: `${o.author.name} mentioned the app · a Slack thread`,
          state: "start?",
          agentLabel: "Slack",
          chips,
          detail: null,
          note: "Nothing runs until you click Start. The thread you tick goes to your agent's vendor, fenced as other people's words.",
          reply: false,
          failing: [],
          queue: [],
          windowOnly: true,
          actions: [{ id: "slackStart", label: "Start…", primary: true }, { id: "slackDismiss", label: "Dismiss" }],
        };
      });
    },

    /** One offer for the start form: the thread as the preview shows it. */
    offer(id) {
      const o = offers.get(String(id));
      if (!o) throw new Error("that Slack mention is gone: mentions are not kept when the board closes");
      return { id: o.id, author: { name: o.author.name, kind: o.author.kind }, mentionTs: o.mention.ts, thread: threads.describe(o.read) };
    },

    dismiss(id) {
      offers.delete(String(id));
    },

    /** The owner's yes, with their ticks: the attach id the start carries, as for a pasted link. The offer stays until the task has started. */
    claim(id, ticked) {
      const o = offers.get(String(id));
      if (!o) throw new Error("that Slack mention is gone: mentions are not kept when the board closes");
      return threads.confirm(threads.adopt(o.read), ticked);
    },

    // ── The owner's own Slack user id ────────────────────────────────

    link() {
      const l = linkOf();
      return { userId: l?.userId ?? null, pending: Boolean(pending && now() - pending.at < CODE_MS) };
    },

    /** Send a one-time code by direct message to the id the owner names. The code is typed back into this board. */
    async beginLink(userId) {
      const user = String(userId ?? "").trim();
      if (!USER_ID.test(user)) throw new Error("that is not a Slack user id; it looks like U0123ABCD (Slack: your profile, ⋮, Copy member ID)");
      if (now() - lastCodeAt < 30_000) throw new Error("wait half a minute before asking for another code");
      lastCodeAt = now();
      const c = code();
      await api().direct({ user, text: linkCodeText(c) });
      pending = { user, code: c, at: now(), tries: 0 };
      return { sent: true };
    },

    async confirmLink(typed) {
      if (!pending || now() - pending.at > CODE_MS) throw new Error("ask for a code first; a code works for 10 minutes");
      pending.tries += 1;
      if (pending.tries > CODE_TRIES) {
        pending = null;
        throw new Error("too many wrong tries: ask for a new code");
      }
      const a = Buffer.from(String(typed ?? "").trim().toUpperCase());
      const b = Buffer.from(pending.code);
      if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error("that is not the code");
      const { teamId } = await api().identity();
      const link = { userId: pending.user, teamId, at: new Date(now()).toISOString() };
      pending = null;
      await settings.set({ slackMentions: { ...(settings.get().slackMentions ?? {}), link } });
      return { userId: link.userId };
    },

    async clearLink() {
      pending = null;
      await settings.set({ slackMentions: { ...(settings.get().slackMentions ?? {}), link: null } });
    },
  };
}

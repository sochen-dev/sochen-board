/**
 * Slack: posts to one channel, through an incoming webhook or a bot token,
 * and, with a bot token, work for a factory from a channel's messages.
 *
 *   Webhook: POST the JSON { text } to the webhook's own address
 *   (https://hooks.slack.com/services/...). The address is the secret.
 *   Success is a plain "ok"; errors are 4xx with a short code.
 *   https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks
 *
 *   Bot token: POST https://slack.com/api/chat.postMessage with
 *   `Authorization: Bearer xoxb-…` and { channel, text, metadata }, and
 *   `thread_ts` for a reply in a thread; scope chat:write. Errors come back
 *   as { ok: false, error }.
 *   https://docs.slack.dev/reference/methods/chat.postMessage
 *   Who: POST https://slack.com/api/auth.test; the granted scopes come back
 *   in the X-OAuth-Scopes header.
 *   https://docs.slack.dev/reference/methods/auth.test
 *   Finding an earlier post after a crash: conversations.history with
 *   include_all_metadata (needs channels:history or groups:history), or,
 *   for a reply in a thread, conversations.replies.
 *   https://docs.slack.dev/reference/methods/conversations.history
 *   https://docs.slack.dev/reference/methods/conversations.replies
 *
 *   Work for a factory (bot token only): conversations.history with
 *   `oldest`, newest first, paged by `response_metadata.next_cursor`; one
 *   message by its ts with latest = oldest = ts and inclusive. A channel
 *   named rather than given by id is found with conversations.list
 *   (channels:read, and groups:read for a private one). A message's link
 *   is chat.getPermalink. These reads go as GET, the arguments in the query.
 *   https://docs.slack.dev/reference/methods/conversations.list
 *   https://docs.slack.dev/reference/methods/chat.getPermalink
 *
 *   A thread the person attaches (bot token, xoxb- only): auth.test for the
 *   connected workspace (its team id and address, read once), then
 *   conversations.replies (paged by next_cursor), conversations.info for the
 *   channel's name and whether it is shared (channels:read, groups:read),
 *   users.info for each author (users:read) and chat.getPermalink. The link
 *   the person pasted is parsed, never fetched. Files are listed by name;
 *   nothing is downloaded.
 *   https://docs.slack.dev/reference/methods/conversations.info
 *   https://docs.slack.dev/reference/methods/users.info
 *
 *   Mentions (Socket Mode): apps.connections.open with the app-level token
 *   (xapp-, scope connections:write) returns a wss:// address on slack.com;
 *   the board connects, acknowledges each envelope and takes app_mention
 *   events (app_mentions:read). A mention's thread is read by its ids (the
 *   same reads as a pasted link), the one status message is chat.update, and
 *   the link code goes by conversations.open and chat.postMessage (im:write).
 *   https://docs.slack.dev/apis/events-api/using-socket-mode
 *   https://docs.slack.dev/reference/methods/apps.connections.open
 *   https://docs.slack.dev/reference/methods/chat.update
 *   https://docs.slack.dev/reference/methods/conversations.open
 *
 *   Rate limits: about one message a second per channel; a 429 carries
 *   Retry-After, webhooks included (http.mjs waits it out). conversations.
 *   history is Tier 3 for an app made for its own workspace, but one call a
 *   minute for an unlisted app installed from elsewhere since 29 May 2025,
 *   which is why a factory reads a channel at most once a minute.
 *   https://docs.slack.dev/apis/web-api/rate-limits
 *   https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps
 */
import { IntegrationError } from "../http.mjs";
import { tagOf } from "../message.mjs";
import { socketUrl } from "../slack-socket.mjs";
import { HISTORY_SCOPE, THREAD_SCOPES, authorKind, clipThread, parseThreadLink, tickedByDefault } from "../slack-thread.mjs";

const API = "https://slack.com/api";
const EVENT_TYPE = "sochen_board_post";
/** Messages a factory reads per page, and pages per read: after a long time off, the newest 1,000. */
const PAGE = 200;
const PAGES = 5;

const CHANNEL_ID = /^[CGD][A-Z0-9]{6,}$/;
const firstLine = (text) => String(text ?? "").split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";

/** The later of two Slack timestamps ("1700000000.000100"), compared exactly, as text. */
export function laterTs(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  const [ai, af = ""] = String(a).split(".");
  const [bi, bf = ""] = String(b).split(".");
  if (Number(ai) !== Number(bi)) return Number(ai) > Number(bi) ? a : b;
  return af.padEnd(6, "0") >= bf.padEnd(6, "0") ? a : b;
}

/** A message's text without the mentions it starts with: "<@U0B0T> sochen: fix it" → "sochen: fix it". */
const unmentioned = (text) => String(text ?? "").replace(/^(\s*<@[A-Z0-9]+(\|[^>]*)?>[\s,:]*)+/, "").trim();

/**
 * A message is work when it starts with the keyword (any case), after any
 * mentions, and comes from someone on the list. Joins, bot posts and
 * other subtypes never count: only a plain message a person posted.
 * Returns the work's text without the keyword, or null.
 */
export function workIn(message, { keyword, from }) {
  if (!message || message.type !== "message" || message.subtype || message.bot_id) return null;
  if (!message.user || !from.includes(message.user)) return null;
  const text = unmentioned(message.text);
  const key = String(keyword ?? "").trim().toLowerCase();
  if (!key || !text.toLowerCase().startsWith(key)) return null;
  return text.slice(key.length).trim() || null;
}

/** An item's ref: the channel's id and the message's ts. */
export const messageRef = (channel, ts) => `${channel}/${ts}`;

export function parseRef(ref) {
  const m = /^([A-Z0-9]+)\/(\d+\.\d+)$/.exec(String(ref ?? ""));
  if (!m) throw new IntegrationError(`slack: "${ref}" is not a message reference (channel/ts)`, { service: "slack" });
  return { channel: m[1], ts: m[2] };
}

/** The webhook address, checked to be one: https://hooks.slack.com/services/… */
export function webhookUrl(value, { base = null } = {}) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    throw new IntegrationError("slack: paste the whole webhook address, starting https://hooks.slack.com/services/", { service: "slack" });
  }
  const host = base ? new URL(base).host : "hooks.slack.com";
  if (url.host !== host || !url.pathname.startsWith("/services/")) {
    throw new IntegrationError("slack: a webhook address starts https://hooks.slack.com/services/", { service: "slack" });
  }
  return url.toString();
}

export const slack = {
  id: "slack",
  label: "Slack",
  docs: "https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks",
  secret: {
    label: "Webhook address or bot token",
    hint: "An incoming webhook for one channel, or a bot token (xoxb-…) with chat:write; add channels:history to let a retry check it did not post already, and for a factory to take work from a channel (groups:history for a private one). To attach a pasted thread to a task and post its result back: channels:history, groups:history, users:read and chat:write, and channels:read and groups:read to show the channel's name and whether another organisation shares it. To be @mentioned in a thread (Socket Mode, with a separate app-level token, xapp-): app_mentions:read, and im:write for the link code. Only a bot token is used for threads, never a user token (xoxp-).",
  },
  fields: [
    { key: "mode", label: "Post with", options: [["webhook", "An incoming webhook"], ["bot", "A bot token"]] },
    { key: "channel", label: "Channel id (bot token only)", placeholder: "C0123456789" },
  ],
  hosts: (config = {}) => [config.mode === "bot" ? "slack.com" : "hooks.slack.com"],
  sends: (config = {}) => [
    `Posts to ${config.mode === "bot" ? `channel ${config.channel || "(not set)"} through slack.com` : "the webhook's channel through hooks.slack.com"}: a line when a task needs you or a workflow run finishes, only if you turn that on, with only the fields you tick.`,
    ...(config.mode === "bot"
      ? ["A factory with a Slack intake reads that channel's new messages, takes only those from the people its file names, and, with chat:write, replies in the message's thread when the work starts and when it ends."]
      : []),
    ...(config.mode === "bot"
      ? [
          "A Slack thread link you paste into a task: only when you click Attach, it reads that thread and its authors' names and shows them to you; only the messages you tick go to the agent, and so to its vendor.",
          "When a task with an attached thread ends, one fixed line (passed, failed or stopped, the test counts, a push or pull request link) can be posted to that thread, on your click or if you tick it for the task. Never the agent's own words unless you preview and send them.",
        ]
      : []),
    ...(config.mode === "bot"
      ? [
          "Slack mentions, only if you add an app-level token and turn them on: the board keeps one socket open to Slack (wss://….slack.com), and an @mention of the app in a thread shows in Needs you. Nothing starts or reaches an agent without your click. With a thread's status message on, one message there is edited with fixed fields only (state, step and test counts, a pull request link). A link code goes by direct message to the Slack user id you name.",
        ]
      : []),
    "Never your code, prompts or agent replies unless you tick them.",
    `Your ${config.mode === "bot" ? "token" : "webhook address"} goes only to ${config.mode === "bot" ? "slack.com" : "hooks.slack.com"}.`,
  ],

  create({ config = {}, token, http, base = null }) {
    const bot = config.mode === "bot";
    const api = base ?? API;
    const headers = { authorization: `Bearer ${token}` };

    /** A Web API call; Slack answers { ok: false, error } for its errors. */
    async function call(method, json) {
      const res = await http.post(`${api}/${method}`, { headers: { ...headers, "content-type": "application/json; charset=utf-8" }, json });
      if (res.data?.ok !== true) {
        const code = res.data?.error ?? "unknown_error";
        throw new IntegrationError(`slack: ${code}`, { service: "slack", status: res.status, code, retryable: code === "ratelimited", notSent: true, permanent: code !== "ratelimited" });
      }
      return res;
    }

    /** A read method, as GET with its arguments in the query. */
    async function read(method, query) {
      const res = await http.get(`${api}/${method}`, { headers, query });
      if (res.data?.ok !== true) {
        const code = res.data?.error ?? "unknown_error";
        const hint = code === "missing_scope" ? ` (the token needs ${res.data?.needed ?? "another scope"})` : code === "not_in_channel" ? " (invite the app to the channel)" : "";
        const err = new IntegrationError(`slack: ${code}${hint}`, { service: "slack", status: res.status, code, retryable: code === "ratelimited", permanent: code !== "ratelimited" });
        err.needed = res.data?.needed ?? null; // the scope Slack says is missing, for a thread's clearer message
        throw err;
      }
      return res.data;
    }

    /** A channel's id: given as one, or found by its name among the channels the app can see. */
    async function channelId(value) {
      const named = String(value ?? "").trim().replace(/^#/, "");
      if (CHANNEL_ID.test(named)) return named;
      let cursor = null;
      for (let page = 0; page < 20; page++) {
        const data = await read("conversations.list", { types: "public_channel,private_channel", exclude_archived: true, limit: 200, ...(cursor ? { cursor } : {}) });
        const hit = (data.channels ?? []).find((c) => c?.name === named.toLowerCase());
        if (hit) return hit.id;
        cursor = data.response_metadata?.next_cursor || null;
        if (!cursor) break;
      }
      throw new IntegrationError(`slack: no channel called #${named} that the app can see; invite it, or give the channel's id`, { service: "slack", code: "channel_not_found" });
    }

    /** Work posted in a channel: what a factory's Slack intake reads. */
    function messagesSource() {
      return {
        label: "Messages that ask for work",
        params: ["channel", "keyword", "from"],
        /**
         * New messages since `since` (a Slack ts) that are work: from
         * someone on `from`, starting with `keyword`, the oldest `limit`
         * of them. The array's `readTo` is how far to read on from: the
         * newest message read, work or not; or, when more than `limit`
         * were work, the last one returned, so the next read starts after
         * it and nothing past the first `limit` is skipped.
         */
        async list({ channel: name, keyword = "sochen:", from = [], since = null, limit = 50 } = {}) {
          const allowed = (Array.isArray(from) ? from : [from]).map((u) => String(u).trim()).filter(Boolean);
          // Nothing from anyone unless someone is named.
          if (!allowed.length) throw new IntegrationError("slack: name the people who may file work (from)", { service: "slack" });
          const id = await channelId(name);
          const out = [];
          let readTo = null;
          let cursor = null;
          for (let page = 0; page < PAGES; page++) {
            const data = await read("conversations.history", { channel: id, limit: PAGE, ...(since ? { oldest: since } : {}), ...(cursor ? { cursor } : {}) });
            for (const m of data.messages ?? []) {
              if (!m?.ts) continue;
              readTo = laterTs(readTo, m.ts);
              const work = workIn(m, { keyword, from: allowed });
              if (!work) continue;
              out.push({ ref: messageRef(id, m.ts), ts: m.ts, title: firstLine(work).slice(0, 120), url: null, author: m.user, labels: ["slack"], meta: [`from ${m.user}`] });
            }
            cursor = data.has_more ? data.response_metadata?.next_cursor || null : null;
            if (!cursor) break;
          }
          // Oldest first, the order they were posted in.
          out.reverse();
          const taken = out.slice(0, Math.max(1, limit));
          if (out.length > taken.length) readTo = taken.at(-1).ts;
          return Object.assign(taken, { readTo });
        },
        /**
         * One message in full, with its author and link, for the agent's
         * prompt. With `from` (the factory's list as it is now), its author
         * is checked again before the work starts: someone taken off the
         * list after the message was claimed no longer gets it run.
         */
        async get(ref, { from = null } = {}) {
          const { channel: id, ts } = parseRef(ref);
          const data = await read("conversations.history", { channel: id, latest: ts, oldest: ts, inclusive: true, limit: 1 });
          const m = (data.messages ?? []).find((x) => x?.ts === ts);
          if (!m) throw new IntegrationError(`slack: message ${ts} is no longer in the channel`, { service: "slack", code: "message_not_found" });
          if (Array.isArray(from)) {
            const allowed = from.map((u) => String(u).trim()).filter(Boolean);
            if (!m.user || !allowed.includes(m.user) || m.subtype || m.bot_id) {
              throw new IntegrationError(`slack: ${m.user ?? "its author"} is not among the people this factory takes work from now`, { service: "slack", code: "not_allowed", permanent: true });
            }
          }
          let url = null;
          try {
            url = (await read("chat.getPermalink", { channel: id, message_ts: ts })).permalink ?? null;
          } catch {
            // The link is a nicety; the work is in the text.
          }
          const text = unmentioned(m.text);
          return {
            service: "Slack",
            ref,
            title: firstLine(text).slice(0, 120),
            url,
            meta: [`Posted by Slack user ${m.user ?? "unknown"}`, `Channel ${id}`],
            body: text,
            author: m.user ?? null,
          };
        },
      };
    }

    const channel = () => {
      const id = String(config.channel ?? "").trim();
      if (!id) throw new IntegrationError("slack: give the channel id the bot posts to", { service: "slack" });
      return id;
    };

    /**
     * A thread the person pasted a link to: read for the preview, and
     * answered in. Bot tokens only: a user token reads everything the
     * person can see, which this feature never asks for.
     */
    function threadsSource() {
      let who = null; // the connected workspace, read once: { teamId, team, host, scopes, userId }
      const needBot = () => {
        if (!/^xoxb-/.test(String(token ?? ""))) {
          throw new IntegrationError("slack: threads need a bot token (xoxb-…); a user token is not used for them", { service: "slack", code: "bot_token_only", permanent: true });
        }
      };
      const missing = (scope) =>
        new IntegrationError(`slack: the token needs the ${scope} scope. In your Slack app, open OAuth & Permissions, add ${scope} under Bot Token Scopes, reinstall the app to the workspace, then connect again.`, { service: "slack", code: "missing_scope", permanent: true });
      const needScope = (scope) => {
        if (who?.scopes && !who.scopes.includes(scope)) throw missing(scope);
      };
      /** A read, with a missing scope named in the same words whatever method found it out. */
      async function scoped(method, query) {
        try {
          return await read(method, query);
        } catch (err) {
          if (err.code === "missing_scope") throw missing(err.needed ?? "another scope");
          throw err;
        }
      }
      async function identity() {
        needBot();
        if (who) return who;
        const res = await call("auth.test", {});
        const scopes = res.headers.get("x-oauth-scopes");
        let host = null;
        try {
          host = new URL(res.data.url).hostname;
        } catch {
          // no address: the link cannot be matched, below
        }
        who = { teamId: res.data.team_id ?? null, team: res.data.team ?? null, host, userId: res.data.user_id ?? null, scopes: scopes ? scopes.split(",").map((s) => s.trim()).filter(Boolean) : null };
        return who;
      }
      /** The thread's preview from its ids: shared by a pasted link and a Socket Mode mention. */
      async function load(parsed, me) {
        needScope(HISTORY_SCOPE[parsed.channel[0]]);
        needScope("users:read");
        // The thread, oldest first, a page at a time; stops a little past the caps.
        const raw = [];
        let cursor = null;
        for (let page = 0; page < 5; page++) {
          const data = await scoped("conversations.replies", { channel: parsed.channel, ts: parsed.threadTs, limit: 100, ...(cursor ? { cursor } : {}) });
          raw.push(...(data.messages ?? []));
          cursor = data.has_more ? data.response_metadata?.next_cursor || null : null;
          if (!cursor || raw.length > 120) break;
        }
        // Joins, leaves and other events are not words anyone wrote.
        const said = raw.filter((m) => m?.ts && (!m.subtype || ["bot_message", "thread_broadcast", "file_share"].includes(m.subtype)));
        if (!said.length) throw new IntegrationError("slack: that thread has no messages the app can read", { service: "slack", code: "empty_thread", permanent: true });
        const users = new Map(); // per read, so a long thread asks about each author once
        const userOf = async (id) => {
          if (!users.has(id)) {
            try {
              users.set(id, (await scoped("users.info", { user: id })).user ?? null);
            } catch (err) {
              if (err.code === "missing_scope") throw err;
              users.set(id, null);
            }
          }
          return users.get(id);
        };
        const { messages, truncated } = clipThread(said);
        const out = [];
        for (const m of messages) {
          const user = m.user && !m.bot_id ? await userOf(m.user) : null;
          const kind = authorKind(m, user, me.teamId);
          const name = user?.profile?.display_name || user?.real_name || user?.name || m.bot_profile?.name || m.username || m.user || "unknown";
          out.push({ ts: m.ts, author: m.user ?? m.bot_id ?? null, name: String(name), kind, text: String(m.text ?? ""), files: (m.files ?? []).map((f) => String(f?.name ?? f?.title ?? "file")).slice(0, 10), tick: tickedByDefault(kind) });
        }
        // The channel's name and whether it is shared: not worth failing the preview for.
        let channel = { id: parsed.channel, name: null, shared: null };
        try {
          const c = (await scoped("conversations.info", { channel: parsed.channel })).channel ?? {};
          channel = { id: parsed.channel, name: c.name ?? null, shared: Boolean(c.is_ext_shared || c.is_pending_ext_shared) };
        } catch {
          // the preview says the sharing could not be checked
        }
        let permalink = null;
        try {
          permalink = (await read("chat.getPermalink", { channel: parsed.channel, message_ts: parsed.threadTs })).permalink ?? null;
        } catch {
          // a link is a nicety
        }
        return { workspace: me.team, teamId: me.teamId, channel, threadTs: parsed.threadTs, linkedTs: parsed.ts, permalink, messages: out, truncated };
      }
      return {
        identity,
        /**
         * The thread a pasted link points to, for the person to look at:
         * its channel, whether another organisation shares it, and each
         * message with its author and kind, and whether it starts ticked.
         * Paged and capped (slack-thread.mjs); one users.info per author.
         */
        async read(link) {
          const parsed = parseThreadLink(link);
          if (!parsed) throw new IntegrationError("slack: that is not a Slack thread link (https://<workspace>.slack.com/archives/<channel>/p<digits>)", { service: "slack", code: "bad_link", permanent: true });
          const me = await identity();
          if (!me.host || `${parsed.workspace}.slack.com` !== me.host) {
            throw new IntegrationError(`slack: that link is for another workspace; this connection is ${me.host ?? "unknown"}`, { service: "slack", code: "other_workspace", permanent: true });
          }
          return load(parsed, me);
        },
        /**
         * The thread a Socket Mode mention came from, by its ids (no link to
         * parse): the same read and the same preview, for the connected
         * workspace's own events only.
         */
        async readById({ channel: id, threadTs, teamId }) {
          const me = await identity();
          if (!teamId || teamId !== me.teamId) throw new IntegrationError("slack: that event is for another workspace than the connected one", { service: "slack", code: "other_workspace", permanent: true });
          if (!CHANNEL_ID.test(String(id ?? "")) || !/^\d{10}\.\d{6}$/.test(String(threadTs ?? ""))) throw new IntegrationError("slack: not a thread", { service: "slack", code: "bad_link", permanent: true });
          return load({ channel: id, ts: threadTs, threadTs }, me);
        },
        /**
         * Who wrote, from the event's own user and team ids: users.info for
         * the flags (guest, bot), authorKind for the class. Anything that
         * cannot be read is "unknown", which is never delivered.
         */
        async author({ user, userTeam = null, botId = null }) {
          const me = await identity();
          let info = null;
          if (user && !botId) {
            try {
              info = (await scoped("users.info", { user })).user ?? null;
            } catch (err) {
              if (err.code === "missing_scope") throw err;
            }
          }
          const kind = authorKind({ bot_id: botId, user_team: userTeam }, info, me.teamId);
          const name = info?.profile?.display_name || info?.real_name || info?.name || user || "unknown";
          return { kind, name: String(name), teamId: me.teamId };
        },
        /** One message as Slack has it now, for "edited since": { text, edited }, or null when it cannot be read. */
        async messageNow({ channel: id, ts }) {
          // A reply's read also returns its thread's first message, so ask for two and pick the one by its ts.
          const data = await scoped("conversations.replies", { channel: id, ts, limit: 2, inclusive: true, oldest: ts, latest: ts });
          const m = (data.messages ?? []).find((x) => x?.ts === ts);
          return m ? { text: String(m.text ?? ""), edited: Boolean(m.edited) } : null;
        },
        /** Edit the one status message: chat.update, in the workspace the thread was read from. */
        async update({ channel: to, ts, teamId, text }) {
          const me = await identity();
          if (!teamId || teamId !== me.teamId) throw new IntegrationError("slack: this thread is in another workspace than the connected one", { service: "slack", code: "other_workspace", permanent: true });
          if (!CHANNEL_ID.test(String(to ?? "")) || !/^\d{10}\.\d{6}$/.test(String(ts ?? ""))) throw new IntegrationError("slack: an edit needs the message it came from", { service: "slack", permanent: true });
          needScope("chat:write");
          const res = await call("chat.update", { channel: to, ts, text: String(text ?? "") });
          return { id: res.data.ts ?? ts };
        },
        /** A direct message to one user id (the link code): conversations.open, then a post. Needs im:write. */
        async direct({ user, text }) {
          await identity();
          if (!/^[UW][A-Z0-9]{2,20}$/.test(String(user ?? ""))) throw new IntegrationError("slack: that is not a Slack user id (it looks like U0123ABCD)", { service: "slack", permanent: true });
          needScope("im:write");
          const opened = await call("conversations.open", { users: user }).catch((err) => {
            throw err.code === "missing_scope" ? missing("im:write") : err;
          });
          const dm = opened.data.channel?.id;
          if (!CHANNEL_ID.test(String(dm ?? ""))) throw new IntegrationError("slack: Slack did not open a direct message", { service: "slack", permanent: true });
          await call("chat.postMessage", { channel: dm, text: String(text ?? ""), unfurl_links: false, unfurl_media: false });
        },
        /**
         * A post in that same thread, in the connected workspace only
         * (`teamId` is the one the thread was read from).
         */
        async post({ channel: to, thread, teamId, text }, opts = {}) {
          const me = await identity();
          if (!teamId || teamId !== me.teamId) throw new IntegrationError("slack: this thread is in another workspace than the connected one", { service: "slack", code: "other_workspace", permanent: true });
          if (!CHANNEL_ID.test(String(to ?? "")) || !/^\d{10}\.\d{6}$/.test(String(thread ?? ""))) throw new IntegrationError("slack: a post needs the thread it came from", { service: "slack", permanent: true });
          needScope("chat:write");
          return actions.post.run({ text, channel: to, thread }, opts);
        },
        scopes: THREAD_SCOPES,
      };
    }

    const actions = {
      post: {
        label: "Post to the channel",
        // A webhook cannot be asked what it posted: a post that may have
        // gone out is never repeated (see deliveries.mjs).
        dedupe: bot ? "metadata" : "none",
        /** `thread` (a message's ts) replies in its thread; `channel` is another than the card's, a factory's own. */
        async run({ text, channel: to = null, thread = null }, { key, check = false, since = null } = {}) {
          const body = String(text ?? "").trim();
          if (!body) throw new IntegrationError("slack: nothing to post", { service: "slack" });
          if (!bot) {
            if (thread || to) throw new IntegrationError("slack: a webhook posts only to its own channel; replying in a thread needs a bot token", { service: "slack" });
            await http.post(webhookUrl(token, { base }), { json: { text: body, unfurl_links: false, unfurl_media: false } });
            return {};
          }
          const where = to ? String(to) : channel();
          const tag = tagOf(key);
          if (check) {
            let history;
            try {
              // A reply in a thread is not in the channel's history, only in the thread's.
              history = await call(thread ? "conversations.replies" : "conversations.history", {
                channel: where,
                ...(thread ? { ts: thread } : {}),
                include_all_metadata: true,
                limit: 200,
                ...(since ? { oldest: String(Math.floor(Date.parse(since) / 1000) - 120) } : {}),
              });
            } catch (err) {
              // Without history access there is no telling: say so, do not post twice.
              if (err.code === "missing_scope" || err.code === "not_in_channel") return { uncertain: true };
              throw err;
            }
            const found = (history.data.messages ?? []).find((m) => m.metadata?.event_type === EVENT_TYPE && m.metadata?.event_payload?.ref === tag);
            if (found) return { already: true, id: found.ts };
          }
          const res = await call("chat.postMessage", {
            channel: where,
            ...(thread ? { thread_ts: thread } : {}),
            text: body,
            unfurl_links: false,
            unfurl_media: false,
            metadata: { event_type: EVENT_TYPE, event_payload: { ref: tag } },
          });
          return { id: res.data.ts ?? null };
        },
      },
    };

    return {
      async test() {
        if (!bot) {
          webhookUrl(token, { base });
          return { account: "Incoming webhook", scopes: ["incoming-webhook"], detail: "The address looks right. Slack only shows a webhook's channel by posting; use Send a test post." };
        }
        const res = await call("auth.test", {});
        const scopes = res.headers.get("x-oauth-scopes");
        return {
          account: [res.data.team, res.data.user].filter(Boolean).join(" · ") || "unknown",
          scopes: scopes ? scopes.split(",").map((s) => s.trim()).filter(Boolean) : null,
          detail: res.data.bot_id ? "A bot token." : null,
        };
      },

      sources: bot ? { messages: messagesSource() } : {},
      signals: {},

      actions,
      // Attach a pasted thread and answer in it: bot tokens only.
      thread: bot ? threadsSource() : null,
      /** Socket Mode: made with the app-level token (xapp-) instead; opens one socket address. */
      socket: {
        async open() {
          if (!/^xapp-/.test(String(token ?? ""))) throw new IntegrationError("slack: Socket Mode needs the app-level token (xapp-…), not a bot or user token", { service: "slack", code: "app_token_only", permanent: true });
          const res = await call("apps.connections.open", {});
          const url = socketUrl(res.data.url);
          if (!url) throw new IntegrationError("slack: Slack gave a socket address that is not its own", { service: "slack", permanent: true });
          return url;
        },
      },
    };
  },
};

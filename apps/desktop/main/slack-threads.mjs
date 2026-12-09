/**
 * Slack threads in tasks: a thread the person pastes a link to is read for a
 * preview, and only the messages they tick go to the agent; when the task
 * ends, the board can post one fixed line back to that thread.
 *
 * Everything starts from the person's click, never from text on its own:
 *   preview  reads the thread (its author kinds, its channel) and keeps it
 *            here, in memory, under an id; nothing goes to the agent;
 *   confirm  builds the fenced text from the ticked messages and keeps it
 *            here under an attach id; the page never holds the text;
 *   claim    the task's start (or a reply to it) names that attach id, and
 *            the text is added to the prompt here, in the main process.
 * A link in a workflow's input, a factory's work or a reply typed in a
 * message never attaches anything: those paths never reach this module.
 *
 * What is kept about a task (an event in the store): the thread's channel
 * and ts, its workspace's team id, whether another organisation shares the
 * channel, and the permalink. Never the messages.
 *
 * The post back is built from fixed fields only (see resultPost in
 * @sochen/integrations): the status, the board's own test counts and a push
 * or pull request address the board made. The agent's own words go only
 * from a click on a preview of exactly that text.
 */
import { randomUUID } from "node:crypto";
import { PR_URL, escapeSlack, resultPost, summaryPost, threadPrompt } from "@sochen/integrations";

const KEEP_MS = 15 * 60_000; // a preview or a confirmed attach waits this long for the person
const KEEP_MAX = 8;
const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH = /^[A-Za-z0-9_./-]{1,200}$/;
/** A task has finished a turn (or its process) in one of these; "idle" is a task that has not begun. */
const OVER = new Set(["done", "exited", "error"]);

/**
 * The address of a task's work, from the events the board itself wrote: the
 * pull request it opened, or else the branch it pushed. Null when there is none.
 */
export function workUrl(events) {
  let pr = null;
  let push = null;
  for (const e of events ?? []) {
    if (e.kind === "pushed-pr" && PR_URL.test(String(e.payload?.pr?.url ?? ""))) pr = e.payload.pr.url;
    if (e.kind === "pushed") push = e.payload;
  }
  if (pr) return pr;
  if (push?.provider === "github" && SLUG.test(String(push.slug ?? "")) && BRANCH.test(String(push.branch ?? ""))) {
    return `https://github.com/${push.slug}/tree/${push.branch}`;
  }
  return null;
}

/** How a finished task reads in the post: one of four words, from the board's own verdict and the way the turn ended. */
export function statusOf(s) {
  if (s.stopReason === "cancelled" || s.status === "exited") return "stopped";
  if (s.status === "error" || s.stopReason === "error" || s.verified?.verdict === "red") return "failed";
  if (s.verified?.verdict === "green") return "passed";
  return "finished";
}

/** The board's own test counts for a task, or null when it read none. */
export function testsOf(s) {
  const c = s.verified?.counts;
  return c && Number.isFinite(c.passed) && Number.isFinite(c.failed) ? { passed: c.passed, failed: c.failed } : null;
}

/**
 * @param {object} o
 * @param {() => object} o.integrations  createIntegrations()'s `slackThreads()`: read, post
 * @param {{ add(event: object): unknown }} o.journal
 * @param {{ events(q: { taskId: string }): { kind: string, payload: any }[] }} o.store
 * @param {(line: string) => void} [o.log]
 * @param {() => number} [o.now]
 */
export function createSlackThreads({ integrations, journal, store, log = () => {}, now = Date.now }) {
  const previews = new Map(); // preview id → { at, read, link }
  const pending = new Map(); // attach id → { at, text, record }
  const tasks = new Map(); // task id → { record, auto }, read back from the store on first use
  const seenWorking = new Set(); // tasks seen at work in this run: only a turn that ended in front of us posts on its own
  const handled = new Set();

  const fresh = (map) => {
    for (const [id, v] of map) if (now() - v.at > KEEP_MS) map.delete(id);
    while (map.size > KEEP_MAX) map.delete(map.keys().next().value);
  };

  /** What the page may see of a read: the messages as text to look at, never anything to fetch. */
  const viewOf = (id, read) => ({
    id,
    workspace: read.workspace,
    channel: read.channel,
    permalink: read.permalink,
    truncated: read.truncated,
    messages: read.messages.map((m) => ({ ts: m.ts, name: m.name, kind: m.kind, text: m.text.slice(0, 1_200), files: m.files, tick: m.tick })),
  });

  function recordOf(id) {
    if (tasks.has(id)) return tasks.get(id);
    let entry = null;
    try {
      for (const e of store.events({ taskId: id })) {
        if (e.kind === "slack-attached") entry = { record: e.payload, auto: false };
        else if (e.kind === "slack-auto" && entry) entry.auto = Boolean(e.payload?.on);
      }
    } catch (err) {
      log(`slack threads: ${err.message}`);
    }
    // A task with no thread is remembered too (bind() replaces it): the status watch asks about every task on every change.
    tasks.set(id, entry);
    return entry;
  }

  /** The thread's link as a post needs it: channel, ts and the workspace it was read from. */
  const target = (record) => ({ channel: record.channel, thread: record.threadTs, teamId: record.teamId });

  async function send(id, text, key) {
    const entry = recordOf(id);
    if (!entry) throw new Error("no Slack thread is attached to this task");
    const out = await integrations().post({ ...target(entry.record), text, key });
    journal.add({ type: "slack-posted", id, key });
    return out;
  }

  /** What the page shows for a task: whether a thread is attached, the post it would make, and why it cannot. */
  function taskView(id, s) {
    const entry = recordOf(id);
    if (!entry) return { attached: false };
    const { record } = entry;
    const over = Boolean(s && OVER.has(s.status));
    const view = {
      attached: true,
      channel: record.channelName ?? null,
      shared: record.shared,
      permalink: record.permalink,
      count: record.count,
      auto: entry.auto,
      // Posting on its own only where the channel was checked and is not shared with another organisation.
      autoAllowed: record.shared === false,
      over,
      result: null,
      summary: null,
    };
    if (over) {
      const fields = { status: statusOf(s), tests: testsOf(s), url: workUrl(safeEvents(id)) };
      view.result = { ...fields, text: resultPost(fields) };
      // The agent's last reply, to look at and edit before it is sent: never posted without that click.
      view.summary = String(s.lastReply ?? "").slice(0, 3_000);
    }
    return view;
  }

  const safeEvents = (id) => {
    try {
      return store.events({ taskId: id });
    } catch {
      return [];
    }
  };

  return {
    /** What the page may see of a read, with no id yet: for an offer from a Slack mention. */
    describe: (read) => viewOf(null, read),

    /** The record of the thread a task is bound to (channel, ts, team, shared), or null. */
    recordFor: (id) => recordOf(String(id))?.record ?? null,

    /** The live task bound to this Slack thread, if any: the board never guesses from names or text. */
    taskFor(channel, threadTs, ids = []) {
      return ids.find((id) => {
        const r = recordOf(String(id))?.record;
        return r && r.channel === channel && r.threadTs === threadTs;
      }) ?? null;
    },

    /** A read made from a mention is held like a preview, so the owner's ticks confirm it the same way. */
    adopt(read) {
      fresh(previews);
      const id = randomUUID();
      previews.set(id, { at: now(), read });
      return id;
    },

    /** Read a pasted link for the preview. Sends nothing to any agent. */
    async preview(link) {
      fresh(previews);
      const read = await integrations().read(String(link ?? ""));
      const id = randomUUID();
      previews.set(id, { at: now(), read });
      return viewOf(id, read);
    },

    /** The person's yes: the ticked messages, as the text a prompt will carry. Nothing is sent yet. */
    confirm(previewId, ticked) {
      const p = previews.get(String(previewId));
      if (!p) throw new Error("that preview has expired; attach the thread again");
      const want = new Set((Array.isArray(ticked) ? ticked : []).map(String));
      const messages = p.read.messages.filter((m) => want.has(m.ts));
      if (!messages.length) throw new Error("tick at least one message to attach");
      const { read } = p;
      const text = threadPrompt({ permalink: read.permalink ?? "(no link)", channelName: read.channel.name, shared: read.channel.shared, messages });
      previews.delete(String(previewId));
      fresh(pending);
      const id = randomUUID();
      const record = { channel: read.channel.id, channelName: read.channel.name, shared: read.channel.shared, threadTs: read.threadTs, teamId: read.teamId, permalink: read.permalink, count: messages.length };
      pending.set(id, { at: now(), text, record });
      return { attachId: id, count: messages.length, shared: read.channel.shared };
    },

    /** The text to add to a prompt for an attach id, or null when there is none (never throws for an unknown id). */
    textFor(attachId) {
      const p = pending.get(String(attachId));
      return p && now() - p.at <= KEEP_MS ? p.text : null;
    },

    /** The attach is used: it belongs to that task, and the text is not kept. */
    bind(taskId, attachId) {
      const p = pending.get(String(attachId));
      if (!p) return;
      pending.delete(String(attachId));
      tasks.set(taskId, { record: p.record, auto: false });
      journal.add({ type: "slack-attached", id: taskId, ...p.record });
    },

    taskView,

    /** On the person's click: the fixed-field result, to the thread the task was attached to. */
    async postResult(id, s) {
      const view = taskView(id, s);
      if (!view.attached) throw new Error("no Slack thread is attached to this task");
      if (!view.over) throw new Error("wait for the task to finish first");
      const key = `slack:thread-result:${id}:${s.doneAt ?? s.status}`;
      await send(id, view.result.text, key);
      return { text: view.result.text };
    },

    /** On the person's click, after looking at it: the agent's own words (escaped), to the same thread. */
    async postSummary(id, text) {
      const body = summaryPost(String(text ?? ""));
      if (!String(text ?? "").trim()) throw new Error("there is nothing to post");
      await send(id, body, `slack:thread-summary:${id}:${now()}`);
      return { text: body };
    },

    /** The per-task tick: post the fixed-field result on its own when a turn ends. Only where the channel is not shared. */
    setAuto(id, on) {
      const entry = recordOf(id);
      if (!entry) throw new Error("no Slack thread is attached to this task");
      if (on && entry.record.shared !== false) throw new Error("this channel is shared with another organisation, or could not be checked: post the result yourself");
      entry.auto = Boolean(on);
      journal.add({ type: "slack-auto", id, on: entry.auto });
    },

    /** Called as the work changes: a task with the tick that ended a turn in front of us posts its fixed-field line, once. */
    watch(sessions = []) {
      const posts = [];
      for (const s of sessions) {
        if (["working", "checking", "blocked", "starting"].includes(s.status)) {
          seenWorking.add(s.id);
          continue;
        }
        if (!OVER.has(s.status) || !seenWorking.has(s.id)) continue;
        const entry = recordOf(s.id);
        if (!entry?.auto || entry.record.shared !== false) continue;
        const key = `slack:thread-result:${s.id}:${s.doneAt ?? s.status}`;
        if (handled.has(key)) continue;
        handled.add(key);
        const view = taskView(s.id, s);
        posts.push(send(s.id, view.result.text, key).catch((err) => log(`slack thread post: ${escapeSlack(err.message)}`)));
      }
      return Promise.all(posts);
    },
  };
}

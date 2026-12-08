/**
 * Integrations in the app: connect, test and disconnect each service, read
 * issues and errors into new tasks, and post to Slack, GitHub, Linear or
 * HubSpot when the person (or a workflow they started) says to.
 *
 * Tokens stay here, in the main process (secrets.mjs). The windows see
 * which account a token belongs to and its scopes, never the token. What
 * a connection may reach and send is fixed by its connector
 * (@sochen/integrations): its hosts, its posts, and only the fields the
 * person ticked. Settings keep the rest, none of it secret.
 *
 * Posts go through Deliveries, on the local store, so none is sent twice.
 */
import {
  APP_TOKEN, CI_PROVIDERS, CONNECTORS, Deliveries, NEED_FIELDS, RUN_FIELDS, connect, connectCi, createRunNotifier, defaultFields, describe, needMessage, promptFor, redact, runMessage, tagOf,
} from "@sochen/integrations";

/**
 * Other addresses for services, for a run from source against fake ones on
 * this machine (UI checks, demos): "github=http://127.0.0.1:4123,…". Only
 * plain http to this machine is taken; a packaged app never reads it
 * (index.mjs), so a token can never be pointed anywhere else this way.
 */
export function localBases(text) {
  const out = {};
  for (const pair of String(text ?? "").split(",")) {
    const [id, url] = pair.split("=").map((x) => x?.trim());
    if (!id || !url || !CONNECTORS[id]) continue;
    try {
      const u = new URL(url);
      if (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) && !u.username && !u.password) out[id] = u.origin;
    } catch {
      // not an address
    }
  }
  return out;
}

/** Settings that decide where a token goes: changing one removes the token. */
const WHERE = { sentry: ["host"], posthog: ["host"], slack: ["mode"] };

const clean = (value) => String(value ?? "").trim();

/**
 * @param {object} o
 * @param {import("./secrets.mjs").SecretBox} o.secrets
 * @param {() => Record<string, any>} o.getConfig  settings.integrations
 * @param {(next: Record<string, any>) => Promise<unknown>} o.setConfig
 * @param {{ sql(text: string): any } | null} o.store  the local store, for Deliveries
 * @param {(line: string) => void} [o.log]
 * @param {typeof fetch} [o.fetch]
 * @param {Record<string, string>} [o.bases] other addresses per service, for tests
 * @param {() => number} [o.now]
 */
export function createIntegrations({ secrets, getConfig, setConfig, store, log = () => {}, fetch, bases = {}, now = Date.now }) {
  const deliveries = store ? new Deliveries({ store, now }) : null;
  const handled = new Set(); // Slack posts for needs and runs, already sent or in flight
  const ciClients = new Map(); // provider → its CI client, for the token it was made with
  const cfg = (id) => getConfig()?.[id] ?? {};
  const known = (id) => {
    if (!CONNECTORS[id]) throw new Error(`there is no integration "${id}"`);
    return CONNECTORS[id];
  };

  async function save(id, patch) {
    const all = { ...(getConfig() ?? {}) };
    all[id] = { ...(all[id] ?? {}), ...patch };
    await setConfig(all);
    return all[id];
  }

  function open(id, token = secrets.get(id)) {
    if (!token) return null;
    return connect(id, { config: cfg(id).values ?? {}, token, fetch, base: bases[id] ?? null, log: (line) => log(redact(line, [token])) });
  }

  /** What a window may know about one integration. Never the token. */
  function view(id) {
    const c = cfg(id);
    const values = c.values ?? {};
    return {
      ...describe(id, values),
      connected: secrets.has(id),
      values,
      account: c.account ?? null,
      scopes: c.scopes ?? null,
      detail: c.detail ?? null,
      checkedAt: c.checkedAt ?? null,
      error: c.error ?? null,
      ticked: c.fields ?? defaultFields(RUN_FIELDS),
      needFields: c.needFields ?? defaultFields(NEED_FIELDS),
      notifyNeeds: Boolean(c.notifyNeeds),
      notifyRuns: Boolean(c.notifyRuns),
    };
  }

  async function check(id, token) {
    const connector = open(id, token);
    try {
      const who = await connector.test();
      return { account: who.account, scopes: who.scopes, detail: who.detail, checkedAt: new Date(now()).toISOString(), error: null };
    } catch (err) {
      throw new Error(redact(err.message, [token]));
    }
  }

  /** Slack, for the app's own posts: connected and turned on for this kind. */
  function slackFor(kind) {
    const c = cfg("slack");
    if (!deliveries || !secrets.has("slack") || !c[kind]) return null;
    return { connector: open("slack"), since: c.notifySince ?? null, config: c };
  }

  async function post(key, text) {
    const slack = open("slack");
    const act = slack.actions.post;
    return deliveries.deliver({ key, dedupe: act.dedupe, send: (o) => act.run({ text }, { key, ...o }) });
  }

  return {
    keyring: () => secrets.available(),
    fields: { run: RUN_FIELDS, need: NEED_FIELDS },

    list() {
      return Object.keys(CONNECTORS).map(view);
    },

    /** Check a token, and keep it only if the service accepts it. */
    async connect(id, { token, values = {} } = {}) {
      const spec = known(id);
      const secret = clean(token);
      if (!secret) throw new Error(`paste the ${spec.secret.label.toLowerCase()}`);
      const { ok, reason } = secrets.available();
      if (!ok) throw new Error(reason);
      const kept = Object.fromEntries(spec.fields.map((f) => [f.key, clean(values[f.key] ?? cfg(id).values?.[f.key])]).filter(([, v]) => v));
      await save(id, { values: kept });
      const status = await check(id, secret);
      await secrets.set(id, secret);
      await save(id, status);
      return view(id);
    },

    async test(id) {
      known(id);
      const token = secrets.get(id);
      if (!token) throw new Error("not connected");
      try {
        await save(id, await check(id, token));
      } catch (err) {
        await save(id, { error: err.message, checkedAt: new Date(now()).toISOString() });
        throw err;
      }
      return view(id);
    },

    async disconnect(id) {
      known(id);
      await secrets.delete(id);
      await save(id, { account: null, scopes: null, detail: null, checkedAt: null, error: null, notifyNeeds: false, notifyRuns: false });
      return view(id);
    },

    /** Change settings: the connector's own fields, the ticked fields, Slack's switches. */
    async configure(id, patch = {}) {
      const spec = known(id);
      const c = cfg(id);
      const next = {};
      if (patch.values) {
        const values = { ...(c.values ?? {}) };
        for (const f of spec.fields) if (f.key in patch.values) values[f.key] = clean(patch.values[f.key]);
        // A token is for the host it was checked against: a new host needs it again.
        const moved = (WHERE[id] ?? []).some((k) => clean(values[k]) !== clean(c.values?.[k]));
        if (moved && secrets.has(id)) {
          await secrets.delete(id);
          Object.assign(next, { account: null, scopes: null, checkedAt: null, error: "Where it connects changed, so the token was removed. Connect again." });
        }
        next.values = Object.fromEntries(Object.entries(values).filter(([, v]) => v));
      }
      const pick = (list, ticked) => (Array.isArray(ticked) ? ticked.filter((k) => list.some((f) => f.key === k)) : undefined);
      if ("fields" in patch) next.fields = pick(RUN_FIELDS, patch.fields);
      if (id === "slack") {
        if ("needFields" in patch) next.needFields = pick(NEED_FIELDS, patch.needFields);
        for (const k of ["notifyNeeds", "notifyRuns"]) {
          if (k in patch) {
            next[k] = Boolean(patch[k]);
            // Only what happens from now on: turning it on never posts the backlog.
            if (next[k] && !c[k]) next.notifySince = new Date(now()).toISOString();
          }
        }
      }
      await save(id, next);
      return view(id);
    },

    /** Items that can become tasks. */
    async browse(id, source, params = {}) {
      known(id);
      const connector = open(id);
      if (!connector) throw new Error("not connected");
      const src = connector.sources[source];
      if (!src) throw new Error(`${CONNECTORS[id].label} has no "${source}"`);
      const defaults = cfg(id).values ?? {};
      const merged = Object.fromEntries(src.params.map((p) => [p, clean(params[p]) || defaults[p] || null]));
      return src.list({ ...merged, limit: 50 });
    },

    /** One item in full, and the prompt a task starts with. */
    async item(id, source, ref) {
      known(id);
      const connector = open(id);
      if (!connector) throw new Error("not connected");
      const src = connector.sources[source];
      if (!src) throw new Error(`${CONNECTORS[id].label} has no "${source}"`);
      const item = await src.get(ref);
      return {
        prompt: promptFor(item),
        source: { service: id, ref: item.ref, url: item.url, title: item.title },
        label: `${item.service} ${item.ref}`,
      };
    },

    /** One line to Slack, so the person sees where posts land. */
    async sendTest(id) {
      if (id !== "slack") throw new Error("only Slack has a test post");
      if (!secrets.has("slack")) throw new Error("not connected");
      await post(`slack:test:${now()}`, "Sochen Board is connected. Posts about tasks and runs you turn on will appear here.");
    },

    /**
     * What a factory's intake reads, through the connections here: open
     * issues and errors, and one in full with the same prompt a task from
     * an issue starts with (the text marked as a report, not instructions).
     */
    factorySources() {
      // Where each service's work comes from: issues, or, in Slack, a channel's messages.
      const kind = (svc) => (svc === "slack" ? "messages" : "issues");
      const issues = (svc) => {
        known(svc);
        const connector = open(svc);
        if (!connector) throw new Error(`${CONNECTORS[svc].label} is not connected`);
        const src = connector.sources[kind(svc)];
        if (!src) {
          throw new Error(svc === "slack"
            ? "Slack takes work only with a bot token: connect it with one (Post with: A bot token)"
            : `${CONNECTORS[svc].label} has no issues to take work from`);
        }
        return src;
      };
      return {
        connected: (svc) => Boolean(CONNECTORS[svc]) && secrets.has(svc),
        list: async (svc, params = {}) => issues(svc).list({ ...params, limit: 50 }),
        async get(svc, ref, opts = {}) {
          const item = await issues(svc).get(ref, opts);
          return { prompt: promptFor(item), source: { service: svc, ref: item.ref, url: item.url, title: item.title } };
        },
        /**
         * A reply in the thread of the Slack message the work came from: only
         * with a bot token whose scopes include chat:write, and through
         * Deliveries, so a retry never posts twice. Null when it may not post.
         */
        async reply(svc, ref, { key, text }) {
          if (svc !== "slack" || !deliveries || !secrets.has("slack")) return null;
          const c = cfg("slack");
          if (c.values?.mode !== "bot" || !(c.scopes ?? []).includes("chat:write")) return null;
          const [channel, thread] = String(ref).split("/");
          if (!channel || !thread) return null;
          const act = open("slack").actions.post;
          return deliveries.deliver({ key: `slack:${key}`, dedupe: act.dedupe, send: (o) => act.run({ text, channel, thread }, { key: `slack:${key}`, ...o }) });
        },
      };
    },

    /**
     * Slack threads: reading a pasted link for a preview, and a post in that
     * thread. Bot token only; a missing scope comes back named. Posts go
     * through Deliveries, so one never goes twice.
     */
    slackThreads() {
      const c = cfg("slack");
      const token = secrets.get("slack");
      if (!token || c.values?.mode !== "bot") throw new Error("connect Slack with a bot token (Post with: A bot token) to attach threads");
      const thread = open("slack", token).thread;
      const clear = (err) => {
        throw new Error(redact(err.message, [token]));
      };
      return {
        read: (link) => thread.read(link).catch(clear),
        // For a Socket Mode mention: the same reads by ids, who wrote (from the event's own ids), and the bot's own posts.
        identity: () => thread.identity().catch(clear),
        readById: (at) => thread.readById(at).catch(clear),
        author: (who) => thread.author(who).catch(clear),
        messageNow: (at) => thread.messageNow(at).catch(clear),
        direct: (to) => thread.direct(to).catch(clear),
        /** The one status message is edited in place; each edit has a key, so one is never sent twice. */
        async update({ channel, ts, teamId, text, key }) {
          if (!deliveries) throw new Error("the local store could not open, so posts are not sent");
          return deliveries.deliver({ key, dedupe: "natural", send: () => thread.update({ channel, ts, teamId, text }) }).catch(clear);
        },
        async post({ channel, thread: ts, teamId, text, key }) {
          if (!deliveries) throw new Error("the local store could not open, so posts are not sent");
          const act = open("slack", token).actions.post;
          return deliveries.deliver({ key, dedupe: act.dedupe, send: (o) => thread.post({ channel, thread: ts, teamId, text }, { key, ...o }) }).catch(clear);
        },
      };
    },

    /**
     * The app-level token (xapp-, connections:write) for Slack mentions, kept
     * beside the bot token in the keyring and used for one thing: opening the
     * Socket Mode address. A bot token or a user token is refused here.
     */
    slackApp: {
      has: () => secrets.has("slack-app"),
      async connect(token) {
        const secret = clean(token);
        if (!APP_TOKEN.test(secret)) throw new Error("paste the app-level token: it starts xapp- (Basic Information, App-Level Tokens, scope connections:write)");
        const { ok, reason } = secrets.available();
        if (!ok) throw new Error(reason);
        await secrets.set("slack-app", secret);
      },
      disconnect: () => secrets.delete("slack-app"),
      /** A fresh socket address from Slack: the one thing this token does. */
      async socketUrl() {
        const token = secrets.get("slack-app");
        if (!token) throw new Error("add the app-level token first");
        try {
          return await connect("slack", { config: { mode: "bot" }, token, fetch, base: bases.slack ?? null, log: (line) => log(redact(line, [token])) }).socket.open();
        } catch (err) {
          throw new Error(redact(err.message, [token]));
        }
      },
    },

    /** Numbers a factory reads after its merges land: Sentry's new issues, a PostHog insight. Reads only. */
    factorySignals() {
      return {
        connected: (svc) => Boolean(CONNECTORS[svc]) && secrets.has(svc),
        async read(svc, signal, params = {}) {
          known(svc);
          const connector = open(svc);
          if (!connector) throw new Error(`${CONNECTORS[svc].label} is not connected`);
          const s = connector.signals[signal];
          if (!s) throw new Error(`${CONNECTORS[svc].label} has no "${signal}"`);
          try {
            return await s.read(params);
          } catch (err) {
            throw new Error(redact(err.message));
          }
        },
      };
    },

    /**
     * A CI client for a provider (ci.mjs), with the token of the
     * connection it reads through; null when that is not connected. The
     * token stays in this process, inside the client.
     */
    ciClient(provider = "github") {
      const spec = CI_PROVIDERS[provider];
      const token = spec ? secrets.get(spec.integration) : null;
      if (!token) return null;
      const key = `${provider}:${token.length}:${tagOf(token)}`;
      if (ciClients.get(provider)?.key !== key) {
        ciClients.set(provider, { key, client: connectCi(provider, { token, fetch, base: bases[spec.integration] ?? null, log: (line) => log(redact(line, [token])) }) });
      }
      return ciClients.get(provider).client;
    },

    /** The orchestrator's notifier for workflow `notify` entries. */
    notifier() {
      if (!deliveries) return null;
      return createRunNotifier({ deliveries, open: (svc) => (CONNECTORS[svc] ? open(svc) : null), ticked: (svc) => cfg(svc).fields ?? null });
    },

    /**
     * Post Needs-you items and finished runs to Slack, when turned on. Only
     * what happened after it was turned on; each once.
     */
    watch({ needs = [], runs = [] } = {}) {
      const tasks = [];
      const needsTo = slackFor("notifyNeeds");
      if (needsTo) {
        for (const n of needs) {
          const at = n.since ?? null;
          if (!at || (needsTo.since && at < needsTo.since)) continue;
          const key = `slack:need:${n.key}:${at}`;
          if (handled.has(key)) continue;
          handled.add(key);
          tasks.push(post(key, needMessage(n, { fields: needsTo.config.needFields ?? null })).catch((err) => log(`slack: ${redact(err.message)}`)));
        }
      }
      const runsTo = slackFor("notifyRuns");
      if (runsTo) {
        for (const r of runs) {
          if (!r.finishedAt || !["succeeded", "failed", "canceled"].includes(r.status)) continue;
          if (runsTo.since && r.finishedAt < runsTo.since) continue;
          const key = `slack:run:${r.id}:${r.finishedAt}`;
          if (handled.has(key)) continue;
          handled.add(key);
          tasks.push(post(key, runMessage(r, { fields: runsTo.config.fields ?? null })).catch((err) => log(`slack: ${redact(err.message)}`)));
        }
      }
      return Promise.all(tasks);
    },
  };
}

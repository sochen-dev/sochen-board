/**
 * @sochen/integrations: the services a person connects, behind one small
 * interface. Each connector is
 *
 *   test()     who the token belongs to, and its scopes where the service says
 *   sources    things that can become tasks: list(params), get(ref)
 *   signals    numbers a later feature reads: read(params) → { value, detail }
 *   actions    posts back: run(params, { key, check }) → { url?, id?, already? }
 *
 * Everything goes from this computer straight to the service, with the
 * person's own token, through http.mjs (allowlisted hosts, timeouts,
 * rate-limit waits, redaction). There is no server of ours in between and
 * nothing is sent anywhere else.
 */
import { IntegrationError, createHttp } from "./http.mjs";
import { github } from "./connectors/github.mjs";
import { hubspot } from "./connectors/hubspot.mjs";
import { linear } from "./connectors/linear.mjs";
import { posthog } from "./connectors/posthog.mjs";
import { sentry } from "./connectors/sentry.mjs";
import { slack } from "./connectors/slack.mjs";

export { IntegrationError, createHttp, linkNext, redact, retryAfterMs, rateLimitWait } from "./http.mjs";
export { Deliveries } from "./deliveries.mjs";
export { useEnvProxy } from "./proxy.mjs";
export { createRunNotifier } from "./notify.mjs";
export { KIND_LABEL, THREAD_SCOPES, authorKind, escapeSlack, parseThreadLink, resultPost, summaryPost, threadLinksIn, threadPrompt, tickedByDefault } from "./slack-thread.mjs";
export { ANOTHER_BOARD, APP_TOKEN, PR_URL, SOCKET_SCOPE, STATUS_STATES, WAITING_FOR, ackFor, disconnectIn, editIn, helloIn, linkCodeText, mentionIn, parseFrame, socketUrl, statusPost } from "./slack-socket.mjs";
export { NEED_FIELDS, RUN_FIELDS, allowedFields, defaultFields, fenceFor, fenceUntrusted, needMessage, promptFor, runMessage, tagOf, untrustedAfter, untrustedNote, uuidOf } from "./message.mjs";

export {
  CI_PROVIDERS, CiWatcher, LOG_LIMITS, POLL, attemptsOf, baseName, buildPipeline, ciRepoOf, combine, connectCi, failedStep, failurePrompt,
  current, gateVerdict, githubRepoOf, layers, logTail, nameMatches, nextPollMs, scrubLog, settledNow, stateOf, summarize, workflowJobs,
} from "./ci/index.mjs";

export const CONNECTORS = { github, linear, sentry, posthog, hubspot, slack };

const named = (group) => Object.fromEntries(Object.entries(group).map(([id, g]) => [id, { label: g.label, params: g.params ?? [], ...(g.dedupe ? { dedupe: g.dedupe } : {}) }]));

/** What a connector is and does, without a token: for the Integrations page. */
export function describe(id, config = {}) {
  const spec = CONNECTORS[id];
  if (!spec) throw new IntegrationError(`there is no connector "${id}"`);
  const shape = spec.create({ config, token: "", http: null });
  return {
    id,
    label: spec.label,
    docs: spec.docs,
    secret: spec.secret,
    fields: spec.fields,
    hosts: spec.hosts(config),
    sends: spec.sends(config),
    sources: named(shape.sources),
    signals: named(shape.signals),
    actions: named(shape.actions),
  };
}

/**
 * A working connector.
 * @param {string} id
 * @param {object} o
 * @param {Record<string, unknown>} [o.config] the non-secret settings
 * @param {string} o.token the person's token (for Slack webhooks, the address)
 * @param {string|null} [o.base] another address for the service, for tests' fake servers
 */
export function connect(id, { config = {}, token, fetch, sleep, log, base = null, timeoutMs, retries, maxWaitMs } = {}) {
  const spec = CONNECTORS[id];
  if (!spec) throw new IntegrationError(`there is no connector "${id}"`);
  if (!token) throw new IntegrationError(`${spec.label} is not connected`, { service: id });
  const hosts = base ? [new URL(base).host] : spec.hosts(config);
  const http = createHttp({ service: id, hosts, secrets: [token], fetch, sleep, log, timeoutMs, retries, maxWaitMs });
  // No base: the connector's own address. A null would reach a connector's `base = API` default as null.
  return { id, label: spec.label, hosts, http, ...spec.create({ config, token, http, ...(base ? { base } : {}) }) };
}

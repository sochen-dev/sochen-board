/**
 * The one way a connector talks to its service: Node's own fetch, from the
 * person's computer, with the person's token, to the hosts the connector
 * names and nowhere else.
 *
 *   - Hosts. Every URL, a "next page" link included, must be https on a host
 *     in the connector's allowlist (plain http only to this machine, for the
 *     tests' fake servers). Redirects are not followed, so a token can never
 *     be carried to a host nobody approved.
 *   - Time. Every request has a timeout.
 *   - Rate limits. A 429 (or GitHub's 403 with its rate-limit headers) waits
 *     as long as the service says, from Retry-After or the service's reset
 *     header, then tries again. A rate-limited request was not processed, so
 *     waiting and repeating it is safe for posts too.
 *   - Other failures. Reads are retried with back-off on a 5xx or a dropped
 *     connection. Writes are not: a write that timed out or got a 5xx may
 *     have happened, so the error says it is uncertain (`notSent: false`)
 *     and the caller decides (see deliveries.mjs).
 *   - Secrets. Tokens never appear in an error, a log line or a thrown
 *     message: everything that leaves this module goes through `redact`.
 *   - Proxies. HTTPS_PROXY, HTTP_PROXY and NO_PROXY are honoured (proxy.mjs),
 *     never for this machine; the rules above apply the same way.
 */
import { useEnvProxy } from "./proxy.mjs";


/** An error from a service, safe to show and to log. */
export class IntegrationError extends Error {
  /**
   * @param {string} message already redacted
   * @param {object} [o]
   * @param {string} [o.service]
   * @param {number|null} [o.status] the HTTP status, when there was one
   * @param {string|null} [o.code] the service's own error code
   * @param {boolean} [o.retryable] trying again later may work
   * @param {boolean} [o.notSent] true when the request certainly did not take effect
   * @param {number|null} [o.retryAfterMs] how long the service asked us to wait
   * @param {boolean} [o.permanent] no retry can fix it; by default, a 4xx that is not a rate limit
   */
  constructor(message, { service = null, status = null, code = null, retryable = false, notSent = true, retryAfterMs = null, permanent } = {}) {
    super(message);
    this.name = "IntegrationError";
    this.service = service;
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.notSent = notSent;
    this.retryAfterMs = retryAfterMs;
    // An error no retry fixes: a bad token, a missing repo, a malformed request.
    // A refusal (4xx) or a request we would not send at all (no status).
    this.permanent = permanent ?? (!retryable && (status === null || (status >= 400 && status < 500)));
  }
}

// Token shapes of the services we connect to, and a few generic ones, so a
// token pasted into the wrong field is caught too.
const TOKEN_PATTERNS = [
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\bxox[abposre]-[A-Za-z0-9-]{8,}/g,
  /\blin_(?:api|oauth)_[A-Za-z0-9]{16,}/g,
  /\bph[xc]_[A-Za-z0-9]{16,}/g,
  /\bsntr[yu]s_[A-Za-z0-9_=+/.-]{16,}/g,
  /\bpat-[a-z]{2}\d?-[A-Za-z0-9-]{16,}/gi,
];

/**
 * Remove secrets from text: the exact values given, then anything shaped
 * like a token, a Slack webhook path or an auth header.
 */
export function redact(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length < 6) continue;
    out = out.split(secret).join("[redacted]");
    // The same secret as it would appear inside a URL.
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join("[redacted]");
    // A secret address (a Slack webhook): its path is the secret part.
    if (/^https?:\/\//.test(secret)) {
      try {
        const { pathname } = new URL(secret);
        if (pathname.length > 8) out = out.split(pathname).join("/[redacted]");
      } catch {
        // not an address after all
      }
    }
  }
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, "[redacted]");
  out = out.replace(/hooks\.slack\.com\/(?:services|workflows|triggers)\/[^\s"'<>]+/g, "hooks.slack.com/[redacted]");
  out = out.replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]");
  // Signed download addresses (a CI log's): the signature is the secret part.
  out = out.replace(/([?&](?:token|key|api_key|apikey|access_token|personal_api_key|auth|sig|signature|x-amz-signature|x-amz-credential|x-goog-signature)=)[^&\s"']+/gi, "$1[redacted]");
  return out;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const IDEMPOTENT = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]);
// Refused before anything was sent: the request certainly did not happen.
const NOT_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ERR_INVALID_URL"]);

/**
 * The next page from a Link header (GitHub, Sentry), or null. Sentry marks
 * an empty next page with results="false".
 */
export function linkNext(header) {
  if (!header) return null;
  for (const part of String(header).split(/,(?=\s*<)/)) {
    const m = /<([^>]+)>((?:\s*;\s*[^;]+)*)/.exec(part.trim());
    if (!m) continue;
    const params = m[2];
    if (!/\brel="?next"?/.test(params)) continue;
    if (/\bresults="?false"?/.test(params)) return null;
    return m[1];
  }
  return null;
}

/** Milliseconds a Retry-After value asks for: seconds, or an HTTP date. Null when absent. */
export function retryAfterMs(value, now = Date.now()) {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** How long a rate-limited response asks us to wait, from whichever header the service uses. */
export function rateLimitWait(headers, now = Date.now()) {
  const get = (name) => headers.get(name);
  const after = retryAfterMs(get("retry-after"), now);
  if (after !== null) return after;
  // GitHub and Sentry: a reset time in epoch seconds once nothing remains.
  for (const [remaining, reset] of [["x-ratelimit-remaining", "x-ratelimit-reset"], ["x-sentry-rate-limit-remaining", "x-sentry-rate-limit-reset"]]) {
    if (get(remaining) === "0" && get(reset)) {
      const at = Number(get(reset)) * 1000;
      if (Number.isFinite(at)) return Math.max(0, at - now);
    }
  }
  // Linear: the reset time in epoch milliseconds.
  const linear = Number(get("x-ratelimit-requests-reset"));
  if (get("x-ratelimit-requests-reset") && Number.isFinite(linear)) return Math.max(0, linear - now);
  return null;
}

const isRateLimited = (res) =>
  res.status === 429 ||
  (res.status === 403 && (res.headers.has("retry-after") || res.headers.get("x-ratelimit-remaining") === "0"));

/** The service's own words about an error, from the usual places in a JSON or text body. */
function summary(data, text) {
  if (data && typeof data === "object") {
    const parts = [data.message, data.error_description, typeof data.error === "string" ? data.error : data.error?.message, data.detail, data.errorType, data.category];
    if (Array.isArray(data.errors)) parts.push(data.errors.map((e) => (typeof e === "string" ? e : e?.message)).filter(Boolean).join("; "));
    const found = parts.filter((p) => typeof p === "string" && p.trim());
    if (found.length) return [...new Set(found)].join(": ");
  }
  const plain = String(text ?? "");
  // An HTML error page (a proxy's or the service's front door): its title, not its markup.
  if (/^\s*(<!doctype html|<html)/i.test(plain)) {
    const title = /<title[^>]*>([^<]*)<\/title>/i.exec(plain)?.[1];
    return (title ?? "").replace(/\s+/g, " ").trim();
  }
  return plain.replace(/\s+/g, " ").trim();
}

/** The last `max` bytes of a body, read as it streams, so a long log never sits in memory whole. */
async function readTail(res, max) {
  if (!res.body) return "";
  const kept = [];
  let size = 0;
  let cut = false;
  for await (const chunk of res.body) {
    kept.push(chunk);
    size += chunk.length;
    while (size - kept[0].length >= max) {
      size -= kept.shift().length;
      cut = true;
    }
  }
  let buf = Buffer.concat(kept.map((c) => Buffer.from(c)));
  if (buf.length > max) {
    buf = buf.subarray(buf.length - max);
    cut = true;
  }
  const text = buf.toString("utf8");
  // A cut can land inside a line, or a character: start at the next whole line.
  return cut ? text.slice(text.indexOf("\n") + 1) : text;
}

const clip = (text, max = 300) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/**
 * A client for one connector.
 *
 * @param {object} o
 * @param {string} o.service a name for errors and logs, such as "github"
 * @param {string[]} o.hosts the only hostnames requests may go to
 * @param {string[]} [o.secrets] values to strip from every message
 * @param {typeof fetch} [o.fetch]
 * @param {(ms: number) => Promise<void>} [o.sleep] for tests
 * @param {() => number} [o.now]
 * @param {number} [o.timeoutMs] per request, default 15 s
 * @param {number} [o.retries] tries after the first, for rate limits and failed reads; default 4
 * @param {number} [o.maxWaitMs] the longest single wait; a longer Retry-After is returned as an error. Default 60 s.
 * @param {number} [o.backoffMs] the first back-off; it doubles each try. Default 500 ms.
 * @param {(line: string) => void} [o.log]
 * @param {Record<string, string|undefined>} [o.env] where the proxy variables are read, with Node's own fetch
 * @param {RegExp[]} [o.hostPatterns] hostnames matched whole, for a service that names its download hosts by a
 *   pattern (GitHub's log storage); still https only, and a token is never sent to them by this module
 */
export function createHttp({
  service,
  hosts,
  secrets = [],
  fetch: doFetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  timeoutMs = 15_000,
  retries = 4,
  maxWaitMs = 60_000,
  backoffMs = 500,
  log = () => {},
  env = process.env,
  hostPatterns = [],
}) {
  // Behind a company proxy, Node's own fetch must be told to use it.
  if (doFetch === globalThis.fetch) useEnvProxy({ env, log });
  const allowed = new Set(hosts.map((h) => String(h).toLowerCase()));
  const scrub = (text) => redact(text, secrets);

  /** The URL, if it may be called; otherwise an error that says why. */
  function check(raw) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new IntegrationError(`${service}: not a valid address`, { service });
    }
    const host = url.hostname.toLowerCase();
    if (url.username || url.password) throw new IntegrationError(`${service}: addresses with a user name or password are refused`, { service });
    const patterned = hostPatterns.some((p) => {
      const m = p.exec(host);
      return Boolean(m) && m[0] === host;
    });
    if (!allowed.has(host) && !allowed.has(url.host.toLowerCase()) && !patterned) {
      throw new IntegrationError(`${service}: ${host} is not one of the hosts this connection may reach (${[...allowed].join(", ")})`, { service });
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(host))) {
      throw new IntegrationError(`${service}: only https is allowed`, { service });
    }
    return url;
  }

  /**
   * @param {string} method
   * @param {string|URL} target
   * @param {object} [o]
   * @param {Record<string, string>} [o.headers]
   * @param {Record<string, string|number|boolean|null|undefined>} [o.query]
   * @param {unknown} [o.json] a body sent as JSON
   * @param {string} [o.body] a body sent as is
   * @param {number[]} [o.ok] statuses that are not errors (default any 2xx); a 3xx listed here is returned, not followed
   * @param {number} [o.tailBytes] keep only the last this many bytes of the body (a long log), read as it streams
   * @returns {Promise<{ status: number, headers: Headers, data: any, text: string, url: string }>}
   */
  async function request(method, target, { headers = {}, query = null, json, body, ok = null, tailBytes = 0 } = {}) {
    const url = check(String(target));
    for (const [k, v] of Object.entries(query ?? {})) if (v !== null && v !== undefined && v !== "") url.searchParams.set(k, String(v));
    const verb = method.toUpperCase();
    const safe = IDEMPOTENT.has(verb);
    const init = {
      method: verb,
      headers: { "user-agent": "sochen-board", ...headers, ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      body: json !== undefined ? JSON.stringify(json) : body,
      redirect: "manual",
    };
    const where = scrub(`${verb} ${url.host}${url.pathname}`);
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await doFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      } catch (err) {
        const code = err?.cause?.code ?? err?.code ?? null;
        const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
        const notSent = !timedOut && NOT_CONNECTED.has(code);
        if ((safe || notSent) && attempt < retries) {
          await sleep(backoffMs * 2 ** attempt);
          continue;
        }
        const why = timedOut ? `no answer within ${Math.round(timeoutMs / 1000)} s` : `could not connect (${code ?? err?.message ?? "network error"})`;
        log(`${service}: ${where} failed: ${scrub(why)}`);
        throw new IntegrationError(scrub(`${service}: ${why}`), { service, retryable: true, notSent: safe ? true : notSent, code });
      }
      const text = await (tailBytes > 0 ? readTail(res, tailBytes) : res.text()).catch(() => "");
      let data = null;
      if (text && /json/i.test(res.headers.get("content-type") ?? "") || /^\s*[[{]/.test(text)) {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }
      log(`${service}: ${where} ${res.status}`);
      if (isRateLimited(res)) {
        const asked = rateLimitWait(res.headers, now());
        // GitHub: without either header, wait at least a minute.
        const wait = asked ?? (res.status === 403 ? 60_000 : backoffMs * 2 ** attempt);
        if (attempt < retries && wait <= maxWaitMs) {
          await sleep(wait);
          continue;
        }
        throw new IntegrationError(`${service}: rate limited; try again in ${Math.ceil(wait / 1000)} s`, {
          service, status: res.status, code: "rate_limited", retryable: true, notSent: true, retryAfterMs: wait,
        });
      }
      if (res.status >= 300 && res.status < 400 && !ok?.includes(res.status)) {
        throw new IntegrationError(`${service}: the service answered with a redirect (${res.status}); redirects are not followed`, { service, status: res.status });
      }
      if (res.status >= 500 && safe && attempt < retries) {
        await sleep(backoffMs * 2 ** attempt);
        continue;
      }
      const good = ok ? ok.includes(res.status) : res.status >= 200 && res.status < 300;
      if (!good) {
        const said = clip(scrub(summary(data, text)));
        const server = res.status >= 500;
        throw new IntegrationError(`${service}: ${res.status}${said ? ` ${said}` : ""}`, {
          service,
          status: res.status,
          code: typeof data?.error === "string" ? data.error : data?.code ?? null,
          retryable: server,
          // A write that failed on the server's side may still have happened.
          notSent: !server || safe,
        });
      }
      return { status: res.status, headers: res.headers, data, text, url: url.toString() };
    }
  }

  return {
    request,
    get: (url, options) => request("GET", url, options),
    post: (url, options) => request("POST", url, options),
    patch: (url, options) => request("PATCH", url, options),
    redact: scrub,
    check,
  };
}

/**
 * Sentry, through its REST API (sentry.io, its US and EU data regions, or
 * a self-hosted Sentry at a host you name).
 *
 *   Auth: an auth token (a personal token or an internal integration's),
 *   as `Authorization: Bearer <token>`; needs event:read and org:read.
 *   https://docs.sentry.io/api/auth/
 *
 *   Who: GET /api/0/organizations/{org}/
 *   https://docs.sentry.io/api/organizations/retrieve-an-organization/
 *
 *   Issues: GET /api/0/organizations/{org}/issues/?project=&query=&limit=,
 *   unresolved by default; `release:` and `firstRelease:` narrow it to a
 *   release. Paged with the Link header, whose next link says
 *   results="false" when there is no more.
 *   https://docs.sentry.io/api/events/list-an-organizations-issues/
 *   https://docs.sentry.io/concepts/search/searchable-properties/issues/
 *   https://docs.sentry.io/api/pagination/
 *
 *   An issue and its stack: GET .../issues/{id}/ and
 *   GET .../issues/{id}/events/recommended/ (entries of type "exception",
 *   data.values[].stacktrace.frames[], innermost frame last).
 *   https://docs.sentry.io/api/events/retrieve-an-issue/
 *   https://docs.sentry.io/api/events/retrieve-an-issue-event/
 *
 *   Rate limits: X-Sentry-Rate-Limit-Remaining and -Reset (epoch seconds).
 *   https://docs.sentry.io/api/ratelimits/
 */
import { IntegrationError, linkNext } from "../http.mjs";

export const SENTRY_HOSTS = ["sentry.io", "us.sentry.io", "de.sentry.io"];
const SLUG = /^[A-Za-z0-9_.-]+$/;

/** The host a config names, without a scheme or path. */
export function hostOf(value, fallback) {
  const raw = String(value ?? "").trim();
  if (!raw) return fallback;
  try {
    return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).host.toLowerCase();
  } catch {
    return fallback;
  }
}

const slug = (value, what) => {
  const s = String(value ?? "").trim();
  if (!SLUG.test(s)) throw new IntegrationError(`sentry: give the ${what}`, { service: "sentry" });
  return s;
};

/** Search for issues in a release: unresolved ones seen in it, or new in it. */
export function issueQuery({ release = null, first = false } = {}) {
  const parts = ["is:unresolved"];
  if (release) parts.push(`${first ? "firstRelease" : "release"}:"${String(release).replace(/"/g, "")}"`);
  return parts.join(" ");
}

/** The frames of an event's exception, innermost last, with the line of code where Sentry has it. */
export function framesOf(event, { max = 30 } = {}) {
  const exception = (event?.entries ?? []).find((e) => e.type === "exception");
  const values = exception?.data?.values ?? [];
  const last = values.at(-1);
  if (!last) return { exception: null, stack: [] };
  const frames = last.stacktrace?.frames ?? [];
  const stack = frames.slice(-max).map((f) => ({
    function: f.function ?? null,
    file: f.filename ?? f.absPath ?? f.module ?? null,
    line: f.lineNo ?? null,
    inApp: Boolean(f.inApp),
    code: Array.isArray(f.context) ? (f.context.find(([n]) => n === f.lineNo)?.[1] ?? "").trim() || null : null,
  }));
  return { exception: [last.type, last.value].filter(Boolean).join(": ") || null, stack };
}

export const sentry = {
  id: "sentry",
  label: "Sentry",
  docs: "https://docs.sentry.io/api/",
  secret: {
    label: "Auth token",
    hint: "User settings → Personal Tokens, or an internal integration's token, with event:read and org:read.",
  },
  fields: [
    { key: "host", label: "Host: sentry.io, us. or de.sentry.io, or your own", placeholder: "sentry.io" },
    { key: "org", label: "Organization slug", placeholder: "acme" },
    { key: "project", label: "Project", placeholder: "web" },
  ],
  // Sentry's cloud may answer, and link its next page, on any of its region hosts.
  hosts: (config = {}) => {
    const host = hostOf(config.host, "sentry.io");
    return SENTRY_HOSTS.includes(host) ? [host, ...SENTRY_HOSTS.filter((h) => h !== host)] : [host];
  },
  sends: (config = {}) => [
    `Reads unresolved issues, and the latest event of one with its stack, from ${hostOf(config.host, "sentry.io")}.`,
    "Sends nothing back to Sentry.",
    `Your token goes only to ${hostOf(config.host, "sentry.io")}.`,
  ],

  create({ config = {}, token, http, base = null }) {
    const root = base ?? `https://${hostOf(config.host, "sentry.io")}`;
    const headers = { authorization: `Bearer ${token}` };
    const orgPath = () => `/api/0/organizations/${encodeURIComponent(slug(config.org, "organization slug"))}`;

    async function issues({ project, release = null, first = false, limit = 50 }) {
      const out = [];
      let next = `${root}${orgPath()}/issues/`;
      let query = { project: project ?? config.project ?? null, query: issueQuery({ release, first }), limit: Math.min(100, limit), sort: "date" };
      while (next && out.length < limit) {
        const res = await http.get(next, { headers, query });
        query = null;
        out.push(...(res.data ?? []));
        next = linkNext(res.headers.get("link"));
      }
      return out.slice(0, limit);
    }

    return {
      async test() {
        const org = (await http.get(`${root}${orgPath()}/`, { headers })).data ?? {};
        return { account: org.name ? `${org.name} (${org.slug})` : (org.slug ?? "unknown"), scopes: null, detail: "Reads with event:read and org:read." };
      },

      sources: {
        issues: {
          label: "Unresolved issues",
          params: ["project", "release"],
          async list({ project = null, release = null, limit = 50 } = {}) {
            return (await issues({ project, release, limit })).map((i) => ({
              ref: String(i.id),
              title: i.title,
              url: i.permalink ?? null,
              meta: [i.shortId, i.culprit, `${i.count ?? "?"} events`, i.lastSeen ? `last ${i.lastSeen}` : null].filter(Boolean),
            }));
          },
          async get(ref) {
            const id = String(ref ?? "").trim();
            if (!/^\d+$/.test(id)) throw new IntegrationError("sentry: name the issue by its id", { service: "sentry" });
            const issue = (await http.get(`${root}${orgPath()}/issues/${id}/`, { headers })).data ?? {};
            const event = (await http.get(`${root}${orgPath()}/issues/${id}/events/recommended/`, { headers })).data ?? {};
            const { exception, stack } = framesOf(event);
            return {
              service: "Sentry",
              ref: issue.shortId ?? id,
              title: issue.title ?? exception ?? "an error",
              url: issue.permalink ?? null,
              links: [issue.permalink].filter(Boolean),
              meta: [issue.culprit, issue.level, `${issue.count ?? "?"} events`, issue.firstSeen ? `first ${issue.firstSeen}` : null, issue.lastSeen ? `last ${issue.lastSeen}` : null, event.release?.version ? `release ${event.release.version}` : null].filter(Boolean),
              body: "",
              exception,
              stack,
            };
          },
        },
      },

      signals: {
        newIssues: {
          label: "New issues since a release",
          params: ["project", "release"],
          async read({ project = null, release }) {
            if (!release) throw new IntegrationError("sentry: name the release", { service: "sentry" });
            const cap = 1_000;
            const found = await issues({ project, release, first: true, limit: cap });
            return { value: found.length, capped: found.length >= cap, detail: { release, query: issueQuery({ release, first: true }) } };
          },
        },
      },

      actions: {},
    };
  },
};

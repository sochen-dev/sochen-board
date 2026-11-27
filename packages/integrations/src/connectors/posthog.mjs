/**
 * PostHog, through its private API: US cloud (us.posthog.com), EU cloud
 * (eu.posthog.com) or a self-hosted PostHog at a host you name.
 *
 *   Auth: a personal API key as `Authorization: Bearer <key>`, scoped to
 *   what it needs here: insight:read, query:read, feature_flag:read.
 *   https://posthog.com/docs/api
 *   https://posthog.com/docs/api/personal-api-keys
 *
 *   Who: GET /api/users/@me/
 *   Saved insight: GET /api/projects/{project_id}/insights/{id}/?refresh=blocking
 *   https://posthog.com/docs/api/insights
 *   HogQL: POST /api/projects/{project_id}/query/ with
 *   { query: { kind: "HogQLQuery", query } }
 *   https://posthog.com/docs/api/queries
 *   Feature flags: GET /api/projects/{project_id}/feature_flags/?key=
 *   https://posthog.com/docs/api/feature-flags
 *
 *   Rate limits are per key (for example 240 analytics requests a minute);
 *   a 429 is waited out (http.mjs).
 */
import { IntegrationError } from "../http.mjs";
import { hostOf } from "./sentry.mjs";

export const POSTHOG_HOSTS = ["us.posthog.com", "eu.posthog.com"];

/** One number from an insight's result: a trend's total, a funnel's conversion, else the first value found. */
export function insightValue(result) {
  if (!Array.isArray(result) || !result.length) return { value: null };
  // A funnel: steps with counts, first to last (sometimes one list per breakdown).
  const steps = Array.isArray(result[0]) ? result[0] : result;
  if (steps.every((s) => s && typeof s.count === "number" && "order" in s)) {
    const first = steps[0].count;
    const last = steps.at(-1).count;
    return { value: first ? Math.round((last / first) * 1000) / 10 : 0, unit: "%", detail: { from: first, to: last, steps: steps.length } };
  }
  // A trend: one series per row, with aggregated_value or a count, or data points.
  const series = result[0];
  if (typeof series?.aggregated_value === "number") return { value: series.aggregated_value, detail: { label: series.label ?? null } };
  if (typeof series?.count === "number") return { value: series.count, detail: { label: series.label ?? null } };
  if (Array.isArray(series?.data) && series.data.length) return { value: series.data.at(-1), detail: { label: series.label ?? null, points: series.data.length } };
  return { value: null };
}

export const posthog = {
  id: "posthog",
  label: "PostHog",
  docs: "https://posthog.com/docs/api",
  secret: {
    label: "Personal API key",
    hint: "Settings → Personal API keys, with insight:read, query:read and feature_flag:read for this project.",
  },
  fields: [
    { key: "host", label: "Host: us. or eu.posthog.com, or your own", placeholder: "us.posthog.com" },
    { key: "projectId", label: "Project id", placeholder: "12345" },
  ],
  hosts: (config = {}) => [hostOf(config.host, "us.posthog.com")],
  sends: (config = {}) => [
    `Runs the saved insights and HogQL queries you name, and reads feature flags, on ${hostOf(config.host, "us.posthog.com")}.`,
    "Sends no events and nothing about you or your code.",
    `Your key goes only to ${hostOf(config.host, "us.posthog.com")}.`,
  ],

  create({ config = {}, token, http, base = null }) {
    const root = base ?? `https://${hostOf(config.host, "us.posthog.com")}`;
    const headers = { authorization: `Bearer ${token}` };
    const project = () => {
      const id = String(config.projectId ?? "").trim();
      if (!/^\d+$/.test(id)) throw new IntegrationError("posthog: give the project id (a number, in the project's settings)", { service: "posthog" });
      return `/api/projects/${id}`;
    };

    return {
      async test() {
        const me = (await http.get(`${root}/api/users/@me/`, { headers })).data ?? {};
        const proj = config.projectId ? (await http.get(`${root}${project()}/`, { headers })).data : null;
        return {
          account: [me.first_name, me.email].filter(Boolean).join(" · ") || "unknown",
          scopes: null,
          detail: proj?.name ? `Project ${proj.name}.` : "No project id yet.",
        };
      },

      sources: {},

      signals: {
        insight: {
          label: "A saved insight",
          params: ["id"],
          async read({ id }) {
            if (!/^\d+$/.test(String(id ?? ""))) throw new IntegrationError("posthog: name the insight by its number", { service: "posthog" });
            const insight = (await http.get(`${root}${project()}/insights/${id}/`, { headers, query: { refresh: "blocking" } })).data ?? {};
            const read = insightValue(insight.result);
            return { ...read, detail: { ...read.detail, name: insight.name ?? null, refreshed: insight.last_refresh ?? null } };
          },
        },
        hogql: {
          label: "A HogQL query",
          params: ["query"],
          async read({ query }) {
            if (!String(query ?? "").trim()) throw new IntegrationError("posthog: write the query", { service: "posthog" });
            const res = (await http.post(`${root}${project()}/query/`, { headers, json: { query: { kind: "HogQLQuery", query }, name: "sochen-board signal" } })).data ?? {};
            const rows = res.results ?? [];
            return { value: rows[0]?.[0] ?? null, detail: { rows: rows.length, columns: res.columns ?? null } };
          },
        },
        flag: {
          label: "A feature flag",
          params: ["key"],
          async read({ key }) {
            const res = (await http.get(`${root}${project()}/feature_flags/`, { headers, query: { key, limit: 100 } })).data ?? {};
            const flag = (res.results ?? []).find((f) => f.key === key);
            if (!flag) throw new IntegrationError(`posthog: there is no flag "${key}"`, { service: "posthog" });
            const rollout = (flag.filters?.groups ?? []).map((g) => g.rollout_percentage ?? 100);
            return { value: Boolean(flag.active), detail: { name: flag.name ?? null, rollout } };
          },
        },
      },

      actions: {},
    };
  },
};

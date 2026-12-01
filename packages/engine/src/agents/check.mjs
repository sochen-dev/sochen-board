/**
 * Upkeep for the agent registry: which agents' terms were last read too
 * long ago, and the guide's policy table, written from the registry.
 * `pnpm agents:check` and `pnpm docs:agents` run these.
 */
import { REGISTRY } from "./registry.mjs";

export const TERMS_MAX_DAYS = 90;
const DAY = 86_400_000;

/**
 * Agents with a terms page never reviewed, or reviewed more than
 * `maxDays` before `today` ("YYYY-MM-DD"): `{ id, label, url, reviewed, days }`,
 * `days` null for never.
 */
export function staleTerms({ today = new Date().toISOString().slice(0, 10), maxDays = TERMS_MAX_DAYS, registry = REGISTRY } = {}) {
  const now = Date.parse(`${today}T00:00:00Z`);
  const out = [];
  for (const e of registry) {
    for (const t of e.terms) {
      const days = t.reviewed ? Math.floor((now - Date.parse(`${t.reviewed}T00:00:00Z`)) / DAY) : null;
      if (days === null || days > maxDays) out.push({ id: e.id, label: e.label, url: t.url, reviewed: t.reviewed, days });
    }
  }
  return out;
}

const USE = { any: "May run on its own", interactive: "Only when you drive it" };

function keyCell(e) {
  const p = e.policy;
  if (!p.apiKey) return e.kind === "native" ? "n/a: its API keys are removed" : "n/a: its sign-in is the plan";
  const how = e.detect?.settingsFile ? " (read from its settings)" : e.manualApiKey ? " (you say so)" : "";
  const work = p.enterprise ? `; an enterprise account too` : "";
  return `${USE[p.apiKey]}${how}${work}`;
}

function planCell(e) {
  const p = e.policy;
  if (p.plan === null) return p.billing === "Your own API keys" ? "n/a: use your own API keys" : "n/a: API keys only";
  return USE[p.plan];
}

const billed = (p) => (p.keyBilling && p.keyBilling !== p.billing ? `${p.billing}, or ${p.keyBilling.replace(/^API key/, "an API key")}` : p.billing);

function reviewedCell(e) {
  const dates = e.terms.map((t) => t.reviewed);
  const oldest = dates.includes(null) ? null : dates.sort()[0];
  const first = e.terms[0];
  return first ? `[${oldest ?? "not reviewed"}](${first.url})` : "not reviewed";
}

export const TABLE_START = "<!-- agents:policy-table:start (written by `pnpm docs:agents` from packages/engine/src/agents/registry.mjs) -->";
export const TABLE_END = "<!-- agents:policy-table:end -->";

/** The guide's policy table, one row per agent, from the registry. */
export function policyTable(registry = REGISTRY) {
  const rows = [
    "| Agent | Your own plan login | Signed in with an API key | Billed to | Terms read |",
    "|---|---|---|---|---|",
    ...registry.map((e) => `| ${e.label} | ${planCell(e)} | ${keyCell(e)} | ${billed(e.policy)} | ${reviewedCell(e)} |`),
    "| A command you named yourself | May run on its own; its terms are your responsibility | | Whatever it signs in with | |",
  ];
  return rows.join("\n");
}

/** `text` with the table between the markers replaced; throws when the markers are missing. */
export function withPolicyTable(text, table = policyTable()) {
  const start = text.indexOf(TABLE_START);
  const end = text.indexOf(TABLE_END);
  if (start < 0 || end < start) throw new Error("the policy table markers are missing");
  // Keep the file's own line endings: a Windows checkout may have turned them into CRLF.
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const body = eol === "\n" ? table : table.replace(/\r?\n/g, eol);
  return `${text.slice(0, start + TABLE_START.length)}${eol}${eol}${body}${eol}${eol}${text.slice(end)}`;
}

/**
 * HubSpot CRM, through its REST API at https://api.hubapi.com.
 *
 *   Auth: a private app's access token as `Authorization: Bearer <token>`,
 *   with tickets, crm.objects.deals.read and, to add notes, the matching
 *   write scopes.
 *   https://developers.hubspot.com/docs/apps/legacy-apps/private-apps/overview
 *   Who and which scopes: POST /oauth/v2/private-apps/get/access-token-info
 *   with { tokenKey } returns hubId and scopes (same page).
 *
 *   Tickets and deals: GET /crm/v3/objects/{tickets|deals}?properties=&after=,
 *   paged by paging.next.after; one record with ?associations=notes,deals.
 *   https://developers.hubspot.com/docs/api-reference/crm-tickets-v3/guide
 *   https://developers.hubspot.com/docs/api-reference/crm-deals-v3/guide
 *   Notes: POST /crm/v3/objects/notes/batch/read to read them,
 *   POST /crm/v3/objects/notes to add one, associated with type 228 (note to
 *   ticket) or 214 (note to deal).
 *   https://developers.hubspot.com/docs/api-reference/crm-notes-v3/guide
 *   https://developers.hubspot.com/docs/api-reference/crm-associations-v4/guide
 *
 *   Rate limits: 429 with errorType RATE_LIMIT; private apps get 100 to 190
 *   requests per 10 seconds. http.mjs waits and tries again.
 *   https://developers.hubspot.com/docs/developer-tooling/platform/usage-guidelines
 */
import { IntegrationError } from "../http.mjs";
import { tagOf } from "../message.mjs";

const API = "https://api.hubapi.com";
const KINDS = {
  ticket: { path: "tickets", properties: ["subject", "content", "hs_pipeline_stage", "hs_ticket_priority", "hs_lastmodifieddate"], note: 228, title: (p) => p.subject },
  deal: { path: "deals", properties: ["dealname", "dealstage", "amount", "closedate", "description"], note: 214, title: (p) => p.dealname },
};

/** "ticket/123" → { kind, id }. */
export function parseRef(ref) {
  const m = /^(ticket|deal)\/(\d+)$/.exec(String(ref ?? "").trim());
  if (!m) throw new IntegrationError("hubspot: name the record as ticket/123 or deal/123", { service: "hubspot" });
  return { kind: m[1], id: m[2] };
}

/** Note bodies are HTML; tasks get plain text. */
export const plain = (html) =>
  String(html ?? "")
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const escape = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const footer = (key) => `sochen-board ref ${tagOf(key)}`;

export const hubspot = {
  id: "hubspot",
  label: "HubSpot",
  docs: "https://developers.hubspot.com/docs/api-reference/overview",
  secret: {
    label: "Private app access token",
    hint: "Settings → Integrations → Private apps. Scopes: tickets, crm.objects.deals.read; add the write scopes to post notes.",
  },
  fields: [],
  hosts: () => ["api.hubapi.com"],
  sends: () => [
    "Reads tickets and deals, with their notes, from api.hubapi.com.",
    "Adds a note to a ticket or deal only when a workflow says to, with the fields you tick.",
    "Your token goes only to api.hubapi.com.",
  ],

  create({ token, http, base = API }) {
    const headers = { authorization: `Bearer ${token}` };

    async function list(kind, limit) {
      const spec = KINDS[kind];
      const out = [];
      let after = null;
      do {
        const res = await http.get(`${base}/crm/v3/objects/${spec.path}`, {
          headers,
          query: { limit: Math.min(100, limit), properties: spec.properties.join(","), archived: "false", after },
        });
        out.push(...(res.data?.results ?? []));
        after = res.data?.paging?.next?.after ?? null;
      } while (after && out.length < limit);
      return out.slice(0, limit);
    }

    async function record(kind, id) {
      const spec = KINDS[kind];
      const res = await http.get(`${base}/crm/v3/objects/${spec.path}/${id}`, {
        headers,
        query: { properties: spec.properties.join(","), associations: kind === "ticket" ? "notes,deals" : "notes" },
      });
      return res.data ?? {};
    }

    const ids = (rec, type) => (rec.associations?.[type]?.results ?? []).map((r) => String(r.id));

    async function notes(noteIds) {
      if (!noteIds.length) return [];
      const res = await http.post(`${base}/crm/v3/objects/notes/batch/read`, {
        headers,
        json: { inputs: noteIds.slice(0, 100).map((id) => ({ id })), properties: ["hs_note_body", "hs_timestamp"] },
      });
      return (res.data?.results ?? []).sort((a, b) => String(a.properties?.hs_timestamp).localeCompare(String(b.properties?.hs_timestamp)));
    }

    const source = (kind) => ({
      label: kind === "ticket" ? "Tickets" : "Deals",
      params: [],
      async list({ limit = 50 } = {}) {
        return (await list(kind, limit)).map((r) => ({
          ref: `${kind}/${r.id}`,
          title: KINDS[kind].title(r.properties ?? {}) ?? `${kind} ${r.id}`,
          url: null,
          meta: kind === "ticket"
            ? [r.properties?.hs_ticket_priority, r.properties?.hs_pipeline_stage && `stage ${r.properties.hs_pipeline_stage}`].filter(Boolean)
            : [r.properties?.dealstage, r.properties?.amount && `amount ${r.properties.amount}`].filter(Boolean),
        }));
      },
      async get(ref) {
        const { kind: k, id } = parseRef(ref);
        const rec = await record(k, id);
        const p = rec.properties ?? {};
        const own = await notes(ids(rec, "notes"));
        // A ticket's deals carry notes that explain it too.
        const dealNotes = [];
        for (const deal of ids(rec, "deals").slice(0, 2)) dealNotes.push(...(await notes(ids(await record("deal", deal), "notes"))));
        return {
          service: "HubSpot",
          ref: `${k}/${id}`,
          title: KINDS[k].title(p) ?? `${k} ${id}`,
          url: null,
          links: [],
          meta: k === "ticket" ? [p.hs_ticket_priority, p.hs_pipeline_stage && `stage ${p.hs_pipeline_stage}`].filter(Boolean) : [p.dealstage, p.amount && `amount ${p.amount}`].filter(Boolean),
          body: plain(k === "ticket" ? p.content : p.description),
          notes: [...own, ...dealNotes].map((n) => plain(n.properties?.hs_note_body)).filter((n) => n && !n.includes("sochen-board ref ")),
        };
      },
    });

    return {
      async test() {
        const res = await http.post(`${base}/oauth/v2/private-apps/get/access-token-info`, { headers, json: { tokenKey: token } });
        return { account: res.data?.hubId ? `Account ${res.data.hubId}` : "unknown", scopes: res.data?.scopes ?? null, detail: null };
      },

      sources: { tickets: source("ticket"), deals: source("deal") },

      signals: {},

      actions: {
        note: {
          label: "Add a note to a ticket or deal",
          dedupe: "marker",
          async run({ ref, body }, { key, check = false } = {}) {
            const { kind, id } = parseRef(ref);
            const tag = footer(key);
            if (check) {
              const found = (await notes(ids(await record(kind, id), "notes"))).find((n) => String(n.properties?.hs_note_body ?? "").includes(tag));
              if (found) return { already: true, id: String(found.id) };
            }
            const html = `${escape(body).replace(/\n/g, "<br>")}<br><br>${tag}`;
            const res = await http.post(`${base}/crm/v3/objects/notes`, {
              headers,
              json: {
                properties: { hs_timestamp: new Date().toISOString(), hs_note_body: html },
                associations: [{ to: { id }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: KINDS[kind].note }] }],
              },
            });
            return { id: String(res.data?.id ?? "") };
          },
        },
      },
    };
  },
};

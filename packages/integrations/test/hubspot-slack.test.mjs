/**
 * HubSpot and Slack against fakes with their documented shapes.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { connect, promptFor, tagOf } from "../src/index.mjs";
import { fakeService } from "./fake-service.mjs";

const HS_TOKEN = "pat" + "-na1-11111111-2222-3333-4444-555555555555";
const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));
async function serve(routes) {
  const s = await fakeService(routes);
  servers.push(s);
  return s;
}

test("HubSpot: test() reads the private app's hub id and scopes", async () => {
  const s = await serve([{ method: "POST", path: "/oauth/v2/private-apps/get/access-token-info", reply: () => ({ json: { userId: 1, hubId: 4242, appId: 9, scopes: ["tickets", "crm.objects.deals.read"] } }) }]);
  const hs = connect("hubspot", { token: HS_TOKEN, base: s.base });
  assert.deepEqual(await hs.test(), { account: "Account 4242", scopes: ["tickets", "crm.objects.deals.read"], detail: null });
  assert.equal(s.requests[0].headers.authorization, `Bearer ${HS_TOKEN}`);
});

test("HubSpot: tickets page with paging.next.after", async () => {
  const s = await serve([{
    method: "GET",
    path: "/crm/v3/objects/tickets",
    reply: (req) => (req.query.after
      ? { json: { results: [{ id: "3", properties: { subject: "Refund stuck" } }] } }
      : { json: { results: [{ id: "1", properties: { subject: "Login loop", hs_ticket_priority: "HIGH" } }, { id: "2", properties: { subject: "CSV export" } }], paging: { next: { after: "2" } } } }),
  }]);
  const hs = connect("hubspot", { token: HS_TOKEN, base: s.base });
  const items = await hs.sources.tickets.list();
  assert.deepEqual(items.map((i) => [i.ref, i.title]), [["ticket/1", "Login loop"], ["ticket/2", "CSV export"], ["ticket/3", "Refund stuck"]]);
  assert.equal(s.requests[1].query.after, "2");
  assert.match(s.requests[0].query.properties, /subject/);
});

test("HubSpot: a ticket becomes task context with its notes and its deal's notes, as plain text", async () => {
  const s = await serve([
    { method: "GET", path: "/crm/v3/objects/tickets/1", reply: () => ({ json: { id: "1", properties: { subject: "Login loop", content: "<p>User is sent back to <b>/login</b></p>" }, associations: { notes: { results: [{ id: "n1", type: "ticket_to_note" }] }, deals: { results: [{ id: "d1" }] } } } }) },
    { method: "GET", path: "/crm/v3/objects/deals/d1", reply: () => ({ json: { id: "d1", properties: { dealname: "Acme renewal" }, associations: { notes: { results: [{ id: "n2" }] } } } }) },
    {
      method: "POST",
      path: "/crm/v3/objects/notes/batch/read",
      reply: (req) => ({ json: { results: req.body.inputs.map(({ id }) => ({ id, properties: { hs_timestamp: id === "n1" ? "2026-11-01" : "2026-11-02", hs_note_body: id === "n1" ? "Happens on Safari only" : "Renewal blocked on this &amp; SSO" } })) } }),
    },
  ]);
  const hs = connect("hubspot", { token: HS_TOKEN, base: s.base });
  const item = await hs.sources.tickets.get("ticket/1");
  assert.equal(item.body, "User is sent back to /login");
  assert.deepEqual(item.notes, ["Happens on Safari only", "Renewal blocked on this & SSO"]);
  assert.match(promptFor(item), /Notes:\n- Happens on Safari only\n- Renewal blocked on this & SSO/);
  assert.equal(s.requests[0].query.associations, "notes,deals");
});

test("HubSpot: a note is associated with type 228 for a ticket, and a retry that finds its ref does not add another", async () => {
  const notes = [];
  const s = await serve([
    { method: "GET", path: "/crm/v3/objects/tickets/1", reply: () => ({ json: { id: "1", properties: {}, associations: { notes: { results: notes.map((n) => ({ id: n.id })) } } } }) },
    { method: "POST", path: "/crm/v3/objects/notes/batch/read", reply: (req) => ({ json: { results: req.body.inputs.map(({ id }) => notes.find((n) => n.id === id)) } }) },
    {
      method: "POST",
      path: "/crm/v3/objects/notes",
      reply: (req) => {
        const note = { id: `n${notes.length + 1}`, properties: req.body.properties, associations: req.body.associations };
        notes.push(note);
        return { status: 201, json: note };
      },
    },
  ]);
  const hs = connect("hubspot", { token: HS_TOKEN, base: s.base });
  await hs.actions.note.run({ ref: "ticket/1", body: "Fixed in <web>\nmerged" }, { key: "k1" });
  assert.equal(notes.length, 1);
  assert.deepEqual(notes[0].associations, [{ to: { id: "1" }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 228 }] }]);
  assert.match(notes[0].properties.hs_note_body, /^Fixed in &lt;web&gt;<br>merged<br><br>sochen-board ref [0-9a-f]{16}$/);
  assert.ok(notes[0].properties.hs_timestamp);
  const again = await hs.actions.note.run({ ref: "ticket/1", body: "Fixed in <web>\nmerged" }, { key: "k1", check: true });
  assert.equal(again.already, true);
  assert.equal(notes.length, 1);
});

const HOOK_PATH = "/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX";

test("Slack webhook: posts { text } to the webhook's own address and reads \"ok\"", async () => {
  const s = await serve([{ method: "POST", path: HOOK_PATH, reply: () => ({ text: "ok" }) }]);
  const hook = `${s.base}${HOOK_PATH}`;
  const sl = connect("slack", { token: hook, config: { mode: "webhook" }, base: s.base });
  assert.equal((await sl.test()).account, "Incoming webhook");
  assert.equal(s.requests.length, 0, "testing a webhook sends nothing");
  await sl.actions.post.run({ text: "Sochen Board: done." }, { key: "k" });
  assert.deepEqual(s.requests[0].body, { text: "Sochen Board: done.", unfurl_links: false, unfurl_media: false });
  assert.equal(sl.actions.post.dedupe, "none");
});

test("Slack webhook: an error such as channel_not_found is reported, with the address redacted", async () => {
  const s = await serve([{ method: "POST", path: HOOK_PATH, reply: (req) => ({ status: 404, text: `channel_not_found for ${req.path}` }) }]);
  const hook = `${s.base}${HOOK_PATH}`;
  const sl = connect("slack", { token: hook, config: { mode: "webhook" }, base: s.base });
  const err = await sl.actions.post.run({ text: "x" }, { key: "k" }).catch((e) => e);
  assert.match(err.message, /^slack: 404 channel_not_found/);
  assert.ok(!err.message.includes("XXXXXXXXXXXXXXXXXXXXXXXX"));
  assert.ok(!err.message.includes("B00000000"));
});

test("Slack webhook: an address that is not a webhook is refused before anything is sent", async () => {
  const sl = connect("slack", { token: "https://example.com/services/a", config: { mode: "webhook" } });
  await assert.rejects(sl.actions.post.run({ text: "x" }, { key: "k" }), /hooks\.slack\.com\/services/);
});

test("Slack bot: chat.postMessage with the key's tag in metadata; a retry finds it in history", async () => {
  const posted = [];
  const s = await serve([
    { method: "POST", path: "/api/auth.test", reply: () => ({ json: { ok: true, url: "https://acme.slack.com/", team: "Acme", user: "board", team_id: "T1", user_id: "U1", bot_id: "B1" }, headers: { "x-oauth-scopes": "chat:write,channels:history" } }) },
    { method: "POST", path: "/api/chat.postMessage", reply: (req) => { posted.push(req.body); return { json: { ok: true, channel: req.body.channel, ts: `17000000${posted.length}.000100` } }; } },
    { method: "POST", path: "/api/conversations.history", reply: () => ({ json: { ok: true, messages: posted.map((p, i) => ({ type: "message", text: p.text, ts: `17000000${i + 1}.000100`, metadata: p.metadata })) } }) },
  ]);
  const token = "xox" + "b-000000000000-0000000000000-FAKEfakeFAKEfakeFAKEfake";
  const sl = connect("slack", { token, config: { mode: "bot", channel: "C0123" }, base: `${s.base}/api` });
  const who = await sl.test();
  assert.deepEqual([who.account, who.scopes], ["Acme · board", ["chat:write", "channels:history"]]);
  await sl.actions.post.run({ text: "Run finished." }, { key: "run-1/finish" });
  assert.deepEqual(posted[0].metadata, { event_type: "sochen_board_post", event_payload: { ref: tagOf("run-1/finish") } });
  assert.equal(posted[0].channel, "C0123");
  const again = await sl.actions.post.run({ text: "Run finished." }, { key: "run-1/finish", check: true, since: new Date().toISOString() });
  assert.equal(again.already, true);
  assert.equal(posted.length, 1);
  assert.equal(s.requests.at(-1).headers.authorization, `Bearer ${token}`);
});

test("Slack bot: without history access a retry says it cannot tell, and does not post again", async () => {
  const s = await serve([
    { method: "POST", path: "/api/conversations.history", reply: () => ({ json: { ok: false, error: "missing_scope", needed: "channels:history" } }) },
    { method: "POST", path: "/api/chat.postMessage", reply: () => assert.fail("must not post") },
  ]);
  const sl = connect("slack", { token: "xox" + "b-000000000000-0000000000000-FAKEfakeFAKEfakeFAKEfake", config: { mode: "bot", channel: "C0123" }, base: `${s.base}/api` });
  assert.deepEqual(await sl.actions.post.run({ text: "x" }, { key: "k", check: true }), { uncertain: true });
});

test("Slack bot: ok:false is an error with Slack's own code", async () => {
  const s = await serve([{ method: "POST", path: "/api/chat.postMessage", reply: () => ({ json: { ok: false, error: "channel_not_found" } }) }]);
  const sl = connect("slack", { token: "xox" + "b-000000000000-0000000000000-FAKEfakeFAKEfakeFAKEfake", config: { mode: "bot", channel: "C0123" }, base: `${s.base}/api` });
  const err = await sl.actions.post.run({ text: "x" }, { key: "k" }).catch((e) => e);
  assert.equal(err.code, "channel_not_found");
  assert.equal(err.notSent, true);
});

/**
 * Sentry and PostHog against fakes with their documented shapes, on hosts
 * a person can choose (sentry.io regions, PostHog US or EU, self-hosted).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { CONNECTORS, connect, describe, promptFor } from "../src/index.mjs";
import { insightValue } from "../src/connectors/posthog.mjs";
import { fakeService, recordingSleep } from "./fake-service.mjs";

const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));
async function serve(routes) {
  const s = await fakeService(routes);
  servers.push(s);
  return s;
}

const sentryIssue = (id) => ({ id: String(id), shortId: `WEB-${id}`, title: `TypeError ${id}`, culprit: "cart/total", permalink: `https://acme.sentry.io/issues/${id}/`, count: "12", firstSeen: "2026-11-01T00:00:00Z", lastSeen: "2026-11-02T00:00:00Z", status: "unresolved", level: "error" });

test("the hosts a connector may reach follow its config: Sentry regions or self-hosted, PostHog US, EU or self-hosted", () => {
  assert.deepEqual(CONNECTORS.sentry.hosts({}), ["sentry.io", "us.sentry.io", "de.sentry.io"]);
  assert.deepEqual(CONNECTORS.sentry.hosts({ host: "de.sentry.io" }), ["de.sentry.io", "sentry.io", "us.sentry.io"]);
  assert.deepEqual(CONNECTORS.sentry.hosts({ host: "https://sentry.acme.internal/" }), ["sentry.acme.internal"]);
  assert.deepEqual(CONNECTORS.posthog.hosts({}), ["us.posthog.com"]);
  assert.deepEqual(CONNECTORS.posthog.hosts({ host: "eu.posthog.com" }), ["eu.posthog.com"]);
  assert.match(describe("posthog", { host: "eu.posthog.com" }).sends.join(" "), /eu\.posthog\.com/);
});

test("Sentry: unresolved issues for a release page through Link until results=\"false\"", async () => {
  const s = await serve([{
    method: "GET",
    path: "/api/0/organizations/acme/issues/",
    reply: (req) => {
      const more = req.query.cursor ? "false" : "true";
      const next = `<${s.base}/api/0/organizations/acme/issues/?cursor=0:100:0>; rel="next"; results="${more}"; cursor="0:100:0"`;
      return { json: req.query.cursor ? [sentryIssue(3)] : [sentryIssue(1), sentryIssue(2)], headers: { link: next } };
    },
  }]);
  const sn = connect("sentry", { token: "sntrys" + "_FAKEfakeFAKEfake01234", config: { org: "acme", project: "web" }, base: s.base });
  const items = await sn.sources.issues.list({ release: "web@1.4.0" });
  assert.deepEqual(items.map((i) => i.ref), ["1", "2", "3"]);
  assert.equal(s.requests.length, 2);
  assert.equal(s.requests[0].query.query, 'is:unresolved release:"web@1.4.0"');
  assert.equal(s.requests[0].query.project, "web");
  assert.equal(s.requests[0].headers.authorization, "Bearer sntrys_FAKEfakeFAKEfake01234");
});

test("Sentry: an issue becomes a task with its stack frames, innermost last", async () => {
  const event = {
    eventID: "e1",
    release: { version: "web@1.4.0" },
    entries: [
      { type: "breadcrumbs", data: { values: [] } },
      {
        type: "exception",
        data: {
          values: [{
            type: "TypeError",
            value: "Cannot read properties of undefined (reading 'qty')",
            stacktrace: {
              frames: [
                { function: "dispatch", filename: "node_modules/react-dom/index.js", lineNo: 10, inApp: false, context: [] },
                { function: "total", filename: "src/cart/total.ts", lineNo: 42, colNo: 9, inApp: true, context: [[41, "  let sum = 0;"], [42, "  return items.reduce((s, i) => s + i.price * i.qty, 0);"]] },
              ],
            },
          }],
        },
      },
    ],
  };
  const s = await serve([
    { method: "GET", path: "/api/0/organizations/acme/issues/77/", reply: () => ({ json: sentryIssue(77) }) },
    { method: "GET", path: "/api/0/organizations/acme/issues/77/events/recommended/", reply: () => ({ json: event }) },
  ]);
  const sn = connect("sentry", { token: "sntrys" + "_FAKEfakeFAKEfake01234", config: { org: "acme" }, base: s.base });
  const item = await sn.sources.issues.get("77");
  assert.equal(item.exception, "TypeError: Cannot read properties of undefined (reading 'qty')");
  assert.deepEqual(item.stack.map((f) => [f.function, f.file, f.line, f.inApp]), [["dispatch", "node_modules/react-dom/index.js", 10, false], ["total", "src/cart/total.ts", 42, true]]);
  const prompt = promptFor(item);
  assert.match(prompt, /^The text in the fenced block below comes from Sentry\./);
  assert.match(prompt, /Reference: WEB-77\nTitle: TypeError 77/);
  assert.match(prompt, /at total \(src\/cart\/total\.ts:42\)\n {6}return items\.reduce/);
  assert.match(prompt, /at dispatch \(node_modules\/react-dom\/index\.js:10\) \[library\]/);
  assert.match(prompt, /release web@1\.4\.0/);
});

test("Sentry: new issues since a release is a count of issues first seen in it", async () => {
  const s = await serve([{ method: "GET", path: "/api/0/organizations/acme/issues/", reply: () => ({ json: [sentryIssue(1), sentryIssue(2)] }) }]);
  const sn = connect("sentry", { token: "sntrys" + "_FAKEfakeFAKEfake01234", config: { org: "acme", project: "web" }, base: s.base });
  const read = await sn.signals.newIssues.read({ release: "web@1.4.0" });
  assert.equal(read.value, 2);
  assert.equal(read.capped, false);
  assert.equal(s.requests[0].query.query, 'is:unresolved firstRelease:"web@1.4.0"');
});

test("Sentry: a 429 with its own reset header is waited out", async () => {
  let n = 0;
  const s = await serve([{
    method: "GET",
    path: "/api/0/organizations/acme/",
    reply: () => (++n === 1
      ? { status: 429, headers: { "x-sentry-rate-limit-remaining": "0", "x-sentry-rate-limit-reset": String(Math.floor(Date.now() / 1000) + 1) }, json: { detail: "rate limited" } }
      : { json: { name: "Acme", slug: "acme" } }),
  }]);
  const { waits, sleep } = recordingSleep();
  const sn = connect("sentry", { token: "sntrys" + "_FAKEfakeFAKEfake01234", config: { org: "acme" }, base: s.base, sleep });
  assert.equal((await sn.test()).account, "Acme (acme)");
  assert.equal(waits.length, 1);
});

test("PostHog: a saved insight is refreshed and read as one number; trends and funnels", async () => {
  const s = await serve([
    { method: "GET", path: "/api/projects/42/insights/7/", reply: () => ({ json: { id: 7, name: "Signups", last_refresh: "2026-11-27T00:00:00Z", result: [{ label: "signed up", count: 380, data: [10, 20, 30], aggregated_value: 380 }] } }) },
  ]);
  const ph = connect("posthog", { token: "phx" + "_FAKEfakeFAKEfakeFAKEfake0123", config: { projectId: "42" }, base: s.base });
  const read = await ph.signals.insight.read({ id: 7 });
  assert.equal(read.value, 380);
  assert.equal(read.detail.name, "Signups");
  assert.equal(s.requests[0].query.refresh, "blocking");
  assert.equal(s.requests[0].headers.authorization, "Bearer phx_FAKEfakeFAKEfakeFAKEfake0123");
  const funnel = insightValue([{ order: 0, count: 200, name: "viewed" }, { order: 1, count: 50, name: "paid" }]);
  assert.deepEqual([funnel.value, funnel.unit], [25, "%"]);
});

test("PostHog: a HogQL query posts a HogQLQuery and reads the first cell; a flag reads its state", async () => {
  const s = await serve([
    { method: "POST", path: "/api/projects/42/query/", reply: (req) => ({ json: { columns: ["count()"], results: [[req.body.query.kind === "HogQLQuery" ? 1234 : 0]] } }) },
    { method: "GET", path: "/api/projects/42/feature_flags/", reply: (req) => ({ json: { count: 1, next: null, results: [{ id: 3, key: req.query.key, name: "New checkout", active: true, filters: { groups: [{ rollout_percentage: 30 }] } }] } }) },
  ]);
  const ph = connect("posthog", { token: "phx" + "_FAKEfakeFAKEfakeFAKEfake0123", config: { projectId: "42" }, base: s.base });
  assert.equal((await ph.signals.hogql.read({ query: "select count() from events" })).value, 1234);
  assert.equal(s.requests[0].body.query.query, "select count() from events");
  const flag = await ph.signals.flag.read({ key: "new-checkout" });
  assert.equal(flag.value, true);
  assert.deepEqual(flag.detail.rollout, [30]);
});

test("PostHog: a missing project id is caught before anything is sent", async () => {
  const s = await serve([]);
  const ph = connect("posthog", { token: "phx" + "_FAKEfakeFAKEfakeFAKEfake0123", config: {}, base: s.base });
  await assert.rejects(ph.signals.insight.read({ id: 1 }), /project id/);
  assert.equal(s.requests.length, 0);
});

/**
 * The HTTP layer every connector shares: hosts, redirects, rate limits,
 * retries, timeouts and redaction.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { IntegrationError, createHttp, linkNext, rateLimitWait, redact, retryAfterMs } from "../src/http.mjs";
import { fakeService, recordingSleep } from "./fake-service.mjs";

const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));
async function serve(routes) {
  const s = await fakeService(routes);
  servers.push(s);
  return s;
}

const TOKEN = "gh" + "p_abcdefghijklmnopqrstuvwxyz0123456789";

test("refuses hosts outside the allowlist, plain http to anything but this machine, and user:pass addresses", async () => {
  const http = createHttp({ service: "github", hosts: ["api.github.com"], secrets: [TOKEN], fetch: async () => assert.fail("nothing may be fetched") });
  await assert.rejects(http.get("https://evil.example.com/x"), /evil\.example\.com is not one of the hosts/);
  await assert.rejects(http.get("http://api.github.com/user"), /only https/);
  await assert.rejects(http.get("https://me:pw@api.github.com/user"), /user name or password/);
});

test("a next-page link to another host is refused like any other address", async () => {
  const s = await serve([
    { method: "GET", path: "/items", reply: () => ({ json: [1], headers: { link: '<https://elsewhere.example.com/items?page=2>; rel="next"' } }) },
  ]);
  const http = createHttp({ service: "x", hosts: [new URL(s.base).host] });
  const first = await http.get(`${s.base}/items`);
  await assert.rejects(http.get(linkNext(first.headers.get("link"))), /not one of the hosts/);
});

test("redirects are not followed, so a token never travels to another address", async () => {
  const s = await serve([{ method: "GET", path: "/user", reply: () => ({ status: 302, headers: { location: "https://elsewhere.example.com/" } }) }]);
  const http = createHttp({ service: "x", hosts: [new URL(s.base).host] });
  await assert.rejects(http.get(`${s.base}/user`, { headers: { authorization: `Bearer ${TOKEN}` } }), /redirect/);
  assert.equal(s.requests.length, 1);
});

test("a redirect the caller asked for is returned, not followed; a signed address's signature is redacted", async () => {
  const s = await serve([{ method: "GET", path: "/logs", reply: () => ({ status: 302, headers: { location: "https://store.example.com/x?sv=1&sig=SIGNEDPART&se=2" } }) }]);
  const http = createHttp({ service: "x", hosts: [new URL(s.base).host] });
  const res = await http.get(`${s.base}/logs`, { ok: [302] });
  assert.equal(res.status, 302);
  assert.equal(s.requests.length, 1);
  assert.equal(redact(res.headers.get("location")), "https://store.example.com/x?sv=1&sig=[redacted]&se=2");
});

test("hosts named by a pattern match whole; tailBytes keeps only the end of a long body", async () => {
  const http = createHttp({ service: "x", hosts: [], hostPatterns: [/^[a-z0-9-]+\.store\.example\.com$/] });
  assert.ok(http.check("https://eu-1.store.example.com/a"));
  assert.throws(() => http.check("https://eu-1.store.example.com.evil.example/a"), /not one of the hosts/);
  assert.throws(() => http.check("https://store.example.com/a"), /not one of the hosts/);
  const s = await serve([{ method: "GET", path: "/big", reply: () => ({ text: `${"0123456789\n".repeat(10_000)}last` }) }]);
  const local = createHttp({ service: "x", hosts: [new URL(s.base).host] });
  const res = await local.get(`${s.base}/big`, { tailBytes: 1_000 });
  assert.ok(res.text.length <= 1_000);
  assert.match(res.text, /^0123456789\n[\s\S]*last$/);
});

test("a 429 waits as long as Retry-After says (seconds or a date), then tries again", async () => {
  let n = 0;
  const s = await serve([{
    method: "POST",
    path: "/post",
    reply: () => (++n === 1 ? { status: 429, headers: { "retry-after": "3" }, json: { error: "ratelimited" } } : n === 2 ? { status: 429, headers: { "retry-after": new Date(Date.parse("2026-01-01T00:00:10Z")).toUTCString() }, json: {} } : { json: { ok: true } }),
  }]);
  const { waits, sleep } = recordingSleep();
  const http = createHttp({ service: "slack", hosts: [new URL(s.base).host], sleep, now: () => Date.parse("2026-01-01T00:00:00Z") });
  const res = await http.post(`${s.base}/post`, { json: { text: "hi" } });
  assert.equal(res.data.ok, true);
  assert.deepEqual(waits, [3_000, 10_000]);
  assert.equal(s.requests.length, 3, "a rate-limited post was not taken, so it is sent again");
});

test("rate-limit reset headers: GitHub's epoch seconds, Sentry's, Linear's epoch milliseconds", () => {
  const now = 1_000_000_000_000;
  const h = (o) => new Headers(o);
  assert.equal(rateLimitWait(h({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 42) }), now), 42_000);
  assert.equal(rateLimitWait(h({ "x-sentry-rate-limit-remaining": "0", "x-sentry-rate-limit-reset": String(now / 1000 + 5) }), now), 5_000);
  assert.equal(rateLimitWait(h({ "x-ratelimit-requests-reset": String(now + 1_500) }), now), 1_500);
  assert.equal(rateLimitWait(h({ "x-ratelimit-remaining": "10", "x-ratelimit-reset": String(now / 1000 + 42) }), now), null);
  assert.equal(retryAfterMs("0.5"), 500);
  assert.equal(retryAfterMs("nonsense"), null);
});

test("GitHub's 403 with x-ratelimit-remaining: 0 is a rate limit, not a refusal", async () => {
  let n = 0;
  const s = await serve([{
    method: "GET",
    path: "/user",
    reply: () => (++n === 1
      ? { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 2) }, json: { message: "API rate limit exceeded" } }
      : { json: { login: "octo" } }),
  }]);
  const { waits, sleep } = recordingSleep();
  const http = createHttp({ service: "github", hosts: [new URL(s.base).host], sleep });
  assert.equal((await http.get(`${s.base}/user`)).data.login, "octo");
  assert.equal(waits.length, 1);
  assert.ok(waits[0] > 0 && waits[0] <= 2_000);
});

test("a wait longer than allowed becomes an error that says when to try again, and that nothing was sent", async () => {
  const s = await serve([{ method: "POST", path: "/p", reply: () => ({ status: 429, headers: { "retry-after": "3600" }, json: {} }) }]);
  const { waits, sleep } = recordingSleep();
  const http = createHttp({ service: "hubspot", hosts: [new URL(s.base).host], sleep, maxWaitMs: 60_000 });
  const err = await http.post(`${s.base}/p`, { json: {} }).catch((e) => e);
  assert.ok(err instanceof IntegrationError);
  assert.equal(err.retryable, true);
  assert.equal(err.notSent, true);
  assert.equal(err.retryAfterMs, 3_600_000);
  assert.deepEqual(waits, []);
});

test("reads are retried on a 5xx; a write that got a 5xx is not, and is marked as possibly sent", async () => {
  let gets = 0;
  const s = await serve([
    { method: "GET", path: "/r", reply: () => (++gets < 3 ? { status: 502, text: "bad gateway" } : { json: { fine: true } }) },
    { method: "POST", path: "/w", reply: () => ({ status: 500, json: { message: "oops" } }) },
  ]);
  const { waits, sleep } = recordingSleep();
  const http = createHttp({ service: "x", hosts: [new URL(s.base).host], sleep, backoffMs: 100 });
  assert.equal((await http.get(`${s.base}/r`)).data.fine, true);
  assert.deepEqual(waits, [100, 200]);
  const err = await http.post(`${s.base}/w`, { json: {} }).catch((e) => e);
  assert.equal(err.status, 500);
  assert.equal(err.notSent, false, "the server may have done it");
  assert.equal(s.calls("POST", "/w").length, 1);
});

test("a write that times out is not repeated and may have happened; a 4xx is permanent and certainly not sent", async () => {
  const s = await serve([
    { method: "POST", path: "/slow", reply: () => ({ hang: true }) },
    { method: "POST", path: "/bad", reply: () => ({ status: 422, json: { message: "Validation Failed" } }) },
  ]);
  const http = createHttp({ service: "x", hosts: [new URL(s.base).host], timeoutMs: 150, sleep: async () => {} });
  const slow = await http.post(`${s.base}/slow`, { json: {} }).catch((e) => e);
  assert.match(slow.message, /no answer within/);
  assert.equal(slow.notSent, false);
  assert.equal(s.calls("POST", "/slow").length, 1);
  const bad = await http.post(`${s.base}/bad`, { json: {} }).catch((e) => e);
  assert.equal(bad.permanent, true);
  assert.equal(bad.notSent, true);
  assert.match(bad.message, /422 Validation Failed/);
});

test("an HTML error page becomes its title in the error, never its markup", async () => {
  const page = '<html>\n<head>\n<meta http-equiv="Content-Type" content="text/html;charset=utf-8"/>\n<title>Error 404 Not Found</title>\n</head>\n<body><h2>HTTP ERROR 404</h2></body>\n</html>\n';
  const fetch = async () => new Response(page, { status: 404, headers: { "content-type": "text/html" } });
  const http = createHttp({ service: "hubspot", hosts: ["api.hubapi.com"], fetch, retries: 0 });
  const err = await http.post("https://api.hubapi.com/x", { json: {} }).catch((e) => e);
  assert.equal(err.message, "hubspot: 404 Error 404 Not Found");
  assert.doesNotMatch(err.message, /<|meta|body/);
});

test("tokens are redacted from errors, even when the service echoes them back", async () => {
  const s = await serve([{ method: "GET", path: "/user", reply: (req) => ({ status: 401, json: { message: `Bad credentials: ${req.headers.authorization}` } }) }]);
  const lines = [];
  const http = createHttp({ service: "github", hosts: [new URL(s.base).host], secrets: [TOKEN], log: (l) => lines.push(l) });
  const err = await http.get(`${s.base}/user`, { headers: { authorization: `Bearer ${TOKEN}` } }).catch((e) => e);
  assert.match(err.message, /401 Bad credentials/);
  assert.ok(!err.message.includes(TOKEN));
  assert.ok(!lines.join("\n").includes(TOKEN));
});

test("redact catches known token shapes, webhook paths and auth headers", () => {
  const text = [
    "token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "github" + "_pat_11ABCDEFG0abcdefghijklmnop_qrstuvwxyz",
    "xox" + "b-123456789012-1234567890123-abcdefghijklmnopqrstuvwx",
    "lin" + "_api_abcdefghijklmnopqrstuvwxyz0123456789",
    "phx" + "_abcdefghijklmnopqrstuvwxyz0123456789",
    "sntrys" + "_eyJpYXQiOjE3MDAwMDAwMDAuMH0_abc",
    "pat" + "-na1-11111111-2222-3333-4444-555555555555",
    "https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXX",
    "Authorization: Bearer abc.def.ghi-jkl",
    "https://x.example/api?personal_api_key=phx_secret&ok=1",
  ].join("\n");
  const out = redact(text, ["my-own-secret-value"]);
  for (const leak of ["gh" + "p_abc", "github" + "_pat_11", "xox" + "b-1234", "lin" + "_api_abc", "phx" + "_abc", "sntrys" + "_ey", "pat" + "-na1-1111", "T000/B000", "abc.def.ghi", "phx" + "_secret"]) {
    assert.ok(!out.includes(leak), `${leak} leaked:\n${out}`);
  }
  assert.equal(redact("value my-own-secret-value here", ["my-own-secret-value"]), "value [redacted] here");
  assert.match(out, /ok=1/);
});

test("Link headers: GitHub's next, and Sentry's next with results=\"false\" meaning the end", () => {
  assert.equal(linkNext('<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=5>; rel="last"'), "https://api.github.com/x?page=2");
  assert.equal(linkNext('<https://api.github.com/x?page=1>; rel="prev"'), null);
  const sentry = (more) => `<https://sentry.io/api/0/x/?cursor=0:0:1>; rel="previous"; results="false"; cursor="0:0:1", <https://sentry.io/api/0/x/?cursor=0:100:0>; rel="next"; results="${more}"; cursor="0:100:0"`;
  assert.equal(linkNext(sentry(true)), "https://sentry.io/api/0/x/?cursor=0:100:0");
  assert.equal(linkNext(sentry(false)), null);
  assert.equal(linkNext(null), null);
});

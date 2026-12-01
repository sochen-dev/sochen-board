/**
 * Behind a company proxy: requests to a service go through HTTPS_PROXY
 * (a CONNECT tunnel, so the proxy never sees the token), this machine is
 * never proxied, and the allowlist and timeouts still hold.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHttp } from "../src/http.mjs";
import { proxyEnv, resetEnvProxy, useEnvProxy } from "../src/proxy.mjs";
import { fakeService } from "./fake-service.mjs";

/** A stand-in proxy: records what it is asked, then refuses the tunnel, or holds it open. */
async function fakeProxy({ hang = false } = {}) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    res.writeHead(502).end();
  });
  const sockets = new Set();
  server.on("connect", (req, socket) => {
    seen.push({ method: "CONNECT", url: req.url, headers: req.headers });
    sockets.add(socket);
    if (!hang) socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const close = () => {
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    server.close();
  };
  return { seen, url: `http://127.0.0.1:${server.address().port}`, close };
}

after(resetEnvProxy);

test("the proxy variables are read in either case, and this machine is always left out", () => {
  assert.equal(proxyEnv({}), null);
  assert.equal(proxyEnv({ NO_PROXY: "corp.example" }), null, "NO_PROXY alone is no proxy");
  const env = proxyEnv({ https_proxy: "http://proxy.corp:3128", no_proxy: "corp.example" });
  assert.equal(env.HTTPS_PROXY, "http://proxy.corp:3128");
  assert.deepEqual(env.NO_PROXY.split(","), ["corp.example", "localhost", "127.0.0.1", "::1", "[::1]"]);
  assert.deepEqual(useEnvProxy({ env: {}, node: { setGlobalProxyFromEnv: () => assert.fail("never without a proxy") } }).proxied, false);
  assert.deepEqual(useEnvProxy({ env: { HTTPS_PROXY: "http://p:1" }, node: {} }).proxied, false, "a Node without the call is left alone");
});

test("a service is reached through HTTPS_PROXY by CONNECT; the token never reaches the proxy; this machine goes direct", async () => {
  const proxy = await fakeProxy();
  const service = await fakeService([{ method: "GET", path: "/ok", reply: () => ({ status: 200, json: { ok: true } }) }]);
  const lines = [];
  const http = createHttp({ service: "github", hosts: ["api.github.example", "127.0.0.1"], secrets: ["s3cr3t-token-value"], env: { HTTPS_PROXY: proxy.url, NO_PROXY: "" }, retries: 0, timeoutMs: 3_000, log: (l) => lines.push(l) });
  try {
    await assert.rejects(http.get("https://api.github.example/user", { headers: { authorization: "Bearer s3cr3t-token-value" } }), /github: could not connect/);
    assert.equal(proxy.seen.length, 1);
    assert.equal(proxy.seen[0].method, "CONNECT");
    assert.equal(proxy.seen[0].url, "api.github.example:443");
    assert.ok(!JSON.stringify(proxy.seen).includes("s3cr3t"), "the proxy sees the host, not the request");
    assert.ok(lines.some((l) => /through the proxy in HTTPS_PROXY/.test(l)));
    assert.ok(!lines.join("\n").includes(proxy.url), "the proxy's address, which may hold a password, is not logged");

    // The allowlist is checked before anything is sent, proxy or not.
    await assert.rejects(http.get("https://elsewhere.example/"), /not one of the hosts/);
    assert.equal(proxy.seen.length, 1);

    // This machine (a fake service here, the app's own listeners in the app) is never proxied.
    const res = await http.get(`${service.base}/ok`);
    assert.deepEqual(res.data, { ok: true });
    assert.equal(proxy.seen.length, 1);
  } finally {
    resetEnvProxy();
    proxy.close();
    await service.close();
  }
});

test("through a proxy that never answers, the request still times out", async () => {
  const proxy = await fakeProxy({ hang: true });
  const http = createHttp({ service: "linear", hosts: ["api.linear.example"], env: { HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url }, retries: 0, timeoutMs: 500 });
  try {
    const started = Date.now();
    await assert.rejects(http.get("https://api.linear.example/graphql"), /no answer within/);
    assert.ok(Date.now() - started < 5_000);
    assert.equal(proxy.seen[0]?.method, "CONNECT");
  } finally {
    resetEnvProxy();
    proxy.close();
  }
});

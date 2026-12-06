/**
 * The permission relay refuses a browser's request and a rebinding Host
 * before it looks at the token; an agent's plain request still passes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { startRelay } from "../main/relay.mjs";

const get = (port, headers) =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/api/fleet/nobody/ask/x", headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });

test("the relay refuses a foreign Origin or Host, even with the token", async (t) => {
  const relay = await startRelay({ get: () => null }, "tok");
  t.after(() => relay.server.close());
  const port = relay.server.address().port;
  const token = { "x-sochen-token": "tok" };
  assert.equal(await get(port, token), 404, "an agent's plain request reaches the router");
  assert.equal(await get(port, { ...token, host: `localhost:${port}` }), 404);
  assert.equal(await get(port, { ...token, origin: "https://evil.example" }), 403);
  assert.equal(await get(port, { ...token, host: `evil.example:${port}` }), 403);
});

/**
 * Connecting without a test address reaches each service's own API. The
 * app connects that way; the other tests always pass a fake's address.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "../src/index.mjs";

test("with no base, GitHub, Linear and HubSpot call their own hosts", async () => {
  for (const [id, host] of [["github", "api.github.com"], ["linear", "api.linear.app"], ["hubspot", "api.hubapi.com"]]) {
    const seen = [];
    const fetch = async (url) => {
      seen.push(new URL(url));
      return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401, headers: { "content-type": "application/json" } });
    };
    const c = connect(id, { token: "not-a-real-value", fetch, retries: 0 });
    const err = await c.test().then(() => null, (e) => e);
    assert.ok(err, `${id}: a 401 is an error`);
    assert.doesNotMatch(err.message, /not a valid address/, id);
    assert.equal(seen.length, 1, id);
    assert.equal(seen[0].protocol, "https:", id);
    assert.equal(seen[0].hostname, host, id);
  }
});

/**
 * The Sochen profile kept in the board: read from /me after sign-in, at start, on focus (at most every five
 * minutes) and every half hour; a 403 is not retried; offline keeps the last one; the picture is fetched by the
 * main process under strict limits and stored as a data URL; the name shown follows the toggle.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { displayName } from "../main/me.mjs";
import { createProfile, fetchImage, IMAGE_MAX_BYTES } from "../main/profile.mjs";

const PNG = Buffer.from("iVBORw0KGgo=", "base64");
const image = (body = PNG, type = "image/png", status = 200) => new Response(body, { status, headers: { "content-type": type } });
const redirect = (to, status = 302) => new Response(null, { status, headers: { location: to } });
const me = (extra = {}) => ({ name: "Ana Lima", email: "ana@example.com", image: "https://cdn.example/ana.png", plan: "pro", ...extra });
const fails = (status) => Object.assign(new Error(`Sochen answered ${status}.`), { status });

function world({ fetchMe, fetch = async () => image(), connected = true } = {}) {
  const state = { profile: null, connected, changes: 0, clock: Date.parse("2026-12-01T10:00:00Z"), fetched: [] };
  const p = createProfile({
    fetchMe: fetchMe ?? (async () => me()),
    connected: () => state.connected,
    read: () => state.profile,
    write: async (next) => void (state.profile = next),
    onChange: () => state.changes++,
    fetch: async (url, init) => (state.fetched.push(url), fetch(url, init)),
    now: () => state.clock,
  });
  return { p, state };
}

describe("syncing the profile", () => {
  it("stores name, email, plan and the picture as a data URL, with the time", async () => {
    const { p, state } = world();
    assert.equal(await p.sync(), "ok");
    assert.equal(state.profile.name, "Ana Lima");
    assert.equal(state.profile.email, "ana@example.com");
    assert.equal(state.profile.plan, "pro");
    assert.equal(state.profile.image, `data:image/png;base64,${PNG.toString("base64")}`);
    assert.equal(state.profile.syncedAt, "2026-12-01T10:00:00.000Z");
    // A window gets the picture as data, never its address.
    assert.equal(p.view().profile.image, state.profile.image);
    assert.equal("imageUrl" in p.view().profile, false);
  });

  it("does not fetch the picture again while its address is the same", async () => {
    const { p, state } = world();
    await p.sync();
    await p.sync();
    assert.equal(state.fetched.length, 1);
  });

  it("a 403 (no profile scope) says so, keeps nothing, and is not asked again on focus", async () => {
    let asked = 0;
    const { p, state } = world({ fetchMe: async () => (asked++, Promise.reject(fails(403))) });
    assert.equal(await p.sync(), "not-shared");
    assert.deepEqual(p.view(), { profile: null, notShared: true });
    state.clock += 60 * 60_000;
    p.onFocus();
    assert.equal(asked, 1);
    // A new sign-in clears it, and reads again.
    p.connection(true);
    await p.sync();
    assert.equal(asked, 2);
  });

  it("offline or a server error keeps the last profile", async () => {
    let down = false;
    const { p, state } = world({ fetchMe: async () => (down ? Promise.reject(fails(503)) : me()) });
    await p.sync();
    const kept = { ...state.profile };
    down = true;
    assert.equal(await p.sync(), "offline");
    assert.deepEqual(state.profile, kept);
    assert.equal(p.view().notShared, false);
  });

  it("a failed picture leaves the rest of the profile", async () => {
    const { p, state } = world({ fetch: async () => image(PNG, "text/html") });
    assert.equal(await p.sync(), "ok");
    assert.equal(state.profile.name, "Ana Lima");
    assert.equal(state.profile.image, null);
  });

  it("on focus it reads at most every five minutes", async () => {
    let asked = 0;
    const { p, state } = world({ fetchMe: async () => (asked++, me()) });
    await p.sync();
    state.clock += 2 * 60_000;
    p.onFocus();
    assert.equal(asked, 1);
    state.clock += 4 * 60_000;
    p.onFocus();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(asked, 2);
  });

  it("nothing is read, kept or shown once signed out", async () => {
    const { p, state } = world();
    await p.sync();
    state.connected = false;
    assert.equal(p.view().profile, null);
    assert.equal(await p.sync(), "signed-out");
  });
});

describe("fetching the picture", () => {
  const get = (fetch) => fetchImage("https://cdn.example/a.png", { fetch });

  it("refuses http, and a redirect to http", async () => {
    assert.equal(await fetchImage("http://cdn.example/a.png", { fetch: async () => image() }), null);
    assert.equal(await get(async (url) => (url.startsWith("https://cdn.example/a") ? redirect("http://cdn.example/b.png") : image())), null);
  });

  it("follows up to three redirects, over https", async () => {
    const chain = (n) => async (url) => {
      const step = Number(/\/r(\d)/.exec(url)?.[1] ?? 0);
      return step < n ? redirect(`/r${step + 1}`) : image();
    };
    assert.match(await get(chain(3)), /^data:image\/png;base64,/);
    assert.equal(await get(chain(4)), null);
  });

  it("refuses more than 256 KB, declared or not", async () => {
    const big = Buffer.alloc(IMAGE_MAX_BYTES + 1, 1);
    assert.equal(await get(async () => image(big)), null);
    assert.equal(await get(async () => new Response(PNG, { headers: { "content-type": "image/png", "content-length": String(IMAGE_MAX_BYTES + 1) } })), null);
    assert.match(await get(async () => image(Buffer.alloc(IMAGE_MAX_BYTES, 1))), /^data:/);
  });

  it("takes only png, jpeg and webp", async () => {
    for (const type of ["image/svg+xml", "text/html", "image/gif", ""]) assert.equal(await get(async () => image(PNG, type)), null, type);
    for (const type of ["image/jpeg", "image/webp", "image/png; charset=binary"]) assert.match(await get(async () => image(PNG, type)), /^data:image\//, type);
  });

  it("gives up after the timeout, and on an error status", async () => {
    const slow = (url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    assert.equal(await fetchImage("https://cdn.example/a.png", { fetch: slow, timeoutMs: 20 }), null);
    assert.equal(await get(async () => image(PNG, "image/png", 404)), null);
  });
});

describe("the name shown", () => {
  it("is the Sochen name while signed in, unless turned off, then as before", () => {
    assert.equal(displayName({ displayName: "Ana" }, "Team Ana", "Ana Lima"), "Ana Lima");
    assert.equal(displayName({ displayName: "Ana", useSochenName: true }, null, "Ana Lima"), "Ana Lima");
    assert.equal(displayName({ displayName: "Ana", useSochenName: false }, "Team Ana", "Ana Lima"), "Ana");
    assert.equal(displayName({ displayName: "", useSochenName: false }, "Team Ana", "Ana Lima"), "Team Ana");
    assert.equal(displayName({ displayName: "Ana" }, null, null), "Ana");
    assert.equal(displayName({}, null, "   "), null);
  });
});

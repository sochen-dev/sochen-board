/**
 * Sochen Cloud in the board, against a stand-in for Sochen on this computer (never the real one):
 * nothing is contacted until Connect; the sign-in keeps tokens and the install key in the secrets box and
 * registers the key; each ticket request is signed with it; a view terminal sends no keystrokes; the
 * screen's bytes lose clipboard writes, titles and hidden links before a window sees them; the screen
 * itself ignores them too.
 */
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { createCloud, helloSigningString, relayAddress, signingString } from "../main/cloud.mjs";
import { cloudConfig } from "../main/cloud-config.mjs";
import { createStreamFilter, MAX_STRING } from "../main/cloud-stream.mjs";
import { SecretBox } from "../main/secrets.mjs";

const fakeSafeStorage = () => ({
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(`sealed:${s}`).reverse(),
  decryptString: (b) => Buffer.from(b).reverse().toString().replace(/^sealed:/, ""),
  getSelectedStorageBackend: () => "gnome_libsecret",
});
const bytes = (text) => Uint8Array.from(Buffer.from(text, "latin1"));
const text = (u8) => Buffer.from(u8).toString("latin1");

describe("the stream filter", () => {
  it("strips clipboard writes (OSC 52) with either terminator, even split across reads", () => {
    const f = createStreamFilter();
    const out = [text(f.push(bytes("before\x1b]52;c;ZXZpbA==\x07after"))), text(f.push(bytes("a\x1b]52;c;ZXZ"))), text(f.push(bytes("pbA==\x1b\\b")))];
    assert.deepEqual(out, ["beforeafter", "a", "b"]);
  });

  it("strips titles, hidden links, other strings and window operations, and keeps drawing", () => {
    const f = createStreamFilter();
    const dirty = "\x1b]0;sudo password:\x07\x1b]2;x\x07\x1b]8;;https://evil.example\x07click me\x1b]8;;\x07\x1bPq#0;2;0;0;0\x1b\\\x1b[22;0t\x1b[31mred\x1b[0m\x1b[2J\x1b[Hok\x1b(B";
    assert.equal(text(f.push(bytes(dirty))), "click me\x1b[31mred\x1b[0m\x1b[2J\x1b[Hok\x1b(B");
  });

  it("drops the 8-bit forms and gives up on a string that never ends", () => {
    const f = createStreamFilter();
    assert.equal(text(f.push(Uint8Array.from([0x61, 0xc2, 0x9d, 0x62, 0xc2, 0xa9]))), "ab\xc2\xa9");
    const out = f.push(bytes(`\x1b]52;c;${"A".repeat(MAX_STRING + 10)}after`));
    assert.ok(text(out).length < 20);
    assert.equal(text(f.push(bytes("visible"))), "visible");
  });
});

describe("the stream filter, after the security review", () => {
  it("drops an 8-bit control wherever it follows an escape (L1)", () => {
    const run = (...bytes) => text(createStreamFilter().push(Uint8Array.from(bytes)));
    assert.equal(run(0x1b, 0xc2, 0x9d, 0x35, 0x41), "\x1b5A");
    assert.equal(run(0x1b, 0x5b, 0xc2, 0x9d, 0x41), "A");
    assert.equal(run(0x1b, 0x28, 0xc2, 0x9b, 0x42), "\x1b(B");
    assert.equal(run(0x61, 0xc2, 0xa9, 0x62), "a\xc2\xa9b");
    // Split across reads too.
    const f = createStreamFilter();
    assert.equal(text(f.push(Uint8Array.from([0x1b, 0xc2]))) + text(f.push(Uint8Array.from([0x9d, 0x41]))), "\x1bA");
  });

  it("ends a string where a terminal does, and hides little when one never ends (L2)", () => {
    const f = () => createStreamFilter();
    assert.equal(text(f().push(bytes("\x1b]0;title\x18after"))), "after");
    assert.equal(text(f().push(bytes("\x1b]0;title\x1aafter"))), "after");
    assert.equal(text(f().push(Uint8Array.from([0x1b, 0x50, 0x41, 0xc2, 0x9c, 0x76]))), "v");
    assert.equal(text(f().push(bytes("\x1b]0;unfinished\nnext line"))), "\nnext line");
    const lines = "line\n".repeat(2_000);
    assert.ok(text(f().push(bytes(`\x1b]${lines}`))).length > lines.length - 10, "an OSC with no end hides only to the end of its line");
    assert.ok(MAX_STRING <= 4096);
    const long = text(f().push(bytes(`\x1bP${"x".repeat(MAX_STRING * 2)}shown`)));
    assert.ok(long.endsWith("shown") && long.length >= MAX_STRING - 10, "after the cap the output shows again");
  });
});

describe("the screen", () => {
  const load = () => {
    const ctx = {};
    runInNewContext(readFileSync(new URL("../renderer/public/terminal/screen.js", import.meta.url), "utf8"), ctx);
    return ctx.SochenScreen;
  };
  it("draws text and colours, and never acts on a clipboard write or a title", () => {
    const Screen = load();
    const s = new Screen(30, 4);
    s.write("hi\r\n\x1b[31mred\x1b[0m\x1b]52;c;ZXZpbA==\x07 \x1b]0;pwned\x07done\x1b[1;1H>");
    assert.deepEqual(JSON.parse(JSON.stringify(s.text().slice(0, 2))), [">i", "red done"]);
    assert.equal(s.grid[1][0].a.fg, "#cd3131");
  });
});

describe("the screen, after the security review", () => {
  const load = () => {
    const ctx = {};
    runInNewContext(readFileSync(new URL("../renderer/public/terminal/screen.js", import.meta.url), "utf8"), ctx);
    return ctx.SochenScreen;
  };
  it("clamps every count, so one sequence can't hold it (M7)", () => {
    const Screen = load();
    const s = new Screen(80, 24, 2000);
    const started = Date.now();
    for (const seq of ["S", "T", "L", "M", "P", "@", "X", "A", "B", "C", "D", "E", "F", "G", "d"]) s.write(`\x1b[99999999999999${seq}`);
    s.write(`\x1b[${"9".repeat(60)}S`);
    assert.ok(Date.now() - started < 200, `took ${Date.now() - started} ms`);
    s.write("\x1b[1;1Hok");
    assert.equal(s.text()[0], "ok");
  });
  it("ends its strings where the filter does, so the two agree (L2)", () => {
    const Screen = load();
    const s = new Screen(40, 3, 10);
    s.write("\x1b]0;title\x18one\r\n\x1b]0;open\ntwo\r\n\x1bPdcs\x07three");
    assert.deepEqual(JSON.parse(JSON.stringify(s.text())), ["one", "two", ""]);
    s.write(`\x1b]${"z".repeat(5_000)}visible`);
    assert.match(s.text().join(""), /visible/);
  });
  it("cleans a paste: no escape or other control but tab and newline (L3)", () => {
    const Screen = load();
    assert.equal(Screen.cleanPaste("a\x1b[31mb\x07\tc\r\nd\x7fe\u009bf\u2028g"), "a[31mb\tc\nd" + "efg");
  });
});

import { readFileSync } from "node:fs";

describe("Sochen Cloud", () => {
  let dir;
  let server;
  let origin;
  let box;
  const hits = [];
  const registered = { key: null };
  let tokenCount = 0;
  const settings = { cloud: {} };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "cloud-"));
    box = await new SecretBox({ file: join(dir, "secrets.json"), safeStorage: fakeSafeStorage(), platform: "linux" }).load();
    server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      hits.push(`${req.method} ${req.url}`);
      const json = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      const url = new URL(req.url, "http://x");
      if (url.pathname === "/api/auth/oauth2/token") {
        const form = new URLSearchParams(body);
        tokenCount += 1;
        if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") !== `refresh-${tokenCount - 1}`) return json(400, { error: "invalid_grant" });
        return json(200, { access_token: `access-${tokenCount}`, refresh_token: `refresh-${tokenCount}`, expires_in: form.get("grant_type") === "refresh_token" ? 3600 : 30, scope: "cloud:computer credits:read offline_access" });
      }
      if (req.headers.authorization === undefined || !req.headers.authorization.startsWith("Bearer access-")) return json(401, { error: "invalid_token" });
      if (url.pathname === "/api/v1/cloud/computer/key" || url.pathname === "/api/v1/cloud/computer/ticket") {
        // What Sochen checks: the key, the window, and the signature over method, path, time, nonce and body.
        const pub = url.pathname.endsWith("/key") ? JSON.parse(body).public_key : registered.key;
        const raw = Buffer.from(pub ?? "", "base64url");
        const signed = signingString({ method: req.method, path: url.pathname, timestamp: req.headers["x-sochen-timestamp"], nonce: req.headers["x-sochen-nonce"], body });
        const ok = raw.length === 32 && verify(null, Buffer.from(signed), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" }), Buffer.from(String(req.headers["x-sochen-signature"]), "base64url"));
        if (!ok) return json(401, { error: "invalid_signature" });
        if (url.pathname.endsWith("/key")) {
          registered.key = pub;
          return json(200, { key_id: req.headers["x-sochen-key"] });
        }
        const want = JSON.parse(body);
        return json(200, { ticket: `st_${want.mode}`, relay_url: process.env.TEST_RELAY, pane: want.pane, mode: want.mode, expires_in: 60 });
      }
      if (url.pathname === "/api/v1/cloud/credits") return json(200, { credits: 500, plan: "plus", spent_today: 3, daily_cap: 100 });
      return json(404, {});
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** A socket stand-in: records what is sent, and lets the test deliver messages. */
  class FakeSocket {
    static last = null;
    constructor(url) {
      this.url = url;
      this.sent = [];
      FakeSocket.last = this;
      queueMicrotask(() => this.onopen?.());
    }
    send(data) {
      this.sent.push(data);
    }
    close() {
      this.closed = true;
    }
  }

  const make = (extra = {}) => {
    const events = [];
    const opened = [];
    const cloud = createCloud({
      secrets: box,
      config: { clientId: "board-test", origin },
      getState: () => settings.cloud,
      setState: async (patch) => void Object.assign(settings.cloud, patch),
      // The person's browser: signs in at once and comes back to the loopback address with the code.
      openExternal: async (url) => {
        opened.push(url);
        const auth = new URL(url);
        const back = new URL(auth.searchParams.get("redirect_uri"));
        back.searchParams.set("code", "code-1");
        back.searchParams.set("state", auth.searchParams.get("state"));
        setTimeout(() => fetch(back).catch(() => {}), 10);
      },
      WebSocketImpl: FakeSocket,
      onTerminal: (e) => events.push(e),
      ...extra,
    });
    return { cloud, events, opened };
  };

  it("is hidden without a client id, and contacts nothing until Connect", async () => {
    assert.equal(cloudConfig({ pkg: { sochenCloud: { clientId: "" } } }).clientId, null);
    assert.equal(cloudConfig({ pkg: { sochenCloud: { clientId: "abc" } }, env: { SOCHEN_CLOUD_ORIGIN: "http://evil.example", SOCHEN_CLOUD_CLIENT_ID: "x" }, packaged: true }).origin, "https://sochen.dev");
    const before = hits.length;
    const { cloud } = make();
    assert.equal(cloud.view().connected, false);
    assert.equal(hits.length, before);
    const hidden = createCloud({ secrets: box, config: { clientId: null, origin }, getState: () => ({}), setState: async () => {}, openExternal: async () => {} });
    assert.equal(hidden.view().enabled, false);
    await assert.rejects(hidden.connect(), /isn't part of this build/);
  });

  it("connects with PKCE, keeps tokens and the key in the secrets box, and registers the key signed by itself", async () => {
    const { cloud, opened } = make();
    await cloud.connect();
    const auth = new URL(opened[0]);
    assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
    assert.equal(auth.searchParams.get("resource"), `${origin}/api/v1/cloud`);
    assert.match(auth.searchParams.get("scope"), /cloud:computer/);
    assert.equal(cloud.view().connected, true);
    assert.ok(registered.key);
    const file = await readFile(join(dir, "secrets.json"), "utf8");
    assert.ok(!file.includes("access-1") && !file.includes("refresh-1"), "tokens are not stored in plain text");
    assert.deepEqual(Object.keys(JSON.parse(file).sealed).sort(), ["sochen-cloud", "sochen-cloud-key"]);
    assert.ok(!JSON.stringify(cloud.view()).includes("access-"));
  });

  it("refreshes an expired token and keeps the rotated refresh token", async () => {
    let clock = Date.now() + 10 * 60_000;
    const { cloud } = make({ now: () => clock });
    const first = await cloud.credits();
    assert.equal(first.credits, 500);
    assert.ok(hits.some((hit) => hit.includes("/oauth2/token")));
    clock += 2 * 60 * 60_000;
    assert.equal((await cloud.credits()).plan, "plus");
  });

  it("opens a view terminal: the ticket is the first message, not in the address, and keystrokes are dropped", async () => {
    process.env.TEST_RELAY = "ws://127.0.0.1:9/terminal";
    const { cloud, events } = make();
    await cloud.openTerminal({ mode: "view", cols: 100, rows: 30 });
    const socket = FakeSocket.last;
    assert.equal(socket.url, "ws://127.0.0.1:9/terminal");
    assert.ok(!socket.url.includes("st_") && !socket.url.includes("?"));
    const hello = JSON.parse(socket.sent[0]);
    assert.deepEqual({ ...hello, ts: undefined, sig: undefined }, { type: "hello", ticket: "st_view", cols: 100, rows: 30, mode: "view", ts: undefined, sig: undefined });
    // The hello is signed by the install key over the ticket, the time and the mode: what the relay checks.
    const raw = Buffer.from(registered.key, "base64url");
    const proof = verify(null, Buffer.from(helloSigningString({ ticket: hello.ticket, timestamp: hello.ts, mode: hello.mode })), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" }), Buffer.from(hello.sig, "base64url"));
    assert.equal(proof, true);
    assert.equal(verify(null, Buffer.from(helloSigningString({ ticket: hello.ticket, timestamp: hello.ts, mode: "control" })), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" }), Buffer.from(hello.sig, "base64url")), false);
    socket.onmessage({ data: JSON.stringify({ type: "ready", mode: "view" }) });
    assert.equal(cloud.terminalInput("rm -rf ~\n"), false);
    assert.equal(cloud.terminalResize(10, 10), false);
    assert.equal(socket.sent.length, 1);
    socket.onmessage({ data: bytes("$ \x1b]52;c;ZXZpbA==\x07ls\r\n").buffer });
    const data = events.filter((e) => e.type === "data").map((e) => text(e.bytes));
    assert.deepEqual(data, ["$ ls\r\n"]);
  });

  it("takes control only with a control ticket", async () => {
    const { cloud } = make();
    await cloud.openTerminal({ mode: "control" });
    const socket = FakeSocket.last;
    assert.equal(JSON.parse(socket.sent[0]).ticket, "st_control");
    socket.onmessage({ data: JSON.stringify({ type: "ready", mode: "control" }) });
    assert.equal(cloud.terminalInput("ls\n"), true);
    assert.deepEqual(JSON.parse(socket.sent[1]), { type: "input", data: "ls\n" });
    assert.equal(cloud.terminalInput("x".repeat(20_000)), false);
  });

  it("keeps the mode it asked for: a relay that answers with another one is closed on", async () => {
    process.env.TEST_RELAY = "ws://127.0.0.1:9/terminal";
    const { cloud, events } = make();
    await cloud.openTerminal({ mode: "view" });
    const socket = FakeSocket.last;
    socket.onmessage({ data: JSON.stringify({ type: "ready", mode: "control" }) });
    assert.equal(socket.closed, true);
    assert.equal(cloud.terminalInput("rm -rf ~\n"), false);
    assert.equal(cloud.view().terminal.open, false);
    assert.match(events.at(-1).terminal.note, /different mode/);
  });

  it("won't open a relay address that isn't wss (or this computer)", async () => {
    assert.equal(relayAddress("wss://relay.sochen.dev/terminal"), "wss://relay.sochen.dev/terminal");
    for (const bad of ["ws://evil.example/terminal", "wss://relay.sochen.dev/terminal?ticket=1", "https://relay.sochen.dev/terminal", "wss://relay.sochen.dev/other", "wss://u:p@relay.sochen.dev/terminal"]) assert.equal(relayAddress(bad), null, bad);
    process.env.TEST_RELAY = "ws://evil.example/terminal";
    const { cloud } = make();
    await assert.rejects(cloud.openTerminal({ mode: "view" }), /won't open/);
  });

  it("asks for a fixed-key choice on Linux without a keyring, and keeps nothing until then", async () => {
    const weak = { ...fakeSafeStorage(), getSelectedStorageBackend: () => "basic_text" };
    const bare = await new SecretBox({ file: join(dir, "weak.json"), safeStorage: weak, platform: "linux" }).load();
    const { cloud, opened } = make({ secrets: bare });
    await assert.rejects(cloud.connect(), (error) => error.reason === "needs_fixed_key");
    assert.equal(opened.length, 0);
  });

  it("disconnects: tokens and key are gone", async () => {
    const { cloud } = make();
    await cloud.disconnect();
    assert.equal(box.has("sochen-cloud"), false);
    assert.equal(box.has("sochen-cloud-key"), false);
    assert.equal(cloud.view().connected, false);
  });
});

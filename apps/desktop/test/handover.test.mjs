/**
 * Tab handover (main/handover.mjs) driven with a fake Electron and a fake page. This proves what the main process does:
 * who may hold a handover, what the grant is bound to, what asks the person, what is refused, and what is cleared at the
 * end. What needs a real window (the document-start script's order, the check inside the input event, Esc and the global
 * chord, /proc and core dumps) is not covered here; see the report that came with this change.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { AGENT_BROWSER_DEFAULTS } from "../main/agent-browser-policy.mjs";
import { DISARM, HANDOVER_STATE, PEEK, SIGN_OUT_LINKS, SNAPSHOT } from "../main/agent-browser-page.mjs";
import { OK, build, text, tool } from "./support/handover-world.mjs";
import { HANDOVER_TOOL_NAMES } from "../main/handover-policy.mjs";
import { HANDOVER_TOOLS as DRIVER_TOOLS } from "../../../packages/engine/src/drivers/claude.mjs";

test("the tools the driver pre-approves are exactly the tools the board offers", () => {
  assert.deepEqual([...DRIVER_TOOLS].sort(), [...HANDOVER_TOOL_NAMES].sort());
});

test("a handover is Linux only: another system gets one sentence and nothing is made", async () => {
  const t = build({ platform: "win32" });
  await assert.rejects(t.hv.start({ taskId: "T", url: "https://app.test/" }, t.assertProof), /^Error: Not on this system yet$/);
  assert.equal(t.made.length, 0);
  assert.equal(t.hv.view().refusal, "Not on this system yet");
});

test("only a Claude task the person started, in ask or read-only, with Yama on, may be handed a tab", async () => {
  for (const facts of [{ by: "queue" }, { by: "schedule" }, { agent: "codex" }, { agent: "acp" }, { permission: "edits" }]) {
    const t = build({ facts });
    await assert.rejects(t.hv.start({ taskId: "T", url: "https://app.test/" }, t.assertProof), undefined, JSON.stringify(facts));
    assert.equal(t.made.length, 0);
  }
  const noYama = build();
  noYama.state.ptrace = 0;
  await assert.rejects(noYama.hv.start({ taskId: "T", url: "https://app.test/" }, noYama.assertProof), /ptrace_scope/);
  const ro = build({ facts: { permission: "read-only" } });
  assert.ok(await ro.started());
});

test("starting needs a registered key and an assertion from it: a typed confirmation or a wrong key is refused", async () => {
  const t = build();
  await assert.rejects(t.hv.start({ taskId: "T", url: "https://app.test/" }, { kind: "typed", text: "hand over" }), /passkey or security key/);
  await assert.rejects(t.hv.start({ taskId: "T", url: "https://app.test/" }, { kind: "assert", bad: true }), /did not match/);
  t.state.keys = 0;
  await assert.rejects(t.hv.start({ taskId: "T", url: "https://app.test/" }, t.assertProof), /Register a passkey/);
  assert.equal(t.made.length, 0);
  const ok = build();
  await ok.started();
  assert.match(ok.purposes[0], /^handover:start:T:https:\/\/app\.test\/$/);
});

test("a site that is off, a plain http address and a sign-in-less consent address cannot be started", async () => {
  const t = build();
  for (const url of ["https://x.com/", "https://www.linkedin.com/feed", "http://app.test/", "https://app.test/oauth/authorize?client_id=1", "https://user:pw@app.test/", "not a url"]) {
    await assert.rejects(t.hv.start({ taskId: "T", url }, t.assertProof), undefined, url);
  }
  assert.equal(t.made.length, 0);
});

test("a started handover is a fresh in-memory session that is never reused, and its tools are dead until armed", async () => {
  const t = build();
  const h = await t.started();
  assert.equal(h.state, "signin");
  const name = t.partitions.at(-1);
  assert.match(name, /^sochen-handover-[0-9a-f]{32}$/);
  assert.ok(!name.startsWith("persist:"));
  assert.notEqual(t.made[0].session, t.sessions.kindOf ? undefined : null);
  const r = await tool(t, "handover_read", { tabId: h.tabId });
  assert.ok(r.isError);
  assert.match(text(r), /not armed|Nothing is available/);
  const status = await tool(t, "handover_status");
  assert.match(text(status), /No handover tool works until the person arms the tab/);
  // The tab is not one of the task's own: browser_tabs does not list it, and the browser tools cannot reach it.
  t.ab.grant("T", "s1");
  assert.match(text(await tool(t, "browser_tabs")), /0 tab/);
  assert.ok((await tool(t, "browser_read", { tabId: h.tabId })).isError);
  // Ending it and starting again gives another name, and the first one's data went.
  await t.hv.act({ action: "stop", id: h.id });
  assert.equal(t.sessionObjs.get(name).wiped, 1);
  const h2 = await t.started();
  assert.notEqual(t.partitions.at(-1), name);
  assert.notEqual(h2.id, h.id);
});

test("arming asks for the key bound to the exact site, clears every other site's cookies and storage, and marks the task", async () => {
  const t = build();
  const h = await t.started();
  t.page.state = { ...t.page.state, url: "https://app.test/inbox" };
  await t.hv.armDescribe(h.id);
  // Nothing was seen from another site yet: add one the way a sign-in redirect would have.
  t.hv.of("T").seen.add("https://sso.other.test");
  const v = await t.hv.arm(h.id, t.assertProof);
  assert.equal(v.handover.state, "armed");
  assert.match(t.purposes.at(-1), new RegExp(`^handover:arm:${h.id}:https://app\\.test:1$`));
  assert.deepEqual(t.removed, ["https://other.test/|t"]);
  assert.deepEqual(t.cleared, ["https://sso.other.test"]);
  assert.deepEqual(t.marks, [["T", "handover"]]);
  assert.equal(t.hv.view().live[0].origin, "https://app.test");
});

test("a typed confirmation cannot arm, and arming is refused with no connection or with two", async () => {
  const t = build();
  const h = await t.started();
  await assert.rejects(t.hv.arm(h.id, { kind: "typed" }), /passkey or security key/);
  t.state.sids = [];
  await assert.rejects(t.hv.arm(h.id, t.assertProof), /not connected/);
  t.state.sids = ["s1", "s2"];
  await assert.rejects(t.hv.arm(h.id, t.assertProof), /More than one connection/);
  assert.equal(t.marks.length, 0);
});

test("arming is refused on a sign-in page, a page with a password field, and an account page", async () => {
  for (const state of [{ url: "https://app.test/login" }, { passwordField: true }, { url: "https://app.test/settings/security" }]) {
    const t = build();
    const h = await t.started();
    t.page.state = { ...t.page.state, ...state };
    await assert.rejects(t.hv.arm(h.id, t.assertProof), undefined, JSON.stringify(state));
    assert.equal(t.marks.length, 0);
  }
});

test("a bearer token alone opens nothing: the grant is bound to the MCP session that was armed", async () => {
  const t = build();
  await t.armed();
  const ok = await tool(t, "handover_read", { tabId: t.hv.of("T").tab.id });
  assert.ok(!ok.isError, text(ok));
  // Same task, same bearer token, another connection: nothing.
  const other = await tool(t, "handover_read", { tabId: t.hv.of("T").tab.id }, "s2");
  assert.ok(other.isError);
  assert.match(text(other), /does not hold the handed-over tab/);
  assert.doesNotMatch(text(other), /Hello/);
});

test("a call must name the handed-over tab, and another number is refused", async () => {
  const t = build();
  await t.armed();
  const bad = await tool(t, "handover_read", { tabId: 9999 });
  assert.ok(bad.isError);
  assert.match(text(bad), /not the handed-over tab/);
  assert.ok((await tool(t, "handover_read", {})).isError);
});

test("a read hands back fenced text, counts it, and is recorded with who approved it", async () => {
  const t = build();
  await t.armed();
  const r = await tool(t, "handover_read", { tabId: t.hv.of("T").tab.id });
  assert.match(text(r), /Hello/);
  const rec = t.hv.record("T");
  assert.equal(rec.reads, 1);
  assert.match(rec.vendor, /went on to/);
  assert.ok(t.records.some((e) => e.handover && e.op === "read" && e.approvedBy === "free"));
});

test("Stop while a read runs: the read returns nothing", async () => {
  const t = build();
  const h = await t.armed();
  const hvx = t.hv.of("T");
  t.page.onSnapshot = () => void t.hv.act({ action: "stop", id: h.id });
  const r = await tool(t, "handover_read", { tabId: hvx.tab.id });
  assert.ok(r.isError);
  assert.doesNotMatch(text(r), /Hello/);
  // And every later call refuses.
  assert.ok((await tool(t, "handover_read", { tabId: 1 })).isError);
});

test("a click asks in Needs you with a board-drawn prompt, a no sends nothing, a yes sends one click", async () => {
  const t = build();
  await t.armed();
  const id = t.hv.of("T").tab.id;
  await tool(t, "handover_read", { tabId: id });
  const no = tool(t, "handover_click", { tabId: id, ref: 0 });
  const f = await t.answer(false);
  assert.ok(f.handover && f.kind === "hv-act");
  assert.match(f.command, /Site: app\.test/);
  assert.match(f.command, /Element: button "Archive"/);
  assert.ok((await no).isError);
  assert.equal(t.made.at(-1).sent.length, 0);
  const yes = tool(t, "handover_click", { tabId: id, ref: 0 });
  await t.answer(true);
  const r = await yes;
  assert.ok(!r.isError, text(r));
  assert.equal(t.made.at(-1).sent.length, 3);
  assert.ok(t.records.some((e) => e.handover && e.op === "click" && e.ok && /Needs you/.test(e.approvedBy)));
});

test("a yes that comes before a person could have read the question is ignored", async () => {
  const t = build();
  await t.armed();
  const id = t.hv.of("T").tab.id;
  await tool(t, "handover_read", { tabId: id });
  const p = tool(t, "handover_click", { tabId: id, ref: 0 });
  await t.answer(true, { advance: 100 });
  assert.equal(t.ab.pending().length, 1, "still waiting");
  await t.answer(true, { advance: 2000 });
  assert.ok(!(await p).isError);
});

test("the click is refused when the element changed while the person was reading the prompt", async () => {
  const t = build();
  await t.armed();
  const id = t.hv.of("T").tab.id;
  await tool(t, "handover_read", { tabId: id });
  const p = tool(t, "handover_click", { tabId: id, ref: 0 });
  for (let i = 0; i < 100 && !t.ab.pending().length; i++) await new Promise((r) => setTimeout(r, 5));
  t.page.locate = { ...t.page.locate, name: "Delete everything" };
  await t.answer(true);
  const r = await p;
  assert.ok(r.isError);
  assert.match(text(r), /changed while the person was answering/);
  assert.equal(t.made.at(-1).sent.length, 0);
});

test("the in-event check refusing the click means nothing was done and it says so", async () => {
  const t = build();
  await t.armed();
  const id = t.hv.of("T").tab.id;
  await tool(t, "handover_read", { tabId: id });
  t.page.violation = "the element moved";
  const p = tool(t, "handover_click", { tabId: id, ref: 0 });
  await t.answer(true);
  const r = await p;
  assert.ok(r.isError);
  assert.match(text(r), /Nothing was done/);
});

test("typed text is shown exactly, one line only, and Enter is its own request", async () => {
  const t = build();
  await t.armed();
  const id = t.hv.of("T").tab.id;
  await tool(t, "handover_read", { tabId: id });
  t.page.locate = { ...t.page.locate, name: "Note", role: "textbox", tag: "input" };
  assert.ok((await tool(t, "handover_type", { tabId: id, ref: 1, text: "a\nb" })).isError);
  const p = tool(t, "handover_type", { tabId: id, ref: 1, text: "hello‮evil" });
  const f = await t.answer(true);
  assert.match(f.command, /Text, exactly \(10 characters\)/);
  assert.doesNotMatch(f.command, /‮/);
  assert.ok(!(await p).isError);
  const e = tool(t, "handover_enter", { tabId: id, ref: 1 });
  const g = await t.answer(false);
  assert.match(g.command, /Presses the Enter key/);
  assert.ok((await e).isError);
});

test("masked, code and card fields and file inputs are refused as targets and never asked about", async () => {
  const t = build();
  await t.armed();
  const id = t.hv.of("T").tab.id;
  await tool(t, "handover_read", { tabId: id });
  for (const locate of [{ masked: true, name: "Password" }, { type: "file", name: "Upload" }, { name: "Authorize app" }]) {
    t.page.locate = { ...t.page.locate, ...locate };
    const r = await tool(t, "handover_click", { tabId: id, ref: 0 });
    assert.ok(r.isError, JSON.stringify(locate));
    assert.equal(t.ab.pending().length, 0);
  }
});

test("a navigation to another site is refused, and an address with a query is shown in full to the person", async () => {
  const t = build();
  await t.armed();
  const id = t.hv.of("T").tab.id;
  assert.match(text(await tool(t, "handover_navigate", { tabId: id, url: "https://evil.test/" })), /Only addresses on app\.test/);
  const p = tool(t, "handover_navigate", { tabId: id, url: "https://app.test/search?q=secret#frag" });
  const f = await t.answer(false);
  assert.match(f.command, /search\?q=secret#frag/);
  assert.ok(f.flags.length >= 2);
  assert.ok((await p).isError);
  assert.ok((await tool(t, "handover_navigate", { tabId: id, url: "https://app.test/oauth/authorize" })).isError);
});

test("three denials in a row pause the handover, and a paused handover answers nothing", async () => {
  const t = build();
  await t.armed();
  const id = t.hv.of("T").tab.id;
  await tool(t, "handover_read", { tabId: id });
  for (let i = 0; i < 3; i++) {
    const p = tool(t, "handover_click", { tabId: id, ref: 0 });
    await t.answer(false);
    await p;
  }
  assert.equal(t.hv.of("T").state, "paused");
  const r = await tool(t, "handover_read", { tabId: id });
  assert.ok(r.isError);
  assert.match(text(r), /paused/);
  assert.equal(t.ab.pending().length, 0);
});

test("a password field or a sign-in address in the tab pauses the handover at the next call", async () => {
  const t = build();
  await t.armed();
  const id = t.hv.of("T").tab.id;
  t.page.state = { ...t.page.state, passwordField: true };
  const r = await tool(t, "handover_read", { tabId: id });
  assert.ok(r.isError);
  assert.equal(t.hv.of("T").state, "paused");
  assert.doesNotMatch(text(r), /Hello/);
});

test("an account, billing or consent page is never read", async () => {
  const t = build();
  await t.armed();
  const id = t.hv.of("T").tab.id;
  t.page.state = { ...t.page.state, url: "https://app.test/settings/billing" };
  const r = await tool(t, "handover_read", { tabId: id });
  assert.ok(r.isError);
  assert.doesNotMatch(text(r), /Hello/);
});

test("the tab leaving the handed-over site refuses everything until it is back", async () => {
  const t = build();
  await t.armed();
  const id = t.hv.of("T").tab.id;
  t.page.state = { ...t.page.state, url: "https://other.test/" };
  const r = await tool(t, "handover_read", { tabId: id });
  assert.ok(r.isError);
  assert.match(text(r), /not on app\.test/);
});

test("30 minutes ends it, 5 minutes without the person pauses it, and the person's answer counts as being there", async () => {
  const t = build();
  await t.armed();
  const id = t.hv.of("T").tab.id;
  t.clock.t += 5 * 60_000 + 1;
  const r = await tool(t, "handover_read", { tabId: id });
  assert.ok(r.isError);
  assert.equal(t.hv.of("T").state, "paused");
  const capped = build();
  const h = await capped.armed();
  const hvx = capped.hv.of("T");
  for (let i = 0; i < 8; i++) {
    capped.clock.t += 4 * 60_000;
    hvx.lastPerson = capped.clock.t;
  }
  const c = await tool(capped, "handover_read", { tabId: hvx.tab.id });
  assert.ok(c.isError);
  assert.match(text(c), /time for this handover is up/);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(h);
});

test("no reads while the window is hidden or the screen is locked", async () => {
  const t = build();
  await t.armed();
  const id = t.hv.of("T").tab.id;
  t.state.presence = { ok: false, why: "the window is hidden" };
  const r = await tool(t, "handover_read", { tabId: id });
  assert.ok(r.isError);
  assert.doesNotMatch(text(r), /Hello/);
  t.state.presence = { ok: true };
  assert.ok(!(await tool(t, "handover_read", { tabId: id })).isError);
});

test("while the person is using the tab, the agent's calls wait", async () => {
  const t = build();
  await t.armed();
  const hvx = t.hv.of("T");
  t.hv.personInput(hvx, { type: "keyDown", key: "a" });
  const r = await tool(t, "handover_read", { tabId: hvx.tab.id });
  assert.ok(r.isError);
  assert.match(text(r), /using the tab/);
});

test("Esc in the tab is Stop, but only while armed", async () => {
  const t = build();
  const h = await t.started();
  const hvx = t.hv.of("T");
  assert.equal(t.hv.personInput(hvx, { type: "keyDown", key: "Escape" }), null);
  await t.hv.arm(h.id, t.assertProof);
  assert.equal(t.hv.personInput(hvx, { type: "keyDown", key: "Escape" }), "stop");
});

test("another connection trying to start for the task pauses the handover and is refused; the agent's own connection is kept and is the only one that can be armed again", async () => {
  const t = build();
  const h = await t.armed();
  assert.equal(t.hv.holds("T"), true);
  assert.equal(t.hv.boundSid("T"), "s1");
  assert.equal(t.hv.connectionRefused("T"), true);
  assert.equal(t.hv.of("T").state, "paused");
  assert.ok((await tool(t, "handover_read", { tabId: t.hv.of("T").tab.id })).isError);
  await t.hv.arm(h.id, t.assertProof);
  assert.ok(!(await tool(t, "handover_read", { tabId: t.hv.of("T").tab.id })).isError);
  assert.ok((await tool(t, "handover_read", { tabId: t.hv.of("T").tab.id }, "s2")).isError, "another connection's session is not the grant");
});

test("the task ending closes the tab and clears the session; the record stays", async () => {
  const t = build();
  await t.armed();
  const hvx = t.hv.of("T");
  const ses = hvx.ses;
  const contents = t.made.at(-1);
  await t.hv.endTask("T");
  assert.ok(contents.closed);
  assert.equal(ses.wiped, 1);
  assert.equal(t.hv.of("T"), null);
  assert.ok(t.hv.record("T").entries.some((e) => e.op === "end"));
});

test("taking the tab back offers the site's own sign-out, and says what to do when there is none", async () => {
  const t = build();
  const h = await t.armed();
  await t.hv.act({ action: "takeBack", id: h.id });
  const ended = t.hv.view().ended.at(-1);
  assert.equal(ended.state, "ended");
  assert.match(ended.note, /Sign out of app\.test yourself/);
});

test("the browser's Stop for a task also ends its handover", async () => {
  const t = build();
  await t.armed();
  await t.ab.act({ action: "stop", taskId: "T" });
  assert.equal(t.hv.of("T"), null);
});

test("an agent that was never offered a handover cannot call one", async () => {
  const t = build({ facts: { agent: "codex" } });
  const r = await t.ab.call("T", "s1", "handover_read", { tabId: 1 });
  assert.ok(r.isError);
});

test("the settings can switch handovers off or shorten them, and a file cannot make them longer", async () => {
  const off = build({ settings: { handover: { off: true, minutes: 30, idleMinutes: 5 } } });
  await assert.rejects(off.hv.start({ taskId: "T", url: "https://app.test/" }, off.assertProof), /turned off/);
  const noPublic = build({ settings: { publicSites: false } });
  await assert.rejects(noPublic.hv.start({ taskId: "T", url: "https://app.test/" }, noPublic.assertProof), /turned off/);
  const longer = build({ settings: { handover: { off: false, minutes: 600, idleMinutes: 600 } } });
  await longer.armed();
  const v = longer.hv.view().live[0];
  assert.equal(new Date(v.endsAt).getTime() - longer.clock.t, 30 * 60_000);
  const shorter = build({ settings: { handover: { off: false, minutes: 10, idleMinutes: 2 } } });
  await shorter.armed();
  const id = shorter.hv.of("T").tab.id;
  shorter.clock.t += 2 * 60_000 + 1;
  assert.ok((await tool(shorter, "handover_read", { tabId: id })).isError);
  assert.equal(shorter.hv.of("T").state, "paused");
});

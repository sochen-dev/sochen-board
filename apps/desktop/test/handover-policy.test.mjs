import test from "node:test";
import assert from "node:assert/strict";
import {
  HANDOVER_BUILT_IN_DENY, HARD_CAP_MS, IDLE_PAUSE_MS, NOT_ON_THIS_SYSTEM, actionQuestion, cookiesOutside, createDenials, createLimiter, handoverDenied,
  handoverRefusal, handoverTimes, handoverToolArgs, isHandoverPartition, neverPage, neverTarget, newHandoverPartition, originsOutside, parsePtraceScope,
  sameAddress, signInPage, signOutOffer, siteOf, strictHandoverSettings, HANDOVER_TOOL_NAMES,
} from "../main/handover-policy.mjs";

const ok = { platform: "linux", agent: "claude", permission: "ask", by: "person", ptraceScope: 1 };

test("only a person-started Claude task in ask or read-only, on Linux with Yama", () => {
  assert.equal(handoverRefusal(ok), null);
  assert.equal(handoverRefusal({ ...ok, permission: "read-only" }), null);
  assert.equal(handoverRefusal({ ...ok, platform: "win32" }), NOT_ON_THIS_SYSTEM);
  assert.equal(handoverRefusal({ ...ok, platform: "darwin" }), NOT_ON_THIS_SYSTEM);
  assert.ok(handoverRefusal({ ...ok, by: "queue" }));
  assert.ok(handoverRefusal({ ...ok, by: "schedule" }));
  assert.ok(handoverRefusal({ ...ok, agent: "codex" }));
  assert.ok(handoverRefusal({ ...ok, agent: "acp" }));
  assert.ok(handoverRefusal({ ...ok, permission: "edits" }));
  assert.ok(handoverRefusal({ ...ok, permission: "full" }));
  assert.ok(handoverRefusal({ ...ok, ptraceScope: 0 }));
  assert.ok(handoverRefusal({ ...ok, ptraceScope: null }));
  assert.equal(parsePtraceScope("1\n"), 1);
  assert.equal(parsePtraceScope(""), null);
  assert.equal(parsePtraceScope("x"), null);
});

test("settings can only make handovers stricter", () => {
  assert.deepEqual(strictHandoverSettings({ minutes: 600, idleMinutes: 99, extra: 1 }), { off: false, minutes: 30, idleMinutes: 5 });
  assert.deepEqual(strictHandoverSettings({ minutes: 10, idleMinutes: 2, off: true }), { off: true, minutes: 10, idleMinutes: 2 });
  assert.deepEqual(strictHandoverSettings({ off: "no", minutes: -5, idleMinutes: "x" }), { off: false, minutes: 30, idleMinutes: 5 });
  assert.deepEqual(strictHandoverSettings(null), { off: false, minutes: 30, idleMinutes: 5 });
  assert.deepEqual(handoverTimes({ minutes: 9999 }), { capMs: HARD_CAP_MS, idleMs: IDLE_PAUSE_MS });
});

test("built-in deny entries cannot be removed by settings", () => {
  for (const site of ["x.com", "twitter.com", "linkedin.com", "facebook.com", "instagram.com"]) assert.ok(handoverDenied(site, []), site);
  assert.ok(handoverDenied("www.linkedin.com", []).builtin);
  assert.ok(handoverDenied("mobile.twitter.com", []));
  assert.equal(handoverDenied("example.com", []), null);
  assert.equal(handoverDenied("example.com", ["example.com"]).builtin, false);
  assert.ok(HANDOVER_BUILT_IN_DENY.includes("x.com"));
});

test("partition names are random, in memory and never reused", () => {
  const seen = new Set();
  for (let i = 0; i < 50; i++) {
    const n = newHandoverPartition();
    assert.ok(isHandoverPartition(n));
    assert.ok(!n.startsWith("persist:"));
    assert.ok(!seen.has(n));
    seen.add(n);
  }
  const fixed = Buffer.alloc(16, 7);
  newHandoverPartition(() => fixed);
  assert.throws(() => newHandoverPartition(() => fixed), /could not/);
});

test("masked, code, card and file targets and consent buttons are refused", () => {
  assert.ok(neverTarget({ masked: true, name: "Password" }));
  assert.ok(neverTarget({ type: "file", name: "Upload" }));
  assert.ok(neverTarget({ name: "Authorize app" }));
  assert.ok(neverTarget({ name: "Allow" }));
  assert.ok(neverTarget({ name: "Continue with Google" }));
  assert.equal(neverTarget({ name: "Search", type: "text" }), null);
});

test("consent, account, billing and admin pages are never read", () => {
  assert.ok(neverPage({ url: "https://a.example/oauth/authorize?client_id=1" }));
  assert.ok(neverPage({ url: "https://a.example/o/oauth2/v2/auth" }));
  assert.ok(neverPage({ url: "https://github.com/settings/security" }));
  assert.ok(neverPage({ url: "https://a.example/billing" }));
  assert.ok(neverPage({ url: "https://a.example/x", title: "Authorize Foo to access your account" }));
  assert.equal(neverPage({ url: "https://a.example/docs/intro", title: "Intro", text: "Hello" }), null);
});

test("a password field or sign-in address pauses", () => {
  assert.ok(signInPage({ url: "https://a.example/", passwordField: true }));
  assert.ok(signInPage({ url: "https://a.example/", maskedFocus: true }));
  assert.ok(signInPage({ url: "https://a.example/login" }));
  assert.ok(signInPage({ url: "https://a.example/u/login/identifier" }));
  assert.equal(signInPage({ url: "https://a.example/inbox" }), null);
});

test("other sites' cookies and storage are picked out", () => {
  assert.equal(siteOf("www.github.com"), "github.com");
  assert.equal(siteOf("a.b.example.co.uk"), "example.co.uk");
  const out = cookiesOutside([{ domain: ".github.com", name: "a" }, { domain: "google.com", name: "b" }, { domain: "evilgithub.com", name: "c" }], "github.com");
  assert.deepEqual(out.map((c) => c.name), ["b", "c"]);
  assert.deepEqual(originsOutside(new Set(["https://github.com", "https://api.github.com", "https://google.com", "junk"]), "github.com"), ["https://google.com"]);
});

test("sign-out is offered only from the same origin", () => {
  assert.equal(signOutOffer("https://github.com", []).url, "https://github.com/logout");
  assert.equal(signOutOffer("https://a.example", [{ href: "https://a.example/account/logout", text: "x" }]).url, "https://a.example/account/logout");
  assert.equal(signOutOffer("https://a.example", [{ href: "https://evil.example/logout", text: "Sign out" }]), null);
  assert.equal(signOutOffer("https://a.example", []), null);
});

test("tool arguments are checked", () => {
  assert.ok(HANDOVER_TOOL_NAMES.includes("handover_click"));
  assert.equal(handoverToolArgs("handover_read", {}).ok, false);
  assert.equal(handoverToolArgs("handover_read", { tabId: 3 }).ok, true);
  assert.equal(handoverToolArgs("handover_type", { tabId: 3, ref: 1, text: "a\nb" }).ok, false);
  assert.equal(handoverToolArgs("handover_type", { tabId: 3, ref: 1, text: "ab" }).ok, true);
  assert.equal(handoverToolArgs("handover_nope", { tabId: 3 }).ok, false);
  assert.deepEqual(handoverToolArgs("handover_click", { tabId: 3, ref: 2, extra: "x" }).args, { tabId: 3, ref: 2 });
});

test("the prompt shows the exact text and flags an address with a query", () => {
  const q = actionQuestion({ taskName: "T", op: "navigate", pageUrl: "https://a.example/", address: "https://a.example/s?q=1#x", origin: "https://a.example" });
  assert.match(q.command, /s\?q=1#x/);
  assert.ok(q.flags.length >= 2);
  const t = actionQuestion({ taskName: "T", op: "type", pageUrl: "https://a.example/", target: { role: "textbox", name: "Note" }, text: "hi‮there", origin: "https://a.example" });
  assert.doesNotMatch(t.command, /‮/);
});

test("rate limit and three denials", () => {
  let t = 0;
  const l = createLimiter({ max: 2, now: () => t });
  assert.ok(l.take() && l.take());
  assert.equal(l.take(), false);
  t = 61_000;
  assert.ok(l.take());
  const d = createDenials();
  assert.equal(d.no(), false);
  assert.equal(d.no(), false);
  assert.equal(d.no(), true);
  d.yes();
  assert.equal(d.count(), 0);
  assert.ok(sameAddress("https://a.example/x#1", "https://a.example/x#2"));
  assert.equal(sameAddress("https://a.example/x?a=1", "https://a.example/x"), false);
});

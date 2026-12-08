/**
 * A fake Electron, a fake page and a handover wired as the app wires it, for the handover tests (handover.test.mjs,
 * handover-review.test.mjs). Nothing here opens a window.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentBrowser } from "../../main/agent-browser.mjs";
import { AGENT_BROWSER_DEFAULTS } from "../../main/agent-browser-policy.mjs";
import { DISARM, HANDOVER_STATE, PEEK, SIGN_OUT_LINKS, SNAPSHOT } from "../../main/agent-browser-page.mjs";
import { createBrowserSessions } from "../../main/browser-sessions.mjs";

export const OK = { agent: "claude", permission: "ask", by: "person" };

export function build(over = {}) {
  const clock = { t: Date.parse("2026-12-08T10:00:00Z") };
  const page = {
    snap: { snap: 1, url: "https://app.test/inbox", title: "Inbox", text: "Hello", hidden: 0, cut: false, frames: 0, passwords: [], elements: [{ ref: 0, role: "button", name: "Archive" }, { ref: 1, role: "textbox", name: "Note" }] },
    state: { url: "https://app.test/inbox", title: "Inbox", text: "Hello", passwordField: false, maskedFocus: false },
    locate: { ok: true, x: 10, y: 10, covered: false, name: "Archive", role: "button", tag: "button", href: null, form: null, masked: false },
    violation: null,
    onSnapshot: null,
  };
  const world = (expression) => {
    if (expression === SNAPSHOT) {
      page.onSnapshot?.();
      return page.snap;
    }
    if (expression === HANDOVER_STATE) return page.state;
    if (expression === SIGN_OUT_LINKS) return page.links ?? [];
    if (expression === PEEK || expression === DISARM) return page.violation;
    if (expression.includes("S.armed = {")) return true;
    if (expression.includes("mode ===")) return page.locate;
    return null;
  };
  const cookies = [{ domain: ".app.test", name: "sid", secure: true, path: "/" }, { domain: "other.test", name: "t", secure: true, path: "/" }];
  const removed = [];
  const cleared = [];
  const sessionObjs = new Map();
  const sessionOf = (name) => {
    const ses = {
      name,
      wiped: 0,
      webRequest: { onBeforeRequest(fn) { ses.judge = fn; } },
      cookies: { get: async () => cookies, remove: async (url, n) => void removed.push(`${url}|${n}`) },
      on() {},
      resolved: [],
      resolveHost: async (h) => (ses.resolved.push(h), { endpoints: [] }),
      clearStorageData: async (o) => void (o ? cleared.push(o.origin) : ses.wiped++),
      clearCache: async () => {},
      clearAuthCache: async () => {},
      closeAllConnections: async () => {},
    };
    for (const m of ["setPermissionRequestHandler", "setPermissionCheckHandler", "setDevicePermissionHandler", "setDisplayMediaRequestHandler", "setBluetoothPairingHandler", "setUSBProtectedClassesHandler", "setCertificateVerifyProc"]) ses[m] = () => {};
    return ses;
  };
  const defaultSession = sessionOf("default");
  const partitions = [];
  const session = {
    defaultSession,
    fromPartition(name) {
      partitions.push(name);
      if (!sessionObjs.has(name)) sessionObjs.set(name, sessionOf(name));
      return sessionObjs.get(name);
    },
  };
  let ids = 100;
  const made = [];
  class WebContentsView {
    constructor({ webPreferences }) {
      const handlers = [];
      let url = "";
      this.webContents = {
        id: ++ids,
        session: webPreferences.session,
        sent: [],
        closed: false,
        on() {},
        setWindowOpenHandler() {},
        setWebRTCIPHandlingPolicy() {},
        setBackgroundThrottling() {},
        isDestroyed() {
          return this.closed;
        },
        isLoading: () => false,
        getURL: () => url,
        getTitle: () => "t",
        loadURL: async (u) => void (url = u),
        close() {
          this.closed = true;
        },
        sendInputEvent(e) {
          this.sent.push(e);
        },
        debugger: {
          attach() {},
          on: (_n, fn) => handlers.push(fn),
          async sendCommand(method, params) {
            if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F" } } };
            if (method === "Runtime.enable") handlers.forEach((h) => h({}, "Runtime.executionContextCreated", { context: { name: "sochen-agent", id: 7, auxData: { isDefault: false, frameId: "F" } } }));
            if (method === "Runtime.evaluate") return { result: { value: world(params.expression) } };
            return {};
          },
        },
      };
      this.setBounds = () => {};
      this.setVisible = () => {};
      made.push(this.webContents);
    }
  }
  const sessions = createBrowserSessions({ defaultSession });
  const records = [];
  const marks = [];
  const purposes = [];
  const state = { facts: { ...OK, ...over.facts }, sids: ["s1"], issued: null, peer: null, presence: { ok: true }, presenceFn: null, server: null, marked: false, ptrace: 1, keys: 1, settings: null, presenceCalls: [] };
  const ab = createAgentBrowser({
    electron: { WebContentsView, session, webContents: {} },
    sessions,
    getWindow: () => null,
    getSettings: () => ({ ...AGENT_BROWSER_DEFAULTS, ...(over.settings ?? {}) }),
    saveSettings: async () => {},
    taskInfo: (id) => (id === "T" ? { name: "Task T", agent: "Claude Code", run: null } : null),
    dataDir: mkdtempSync(join(tmpdir(), "handover-test-")),
    now: () => clock.t,
    isMarked: () => state.marked,
    onRecord: (r) => records.push(r),
    handover: {
      platform: over.platform ?? "linux",
      taskFacts: (id) => (id === "T" ? state.facts : null),
      confirm: (proof, purpose) => {
        if (proof?.bad) throw new Error("the key did not match");
        purposes.push(purpose);
      },
      keyCount: () => state.keys,
      mark: (id, why) => marks.push([id, why]),
      liveSessions: (id) => (state.server ? state.server.liveSessions(id) : state.sids),
      sessionsOf: (id) => (state.server ? state.server.sessionsOf(id) : { live: state.sids, issued: state.issued ?? state.sids.length, peer: state.peer }),
      settingsCheck: () => state.settings,
      presence: (o) => (state.presenceCalls.push(o), state.presenceFn ? state.presenceFn(o) : state.presence),
      ptraceScope: () => state.ptrace,
      offers: () => [{ taskId: "T", name: "Task T" }],
    },
  });
  const hv = ab.handover;
  const answer = async (yes, { advance = 2000 } = {}) => {
    for (let i = 0; i < 100 && !ab.pending().length; i++) await new Promise((r) => setTimeout(r, 5));
    const f = ab.pending()[0];
    assert.ok(f, "a question was held");
    clock.t += advance;
    ab.decide(f.id, yes);
    return f;
  };
  const assertProof = { kind: "assert" };
  const started = async (url = "https://app.test/") => (await hv.start({ taskId: "T", url }, assertProof)).handover;
  const armed = async () => {
    const h = await started();
    await hv.arm(h.id, assertProof);
    return h;
  };
  return { ab, hv, page, clock, state, closed: made, made, partitions, records, marks, purposes, removed, cleared, answer, started, armed, assertProof, sessionObjs, sessions };
}

export const text = (r) => r.content.map((c) => c.text ?? "").join("\n");
export const tool = (t, name, input = {}, sid = "s1") => t.ab.call("T", sid, name, input);


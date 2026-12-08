/**
 * The agent browser's host (main/agent-browser.mjs) driven with a fake Electron: a fake window system and a fake page
 * whose answers the test scripts. This proves what the host does with what a page says, and which tabs and sessions a
 * call can reach. What the page-side scripts do inside a real page (masking, the check inside the input event) is proved
 * in a real window by scripts/agent-browser-check.mjs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentBrowser } from "../main/agent-browser.mjs";
import { AGENT_BROWSER_DEFAULTS, isAgentPartition } from "../main/agent-browser-policy.mjs";
import { DISARM, PEEK, SNAPSHOT } from "../main/agent-browser-page.mjs";
import { createBrowserSessions } from "../main/browser-sessions.mjs";

/** A page the test controls: what its snapshot is, how a located element answers, and what its input events do. */
function fakeWorld() {
  const page = {
    snap: { snap: 1, url: "https://pub.test/", title: "Pub", text: "Hello", hidden: 0, cut: false, frames: 0, passwords: [], elements: [{ ref: 0, role: "button", name: "Send" }] },
    locate: { ok: true, x: 10, y: 10, covered: false },
    armed: true,
    violation: null,
    events: [],
    scripts: [],
  };
  const answer = (expression) => {
    page.scripts.push(expression);
    if (expression === SNAPSHOT) return page.snap;
    if (expression === PEEK) return page.violation;
    if (expression === DISARM) return page.violation;
    if (expression.includes("S.armed = {")) return page.armed;
    if (expression.includes("mode ===")) return page.locate;
    if (expression.includes("scrollIntoView") || expression.includes("selectAllChildren")) return true;
    return null;
  };
  return { page, answer };
}

function fakeElectron(world) {
  const partitions = [];
  const sessionOf = (name) => {
    const ses = { name, cleared: 0, handlers: {}, webRequest: { onBeforeRequest() {} }, on() {}, resolveHost: async () => ({ endpoints: [] }) };
    for (const m of ["setPermissionRequestHandler", "setPermissionCheckHandler", "setDevicePermissionHandler", "setDisplayMediaRequestHandler", "setBluetoothPairingHandler", "setUSBProtectedClassesHandler", "setCertificateVerifyProc"]) ses[m] = () => {};
    for (const m of ["clearStorageData", "clearCache", "clearAuthCache", "closeAllConnections"]) ses[m] = async () => void ses.cleared++;
    return ses;
  };
  const byName = new Map();
  const defaultSession = sessionOf("default");
  const session = {
    defaultSession,
    fromPartition(name) {
      partitions.push(name);
      if (!byName.has(name)) byName.set(name, sessionOf(name));
      return byName.get(name);
    },
  };
  let ids = 100;
  const made = [];
  class WebContentsView {
    constructor({ webPreferences }) {
      const handlers = [];
      let url = "";
      const contents = {
        id: ++ids,
        session: webPreferences.session,
        sent: [],
        on() {},
        setWindowOpenHandler() {},
        setWebRTCIPHandlingPolicy() {},
        setBackgroundThrottling() {},
        isDestroyed: () => false,
        isLoading: () => false,
        getURL: () => url,
        getTitle: () => "t",
        loadURL: async (u) => void (url = u),
        close() {},
        navigationHistory: { canGoBack: () => false },
        sendInputEvent(e) {
          contents.sent.push(e);
        },
        debugger: {
          attach() {},
          on: (_n, fn) => handlers.push(fn),
          async sendCommand(method, params) {
            if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F" } } };
            if (method === "Runtime.enable") handlers.forEach((h) => h({}, "Runtime.executionContextCreated", { context: { name: "sochen-agent", id: 7, auxData: { isDefault: false, frameId: "F" } } }));
            if (method === "Runtime.evaluate") return { result: { value: world.answer(params.expression) } };
            return {};
          },
        },
      };
      this.webContents = contents;
      this.setBounds = () => {};
      this.setVisible = () => {};
      made.push(contents);
    }
  }
  return { electron: { WebContentsView, session, webContents: {} }, partitions, made, defaultSession, session };
}

function build({ marked = false, autoYes = true } = {}) {
  const world = fakeWorld();
  const flags = { marked };
  const fake = fakeElectron(world);
  const sessions = createBrowserSessions({ defaultSession: fake.defaultSession });
  const personSession = fake.session.fromPartition("sochen-browser");
  sessions.register(personSession, "person", () => false);
  const records = [];
  const names = { A: "Task A", B: "Task B" };
  const ab = createAgentBrowser({
    electron: fake.electron,
    sessions,
    getWindow: () => null,
    getSettings: () => AGENT_BROWSER_DEFAULTS,
    saveSettings: async () => {},
    taskInfo: (id) => (names[id] ? { name: names[id], agent: "Claude Code", run: null } : null),
    isMarked: () => flags.marked,
    dataDir: mkdtempSync(join(tmpdir(), "agent-browser-test-")),
    onRecord: (r) => records.push(r),
  });
  // A held first visit is answered at once with a yes, as the person would.
  const answerYes = setInterval(() => autoYes && ab.pending().forEach((f) => ab.decide(f.id, true)), 20);
  answerYes.unref();
  const connect = (task, sid) => assert.ok(ab.grant(task, sid));
  return { ab, world, fake, sessions, personSession, records, flags, connect, stopAnswering: () => clearInterval(answerYes) };
}

const tabOf = (r) => Number(/^tab (\d+)/m.exec(r.content[0].text)?.[1]);

test("an agent tab is on its own task's in-memory session: never the person's browser, never the app's, never another task's", async () => {
  const t = build();
  t.connect("A", "sa");
  t.connect("B", "sb");
  const a = await t.ab.call("A", "sa", "browser_open", { url: "https://pub.test/" });
  const b = await t.ab.call("B", "sb", "browser_open", { url: "https://pub.test/" });
  t.stopAnswering();
  assert.ok(!a.isError && !b.isError, JSON.stringify([a, b]).slice(0, 300));
  const [ca, cb] = t.fake.made;
  assert.notEqual(ca.session, t.personSession, "not the person's session");
  assert.notEqual(ca.session, t.fake.defaultSession, "not the app's session");
  assert.notEqual(ca.session, cb.session, "not another task's session");
  // No partition an agent tab was given is the person's browser's name, or persists.
  const agentPartitions = t.fake.partitions.filter((n) => n !== "sochen-browser");
  assert.equal(agentPartitions.length, 2);
  assert.ok(agentPartitions.every((n) => isAgentPartition(n) && !n.startsWith("persist:")), agentPartitions.join(","));
  // The registry knows each kind, and an agent tab on the person's session (or the reverse) is a violation the audit closes.
  assert.equal(t.sessions.kindOf(ca.session), "task-agent");
  assert.equal(t.sessions.kindOf(t.personSession), "person");
  assert.match(t.sessions.violation({ id: ca.id, session: t.personSession }), /task-agent browser tab is not on its own session/);
  assert.match(t.sessions.violation({ id: 5, session: ca.session }), /outside the task-agent browser/);
  assert.ok(t.ab.owns(ca.id) && !t.ab.owns(5));
});

test("a session ends with the task: its tabs close and its storage is cleared, and a fresh task never reuses the name", async () => {
  const t = build();
  t.connect("A", "sa");
  await t.ab.call("A", "sa", "browser_open", { url: "https://pub.test/" });
  const ses = t.ab.sessionOf("A");
  await t.ab.endTask("A");
  assert.equal(ses.cleared, 4, "storage, cache, auth and connections were cleared");
  assert.equal(t.ab.liveTabs().length, 0);
  t.connect("A", "sa2");
  await t.ab.call("A", "sa2", "browser_open", { url: "https://pub.test/" });
  t.stopAnswering();
  assert.notEqual(t.ab.sessionOf("A"), ses);
  assert.equal(new Set(t.fake.partitions.filter((n) => n !== "sochen-browser")).size, 2, "the second run got a new partition name");
  // Stop clears too.
  const second = t.ab.sessionOf("A");
  await t.ab.act({ action: "stop", taskId: "A" });
  assert.equal(second.cleared, 4);
  assert.equal(t.ab.liveTabs().length, 0);
});

test("a call naming another task's tab is refused, whoever's connection it comes on", async () => {
  const t = build();
  t.connect("A", "sa");
  t.connect("B", "sb");
  const opened = await t.ab.call("A", "sa", "browser_open", { url: "https://pub.test/" });
  const tabA = tabOf(opened);
  t.stopAnswering();
  for (const tool of ["browser_read", "browser_click", "browser_screenshot", "browser_close", "browser_back", "browser_scroll"]) {
    const args = { tabId: tabA, ref: 0, direction: "down" };
    const r = await t.ab.call("B", "sb", tool, args);
    assert.ok(r.isError, tool);
    assert.match(r.content[0].text, /no tab/, tool);
  }
  // Another task's connection id used on this task, and this task's connection id used for another task: neither holds it.
  assert.match((await t.ab.call("B", "sa", "browser_read", { tabId: tabA })).content[0].text, /does not hold/);
  assert.match((await t.ab.call("A", "sb", "browser_read", { tabId: tabA })).content[0].text, /does not hold/);
  // A guessed number that exists nowhere, and a tab number that is not a number.
  assert.ok((await t.ab.call("A", "sa", "browser_read", { tabId: tabA + 50 })).isError);
  assert.ok((await t.ab.call("A", "sa", "browser_read", { tabId: "1" })).isError);
  // The list is the task's own; the owner still reads it.
  assert.doesNotMatch((await t.ab.call("B", "sb", "browser_tabs", {})).content[0].text, new RegExp(`"tabId": ${tabA}\\b`));
  assert.ok(!(await t.ab.call("A", "sa", "browser_read", { tabId: tabA })).isError);
  // Nothing of B's reached A's page: no input event, and every script that ran was run for A's tab.
  assert.equal(t.fake.made[0].sent.length, 0);
});

test("a password, code or card field is reported as masked and filled or empty only, and cannot be typed into", async () => {
  const t = build();
  t.connect("A", "sa");
  const open = await t.ab.call("A", "sa", "browser_open", { url: "https://pub.test/" });
  t.stopAnswering();
  const id = tabOf(open);
  // What the fixed page script reports for a masked field has no value; the host adds nothing back.
  t.world.page.snap = { ...t.world.page.snap, text: "Sign in", elements: [{ ref: 0, role: "textbox", name: "Password", type: "password", masked: true, filled: true }, { ref: 1, role: "textbox", name: "Code", masked: true, filled: false }, { ref: 2, role: "textbox", name: "Name", type: "text", value: "Ada" }] };
  const read = (await t.ab.call("A", "sa", "browser_read", { tabId: id })).content[0].text;
  assert.match(read, /\[0\] textbox "Password".*masked.*\(filled\)/);
  assert.match(read, /\[1\] textbox "Code".*masked.*\(empty\)/);
  assert.match(read, /value="Ada"/, "an ordinary field's value is shown");
  // The page script refuses to locate a masked field for typing; the host turns that into a refusal and sends no key.
  t.world.page.locate = { error: "masked" };
  const typed = await t.ab.call("A", "sa", "browser_type", { tabId: id, ref: 0, text: "hunter2" });
  assert.ok(typed.isError);
  assert.match(typed.content[0].text, /password, a code or a card number/);
  assert.equal(t.fake.made[0].sent.length, 0, "no key press was sent");
  assert.ok(!t.records.some((r) => JSON.stringify(r).includes("hunter2")), "what was typed is not in the record");
});

test("an element that changed between the read and the event is refused inside the event: nothing is done, and the agent is told", async () => {
  const t = build();
  t.connect("A", "sa");
  const open = await t.ab.call("A", "sa", "browser_open", { url: "https://pub.test/" });
  t.stopAnswering();
  const id = tabOf(open);
  await t.ab.call("A", "sa", "browser_read", { tabId: id });
  // Propose: the page script finds the element and arms the check. Perform: the page then relabels it, and the check inside its first event stops the click.
  t.world.page.violation = "the element's label or link changed after it was read";
  const r = await t.ab.call("A", "sa", "browser_click", { tabId: id, ref: 0 });
  assert.ok(r.isError);
  assert.match(r.content[0].text, /Nothing was done: the element's label or link changed/);
  assert.match(r.content[0].text, /browser_read again/);
  // The check is always disarmed afterwards, and the run stopped at the first event that was stopped.
  assert.ok(t.world.page.scripts.includes(DISARM));
  assert.ok(t.fake.made[0].sent.length <= 3, "only the first step's events went out");
  // A page that moved the element away before arming is refused the same way, and sends nothing.
  t.world.page.violation = null;
  t.world.page.armed = false;
  t.fake.made[0].sent.length = 0;
  const gone = await t.ab.call("A", "sa", "browser_click", { tabId: id, ref: 0 });
  assert.ok(gone.isError);
  assert.match(gone.content[0].text, /changed since it was read/);
  assert.equal(t.fake.made[0].sent.length, 0);
});

test("a task that holds handed-over text: typing waits for the person with the exact text; a no types nothing and a yes is not remembered", async () => {
  const t = build({ autoYes: false });
  t.connect("A", "sa");
  const open = await t.ab.call("A", "sa", "browser_open", { url: "https://pub.test/" });
  const id = tabOf(open);
  await t.ab.call("A", "sa", "browser_read", { tabId: id });
  // The task reads a handed-over tab (the tab it had stays here only because this test marks it by hand: arming closes it, see handover.test.mjs).
  t.flags.marked = true;
  t.world.page.locate = { ok: true, x: 10, y: 10, covered: false, tag: "input", role: "", name: "Message" };
  const typing = t.ab.call("A", "sa", "browser_type", { tabId: id, ref: 0, text: "meet at six" });
  await new Promise((r) => setTimeout(r, 60));
  const held = t.ab.pending();
  assert.equal(held.length, 1);
  assert.equal(held[0].kind, "type");
  assert.match(held[0].command, /"meet at six"/);
  assert.match(held[0].command, /textbox|input/);
  assert.equal(t.fake.made[0].sent.length, 0, "no key went to the page while it waits");
  t.ab.decide(held[0].id, false);
  const no = await typing;
  assert.ok(no.isError);
  assert.match(no.content[0].text, /did not allow that text/);
  assert.equal(t.fake.made[0].sent.length, 0);
  // A yes types it, and asks again next time.
  const again = t.ab.call("A", "sa", "browser_type", { tabId: id, ref: 0, text: "meet at six" });
  await new Promise((r) => setTimeout(r, 60));
  // A yes before the person could have read it is ignored (a stray key, a script's click); one after a moment is theirs.
  assert.equal(t.ab.decide(t.ab.pending()[0].id, true), false, "too early");
  assert.equal(t.ab.pending().length, 1, "still waiting");
  await new Promise((r) => setTimeout(r, 900));
  t.ab.decide(t.ab.pending()[0].id, true);
  assert.ok(!(await again).isError);
  assert.ok(t.fake.made[0].sent.length > 0);
  const third = t.ab.call("A", "sa", "browser_type", { tabId: id, ref: 0, text: "x" });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(t.ab.pending().length, 1, "asked again");
  t.ab.decide(t.ab.pending()[0].id, false);
  await third;
  // Not recorded: what was typed never goes in the journal.
  assert.ok(!t.records.some((r) => JSON.stringify(r).includes("meet at six")));
});

test("an unmarked task types without asking, as before", async () => {
  const t = build();
  t.connect("A", "sa");
  const open = await t.ab.call("A", "sa", "browser_open", { url: "https://pub.test/" });
  const id = tabOf(open);
  await t.ab.call("A", "sa", "browser_read", { tabId: id });
  const r = await t.ab.call("A", "sa", "browser_type", { tabId: id, ref: 0, text: "hello" });
  t.stopAnswering();
  assert.ok(!r.isError);
  assert.equal(t.ab.pending().length, 0);
});

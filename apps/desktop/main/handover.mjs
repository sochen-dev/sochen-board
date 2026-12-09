/**
 * A tab the person hands to an agent: one site, signed in again by the person inside a session of its own, bound
 * to one MCP connection of one task, used only through asking tools, and ended with everything cleared.
 *
 * What this file holds:
 *  - the lifecycle: start (passkey) → the person signs in → arm (passkey) → armed → paused or ended;
 *  - the grant: an object here, bound to the agent's in-memory MCP session id. The bearer token, the relay token and
 *    the hook token open nothing. Tools find the tab through the grant, and name it every call;
 *  - the actions: read and scroll are free; click, type, Enter, select and navigate each ask the person in Needs you,
 *    with a prompt the board draws, then run through agent-browser's check inside the input event;
 *  - the walls: never-list pages and fields, one exact origin, one approved navigation target, rates and denials,
 *    the 30-minute cap, the pause after 5 minutes without the person, Stop;
 *  - the record: every action, who approved it, and what page text went to the agent's vendor.
 *
 * What it does not do, and says so: it cannot stop a program running as the person from reading this app's memory (see
 * the guide), it cannot prove what a page does after a click, and its lists of pages and fields will miss.
 *
 * `kit` is agent-browser.mjs's own machinery (tabs, the debugger's isolated world, input, held questions), passed in so
 * handovers use the same code as the agent's own tabs rather than a copy. Electron is passed in too.
 */
import { agentNavigation, cleanPageText, fencePage, formFields, formQuestion, oneLine, readText, shownUrl } from "./agent-browser-policy.mjs";
import { HANDOVER_STATE, SIGN_OUT_LINKS, SNAPSHOT, SCROLL_STATE, chooseOption, scrollEdge, selectContents } from "./agent-browser-page.mjs";
import { configureAgentSession } from "./agent-browser-session.mjs";
import { shownOrigin } from "./browser-policy.mjs";
import {
  ASK_MS, HANDOVER_BUILT_IN_DENY, HANDOVER_TOOLS, MAX_ACTIONS_PER_MINUTE, MAX_READS_PER_MINUTE, MAX_TEXT_CHARS, PERSON_QUIET_MS, SIGN_OUT_OFFER_MS,
  actionQuestion, cookiesOutside, createDenials, createLimiter, handoverDenied, handoverRefusal, handoverTimes, handoverToolArgs, leaveQuestion, neverPage, neverTarget,
  newHandoverPartition, originsOutside, sameAddress, signInPage, signOutOffer, siteOf, vendorNote,
} from "./handover-policy.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The input events that are the person: a key, a button, the wheel, a touch. Moves, leaves and enters are Chromium's own as much as theirs. */
const PERSON_EVENTS = new Set(["keyDown", "mouseDown", "mouseWheel", "wheel", "touchStart", "touchEnd"]);

/** The purposes the passkey is asked for: bound to the task, the exact address, the handover and its arming count. */
export const startPurpose = (taskId, url) => `handover:start:${taskId}:${url}`;
export const armPurpose = (id, origin, n) => `handover:arm:${id}:${origin}:${n}`;

/**
 * @param {object} o
 * @param {object} o.electron { session }
 * @param {object|null} o.sessions the registry of browser sessions (browser-sessions.mjs)
 * @param {object} o.kit agent-browser's machinery, see agent-browser.mjs
 * @param {(taskId: string) => ({ agent: string, permission: string, by: string } | null)} o.taskFacts what the board knows about the task: its agent id, its mode, who started it
 * @param {(taskId: string) => ({ name: string } | null)} o.taskInfo
 * @param {() => object} o.getSettings the stored agent-browser settings (only the strict part is used)
 * @param {(proof: object, purpose: string, opts: object) => void} o.confirm checks the passkey in this process; throws when it fails
 * @param {() => number} o.keyCount how many passkeys or security keys are registered
 * @param {(taskId: string, why: string) => void} o.mark the engine's mark on the task's session
 * @param {(facts: object) => (string | null)} [o.settingsCheck] why the task's Claude settings would let it act without asking (claude-settings.mjs), or null
 * @param {(taskId: string) => string[]} o.liveSessions the MCP session ids that hold the task's tools now
 * @param {(taskId: string) => ({ live: string[], issued: number, peer?: string | null })} [o.sessionsOf] the same, with how many connections the task's token has ever
 *   opened since it was issued, and whether the one live connection was seen coming from the agent the board started ("ok", "foreign", "unknown", or null when not checked)
 * @param {(o: { idleMs: number }) => { ok: boolean, why?: string, pause?: boolean }} o.presence whether the person is here: window shown, screen unlocked, the computer not idle for `idleMs`
 * @param {() => number | null} o.ptraceScope read now
 * @param {(entry: object) => void} o.onRecord every action, for the journal
 */
export function createHandover({ electron, sessions = null, kit, offers = () => [], taskFacts, taskInfo, getSettings, confirm, keyCount, mark, liveSessions, sessionsOf = null, settingsCheck = () => null, presence = () => ({ ok: true }), ptraceScope = () => null, platform = process.platform, onRecord = () => {}, onChange = () => {}, onLive = () => {}, boardPorts = () => [], log = () => {}, now = Date.now }) {
  /** handover id → handover; a task has at most one that is not ended. */
  const all = new Map();
  const byTask = new Map();
  /** task id → what was done, kept after the handover ends, for "What was done in your name". */
  const records = new Map();
  /** Tasks that were armed at least once in this run: they hold page text until they end. */
  const markedTasks = new Set();
  const sessionInfo = (taskId) => {
    if (sessionsOf) return sessionsOf(taskId);
    const live = liveSessions(taskId);
    return { live, issued: live.length, peer: null };
  };

  const settingsNow = () => getSettings?.() ?? {};
  const strict = () => handoverTimes(settingsNow().handover);
  const extraDeny = () => settingsNow().deniedSites ?? [];
  /** The settings the agent-navigation rules read for a handover: no dev server, public sites, and the handover's own built-in deny list. */
  const navSettings = () => ({ devServer: false, publicSites: true, deniedSites: [...HANDOVER_BUILT_IN_DENY, ...extraDeny()] });
  const live = (hv) => hv && hv.state !== "ended";
  const name = (hv) => taskInfo(hv.taskId)?.name ?? "A task";
  const push = () => onChange();

  const fail = (text) => ({ content: [{ type: "text", text }], isError: true });
  const plain = (text) => ({ content: [{ type: "text", text }] });
  const originOf = (url) => {
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  };

  // ── What the person can see of a handover ──────────────────────────

  const recordOf = (taskId) => {
    const id = String(taskId);
    let r = records.get(id);
    if (!r) {
      if (records.size >= 50) records.delete(records.keys().next().value);
      r = { entries: [], reads: 0, chars: 0, sites: new Map() };
      records.set(id, r);
    }
    return r;
  };

  function note(hv, entry) {
    const e = { at: new Date(now()).toISOString(), handover: hv.id, ...entry };
    const r = recordOf(hv.taskId);
    r.entries.push(e);
    if (r.entries.length > 300) r.entries.shift();
    try {
      onRecord({ taskId: hv.taskId, ...e });
    } catch {
      // a record that cannot be made never stops a tool
    }
  }

  function viewOf(hv) {
    const times = strict();
    return {
      id: hv.id,
      taskId: hv.taskId,
      state: hv.state,
      origin: hv.origin,
      startUrl: hv.startUrl,
      tabId: hv.tab?.id ?? null,
      pauseReason: hv.pauseReason,
      armedAt: hv.armedAt ? new Date(hv.armedAt).toISOString() : null,
      endsAt: hv.armedAt ? new Date(hv.capAt ?? hv.armedAt + times.capMs).toISOString() : null,
      idleAt: hv.state === "armed" ? new Date(hv.lastPerson + times.idleMs).toISOString() : null,
      arms: hv.arms,
      reads: hv.reads,
      chars: hv.chars,
      charsCap: MAX_TEXT_CHARS,
      signOut: hv.signOut ? { url: hv.signOut.url, via: hv.signOut.via, until: new Date(hv.signOutUntil).toISOString() } : null,
      note: hv.note,
      endReason: hv.endReason,
    };
  }

  /** What the page draws for handovers: whether the option exists here, who may be offered one, and the live handovers. */
  function view(offerTasks = []) {
    return {
      available: platform === "linux" && strictOff() === false,
      refusal: platform === "linux" ? null : handoverRefusal({ platform }),
      keys: keyCount(),
      offers: offerTasks.map((t) => ({ taskId: t.taskId, name: t.name, refusal: refusalFor(t.taskId) })),
      live: [...byTask.values()].filter(live).map(viewOf),
      // The most recent ended one per task, so its note (sign out yourself) stays readable.
      ended: [...all.values()].filter((h) => h.state === "ended" && h.note).slice(-3).map(viewOf),
      cap: HANDOVER_BUILT_IN_DENY,
    };
  }

  const strictOff = () => settingsNow().handover?.off === true || settingsNow().publicSites === false;

  function refusalFor(taskId) {
    const facts = taskFacts(taskId);
    if (!facts) return "This task is gone.";
    if (strictOff()) return "Handovers are turned off in the settings.";
    const base = handoverRefusal({ platform, agent: facts.agent, permission: facts.permission, by: facts.by, ptraceScope: ptraceScope() });
    if (base) return base;
    const settingsWhy = settingsCheck(facts);
    if (settingsWhy) return settingsWhy;
    const existing = byTask.get(String(taskId));
    if (live(existing)) return "This task already holds a handed-over tab. End it first.";
    return null;
  }

  // ── Starting ───────────────────────────────────────────────────────

  /** The address a handover starts from, or why not. */
  function startAddress(url) {
    const text = String(url ?? "").trim();
    let u;
    try {
      u = new URL(text);
    } catch {
      return { error: "Give a full https:// address." };
    }
    if (u.protocol !== "https:") return { error: "Handovers are for https sites only." };
    if (u.username || u.password) return { error: "The address may not carry a user name or password." };
    const verdict = agentNavigation(u.href, { settings: navSettings() });
    if (!verdict.ok) return { error: verdict.why };
    const denied = handoverDenied(u.hostname, extraDeny());
    if (denied) return { error: `${denied.site} is off for handovers. ${denied.builtin ? "Its terms do not allow automated use." : "It is on your list of sites that are off."}` };
    const never = neverPage({ url: u.href });
    if (never) return { error: never.why };
    return { url: u.href };
  }

  /** What the passkey sheet shows for a start: checked here, so the sheet cannot promise what start would refuse. */
  function startDescribe(taskId, url) {
    if (keyCount() < 1) throw new Error("Register a passkey or security key in Settings first. A handover needs one: a typed confirmation can be made by a program.");
    const refusal = refusalFor(taskId);
    if (refusal) throw new Error(refusal);
    const a = startAddress(url);
    if (a.error) throw new Error(a.error);
    return { purpose: startPurpose(taskId, a.url), expected: "hand over", describe: `Open ${shownOrigin(a.url)} in a new tab of its own, where you sign in again. "${taskInfo(taskId)?.name ?? "The task"}" gets it only after you arm it. Programs running as you on this computer could read that login while it is open, and the site keeps your session until you sign out of it.` };
  }

  function requireKey(proof) {
    if (keyCount() < 1) throw new Error("Register a passkey or security key in Settings first. A handover needs one: a typed confirmation can be made by a program.");
    if (proof?.kind !== "assert") throw new Error("A handover needs your passkey or security key.");
  }

  async function start({ taskId, url }, proof) {
    const id = String(taskId ?? "");
    const d = startDescribe(id, url);
    requireKey(proof);
    confirm(proof, d.purpose, { expected: d.expected });
    const a = startAddress(url);
    const hv = {
      id: `h-${newHandoverPartition().slice(-12)}`,
      taskId: id,
      state: "signin",
      startUrl: a.url,
      origin: null,
      site: null,
      partition: newHandoverPartition(),
      ses: null,
      tab: null,
      sid: null,
      epoch: 0,
      arms: 0,
      armedAt: 0,
      capAt: 0,
      lastPerson: now(),
      personAt: 0,
      pauseReason: null,
      approvedTarget: null,
      seen: new Set(),
      seenFull: false,
      startedAt: now(),
      actions: createLimiter({ max: MAX_ACTIONS_PER_MINUTE, now }),
      readRate: createLimiter({ max: MAX_READS_PER_MINUTE, now }),
      denials: createDenials(),
      reads: 0,
      chars: 0,
      signOut: null,
      signOutUntil: 0,
      note: null,
      endReason: null,
      timers: new Set(),
    };
    all.set(hv.id, hv);
    byTask.set(id, hv);
    hv.ses = openSession(hv);
    hv.tab = kit.newTab(hv);
    try {
      kit.ensureLive(hv.tab);
      await hv.tab.ready;
      if (hv.tab.prepFailed) throw new Error(hv.tab.prepFailed);
      hv.tab.loading = true;
      hv.tab.contents.loadURL(hv.startUrl).catch(() => {});
    } catch (err) {
      await end(hv, "start-failed", { offer: false });
      throw err;
    }
    startTimers(hv);
    kit.activateFront(hv.tab);
    note(hv, { op: "start", url: hv.startUrl, ok: true, approvedBy: "you (passkey)" });
    onLive(true);
    push();
    return { handover: viewOf(hv) };
  }

  /** A session of its own: in memory, a random name never used before, every handler set before the first load. */
  function openSession(hv) {
    const ses = electron.session.fromPartition(hv.partition);
    configureAgentSession(
      ses,
      {
        tabOf: (c) => kit.tabByContents(c.id, hv),
        tabOfId: (id) => kit.tabByContents(id, hv),
        devOrigins: () => new Set(),
        boardPorts,
        settings: navSettings,
        allowedOrigins: () => null,
        live: () => live(hv),
        resolve: async (host) => ((await ses.resolveHost(host, { cacheUsage: "allowed" }))?.endpoints ?? []).map((e) => e.address),
        askForm: (details, tab, kind) => networkAsk(hv, details, kind),
        blocked: (tab, info) => kit.noteBlocked(tab, info),
        refused: (tab, what) => kit.note(tab, `Refused: ${what}.`),
        marked: () => false,
        refine: (verdict, ctx) => refine(hv, verdict, ctx),
      },
      { log, now },
    );
    // Nothing a page offers is saved.
    ses.on("will-download", (_e, item) => {
      log(`handover: a download was refused (${oneLine(item.getFilename(), 60)})`);
      item.cancel();
    });
    sessions?.register(ses, "handover", (id) => kit.tabByContents(id, hv) !== null);
    return ses;
  }

  // ── The network layer's say ────────────────────────────────────────

  /**
   * The base verdict (agent-browser-policy's, for a public https site, with the handover's own deny list) refined
   * for where this handover is: while the person signs in, their navigation is theirs; once armed, an address the
   * agent or a click did not get approved asks, another site asks as a departure, and only the approved one goes free.
   */
  function refine(hv, verdict, { details, url }) {
    const origin = originOf(url);
    if (origin && hv.seen.size < 400) hv.seen.add(origin);
    else if (origin && !hv.seen.has(origin)) hv.seenFull = true;
    if (verdict.action === "block") return verdict;
    const frame = details.resourceType === "mainFrame";
    if (!frame && !(details.resourceType === "subFrame" && String(details.method).toUpperCase() !== "GET")) return { action: "allow" };
    if (hv.state === "signin" || hv.state === "paused") return { action: "allow" };
    // The person is using the tab themselves: their own clicks and keys are theirs.
    const byPerson = now() - hv.personAt < 2_000;
    if (hv.state === "ending") {
      // While the site's sign-out is offered: the one address the board offered, or the person's own click or address on the same site. Nothing else.
      const offered = hv.approvedTarget;
      if (offered && offered.until > now() && sameAddress(offered.url, url) && originOf(offered.url) === hv.origin) return { action: "allow" };
      if (hv.signOut && byPerson && origin === hv.origin) return { action: "allow" };
      return { action: "block", why: "handover", reason: "this handover is ending" };
    }
    if (hv.state !== "armed") return { action: "block", why: "handover", reason: "this handover is not open" };
    const target = hv.approvedTarget;
    if (target && target.until > now() && sameAddress(target.url, url) && originOf(target.url) === hv.origin) {
      hv.approvedTarget = null;
      return { action: "allow" };
    }
    if (origin !== hv.origin) return byPerson ? { action: "allow", leaves: true } : { action: "ask", kind: "leave" };
    if (byPerson) return { action: "allow" };
    return { action: "ask", kind: String(details.method).toUpperCase() === "GET" ? "navigate" : "form" };
  }

  /** The person is asked about a page going somewhere, from the network layer. Resolves true to go on. */
  async function networkAsk(hv, details, kind) {
    const tab = hv.tab;
    let q;
    if (kind === "leave") q = leaveQuestion({ taskName: name(hv), from: hv.origin, to: details.url });
    else if (kind === "form") {
      const body = (details.uploadData ?? []).map((d) => (d.bytes ? Buffer.from(d.bytes).toString("utf8").slice(0, 20_000) : d.file ? "(a file)" : "")).join("");
      q = formQuestion({ taskName: name(hv), url: details.url, fields: formFields(body, { secretNames: tab.secretNames }), bytes: (details.uploadData ?? []).reduce((n, d) => n + (d.bytes?.length ?? 0), 0) });
    } else q = actionQuestion({ taskName: name(hv), op: "navigate", pageUrl: tab.contents?.getURL?.() || tab.url, address: details.url, origin: hv.origin });
    const yes = await askPerson(hv, { ...q, kind: kind === "leave" ? "hv-leave" : kind === "form" ? "hv-form" : "hv-nav", op: kind });
    if (!yes && kind === "leave") pause(hv, "the tab was taken away from the site, and you said no");
    return yes;
  }

  // ── Asking the person ──────────────────────────────────────────────

  /**
   * Hold a board-drawn question for the person. A no, or no answer in three minutes, is a denial; three in a row pause
   * the handover. An answer is theirs: it counts as the person being here.
   */
  async function askPerson(hv, q) {
    const epoch = hv.epoch;
    const { yes, answered } = await kit.hold(hv.taskId, hv.tab, q, { handover: hv.id, ms: ASK_MS });
    if (hv.epoch !== epoch || hv.state !== "armed") return false;
    // Only an answer the person gave counts as the person being here; a question nobody answered is not a sign of anyone.
    if (answered) hv.lastPerson = now();
    if (yes) {
      hv.denials.yes();
      return true;
    }
    if (hv.denials.no()) pause(hv, "you said no three times in a row");
    return false;
  }

  // ── Arming ─────────────────────────────────────────────────────────

  /** What the arming sheet says and the passkey is bound to, from the page the tab shows right now. */
  async function armDescribe(id) {
    if (keyCount() < 1) throw new Error("Register a passkey or security key in Settings first.");
    const hv = all.get(String(id));
    if (!live(hv) || (hv.state !== "signin" && hv.state !== "paused")) throw new Error("that handover is not waiting to be armed");
    const here = await pageNow(hv);
    if (!here?.url) throw new Error("the tab has not loaded a page yet");
    const origin = originOf(here.url);
    if (!origin || !origin.startsWith("https:")) throw new Error("the tab is not on an https site");
    if (handoverDenied(new URL(here.url).hostname, extraDeny())) throw new Error("that site is off for handovers");
    if (hv.seenFull) throw new Error("This tab has visited too many sites for Sochen Board to clear what each one left. End it and start again from the site.");
    if (hv.origin && origin !== hv.origin) throw new Error(`this handover is bound to ${shownOrigin(hv.origin)}; take the tab back there to arm it again, or end it`);
    const never = neverPage({ url: here.url, title: here.title, text: here.text });
    if (never) throw new Error(`${never.why} Go to an ordinary page of the site first.`);
    const sign = signInPage({ url: here.url, passwordField: here.passwordField, maskedFocus: here.maskedFocus });
    if (sign) throw new Error(`${sign.why} Finish signing in first, then arm it on a page inside the site.`);
    const n = hv.arms + 1;
    const times = strict();
    return {
      purpose: armPurpose(hv.id, origin, n),
      expected: shownOrigin(origin),
      origin,
      describe: `Arm ${shownOrigin(origin)} for "${name(hv)}". It can read what you can see there, and each click, text, Enter, choice and address asks you first. It ends in ${Math.round(times.capMs / 60_000)} minutes at most, pauses after ${Math.round(times.idleMs / 60_000)} minutes without you, and then needs your key again. The task is held to your own words until it ends. This hands over your account on that site: whatever that login can see, it can read.`,
    };
  }

  async function arm(id, proof) {
    const d = await armDescribe(id);
    requireKey(proof);
    confirm(proof, d.purpose, { expected: d.expected });
    const hv = all.get(String(id));
    const info = sessionInfo(hv.taskId);
    const sids = info.live;
    if (sids.length === 0) throw new Error(info.issued > 0 ? "The agent's connection to its tools has ended. End the task and start it again." : "The agent is not connected to its tools yet. Let it start, then arm again.");
    // The grant is bound to the one connection the agent opened: a second one for this task's token, ever, means the board cannot tell the agent from a program that read the token.
    if (sids.length !== 1 || info.issued !== 1) throw new Error("More than one connection has used this task's tools since it started, so Sochen Board cannot tell which one is the agent. End the task and start it again.");
    if (hv.sidFirst && hv.sidFirst !== sids[0]) throw new Error("The connection that held this task's tools is not the one the handover was made for. End the task and start it again.");
    if (info.peer === "foreign") throw new Error("The connection holding this task's tools was not made by the agent Sochen Board started (another program on this computer opened it). End the task and start it again.");
    if (info.peer === "unknown") throw new Error("Sochen Board could not tell which program opened the connection that holds this task's tools, so it will not hand a tab to it. End the task and start it again.");
    const facts = taskFacts(hv.taskId);
    const refusal = facts ? handoverRefusal({ platform, agent: facts.agent, permission: facts.permission, by: facts.by, ptraceScope: ptraceScope() }) : "This task is gone.";
    if (refusal) throw new Error(refusal);
    const settingsWhy = settingsCheck(facts);
    if (settingsWhy) throw new Error(settingsWhy);
    // One site's login only: everything the sign-in left from other sites goes before the agent has any access.
    hv.site = siteOf(new URL(d.origin).hostname);
    await clearOutside(hv);
    hv.origin = d.origin;
    hv.sid = sids[0];
    hv.sidFirst = hv.sidFirst ?? sids[0];
    hv.epoch += 1;
    hv.arms += 1;
    hv.pauseReason = null;
    hv.denials.reset();
    hv.actions.reset();
    hv.readRate.reset();
    hv.lastPerson = now();
    const first = !hv.armedAt;
    if (first) {
      hv.armedAt = now();
      hv.capAt = hv.armedAt + strict().capMs;
      // From here to the end of the task, it holds page text from a signed-in site.
      mark(hv.taskId, "handover");
      markedTasks.add(hv.taskId);
      // Its own tabs close now and it opens no more: a page it chose is a way for what it read to leave.
      await kit.closeOwnTabs?.(hv.taskId);
    }
    hv.state = "armed";
    note(hv, { op: first ? "arm" : "re-arm", url: d.origin, ok: true, approvedBy: "you (passkey)" });
    onLive(true);
    push();
    return { handover: viewOf(hv) };
  }

  /** Cookies and storage of every origin but the handover's site, gone. */
  async function clearOutside(hv) {
    const ses = hv.ses;
    try {
      for (const c of cookiesOutside(await ses.cookies.get({}), hv.site)) {
        const url = `${c.secure ? "https" : "http"}://${String(c.domain).replace(/^\./, "")}${c.path || "/"}`;
        await ses.cookies.remove(url, c.name);
      }
      for (const origin of originsOutside(hv.seen, hv.site)) await ses.clearStorageData({ origin });
      await ses.clearAuthCache();
    } catch (err) {
      // Arming does not go ahead on a partial clean: the person is told and the agent has nothing.
      throw new Error(`Could not clear the other sites' sign-ins from this tab (${err.message}), so it was not armed.`);
    }
  }

  // ── Pausing and ending ─────────────────────────────────────────────

  /** Revoke the grant now: every tool refuses, whatever it was doing returns nothing, held questions are dropped. The tab stays for the person. */
  function pause(hv, why) {
    if (!live(hv) || hv.state === "ending") return;
    const was = hv.state;
    if (was === "armed") hv.state = "paused";
    hv.epoch += 1;
    hv.sid = null;
    hv.approvedTarget = null;
    hv.pauseReason = why;
    kit.dropHeld((f) => f.handover === hv.id);
    if (was === "armed") note(hv, { op: "pause", url: hv.origin, ok: true, approvedBy: "automatic", why });
    push();
    kit.needs();
  }

  /** The agent's connection ended or was replaced: its grant is gone, and the person arms again. */
  function connectionGone(taskId, sid = null, why = "the agent's connection ended") {
    const hv = byTask.get(String(taskId));
    if (hv?.state === "armed" && (sid === null || hv.sid === sid)) pause(hv, why);
  }

  /** Whether a handover that is not over exists for the task (the MCP server refuses a second connection for it). */
  const holds = (taskId) => live(byTask.get(String(taskId)));

  /** The session a task's handover is bound to now, if any: the MCP server never drops it to make room. */
  const boundSid = (taskId) => byTask.get(String(taskId))?.sid ?? null;

  /**
   * Another connection tried to initialise for a task that holds a handover. It was refused and gets nothing. The handover
   * pauses (the person may have been given a reason to look), but the agent's own connection stays, and arming again
   * binds only to it.
   */
  function connectionRefused(taskId) {
    const hv = byTask.get(String(taskId));
    if (!live(hv)) return false;
    hv.refusedConnections = (hv.refusedConnections ?? 0) + 1;
    if (hv.state === "armed") pause(hv, "another connection tried to use this task's tools; it was refused");
    return true;
  }

  /**
   * The end: tools refuse first, then the tab closes, the session is cleared and left with no way back to its name.
   * With `offer`, the site's own sign-out is offered for a short while before the tab closes (take back, the time cap).
   */
  async function end(hv, reason, { offer = false } = {}) {
    if (!live(hv) || hv.state === "ending") return;
    const was = hv.state;
    hv.state = "ending";
    hv.epoch += 1;
    hv.sid = null;
    hv.endReason = reason;
    hv.approvedTarget = null;
    kit.dropHeld((f) => f.handover === hv.id);
    clearTimers(hv);
    if (was === "armed" || was === "paused") note(hv, { op: "end", url: hv.origin, ok: true, approvedBy: reason === "take-back" || reason === "stop" ? "you" : "automatic", why: reason });
    let found = null;
    if (offer && hv.origin && hv.tab?.contents && !hv.tab.contents.isDestroyed()) {
      const links = await kit.inWorld(hv.tab, SIGN_OUT_LINKS, { within: 2_000 }).catch(() => []);
      found = signOutOffer(hv.origin, Array.isArray(links) ? links : []);
    }
    if (found) {
      hv.signOut = found;
      hv.signOutUntil = now() + SIGN_OUT_OFFER_MS;
      push();
      const t = setTimeout(() => void finish(hv), SIGN_OUT_OFFER_MS);
      t.unref?.();
      hv.timers.add(t);
      return;
    }
    if (hv.origin) hv.note = `Sign out of ${shownOrigin(hv.origin)} yourself: Sochen Board cleared its copy of your login, but the site keeps your session until you do.`;
    await finish(hv);
  }

  /** The person's answer to the sign-out offer. */
  async function signOut(id, yes) {
    const hv = all.get(String(id));
    if (!hv || hv.state !== "ending" || !hv.signOut) throw new Error("there is no sign-out waiting");
    if (yes && hv.tab?.contents && !hv.tab.contents.isDestroyed()) {
      const url = hv.signOut.url;
      hv.signOut = null;
      hv.state = "ending";
      // The person's own click: the tab may go to the site's own sign-out address, once.
      hv.approvedTarget = { url, until: now() + 15_000 };
      hv.phase = "signing-out";
      const contents = hv.tab.contents;
      const before = contents.getURL();
      // Whether the page opened, not whether it was asked for: a redirect after sign-out aborts the first load, which still counts when the tab ended up on the site.
      const result = await Promise.race([contents.loadURL(url).then(() => true, () => false), sleep(15_000).then(() => false)]);
      const after = contents.isDestroyed() ? before : contents.getURL();
      const opened = result || (after !== before && originOf(after) === hv.origin);
      if (opened) await sleep(3_000);
      hv.approvedTarget = null;
      hv.note = opened
        ? `Sochen Board opened ${shownOrigin(hv.origin)}'s sign-out page. Whether it signed you out is up to the site: check there, and sign out yourself if it asked for another click.`
        : `The sign-out page of ${shownOrigin(hv.origin)} did not open, so you were not signed out. Sign out of it yourself: the site keeps your session until you do.`;
    } else {
      hv.note = `Sign out of ${shownOrigin(hv.origin)} yourself: the site keeps your session until you do.`;
    }
    hv.signOut = null;
    await finish(hv);
  }

  async function finish(hv) {
    if (hv.state === "ended") return;
    clearTimers(hv);
    const tab = hv.tab;
    hv.tab = null;
    if (tab) kit.destroyTab(tab);
    hv.state = "ended";
    hv.signOut = null;
    byTask.delete(hv.taskId);
    await wipe(hv);
    if (sessions?.unregister) sessions.unregister(hv.ses);
    hv.ses = null;
    // The name is never given out again (newHandoverPartition remembers it), and nothing refers to the session now.
    if (![...byTask.values()].some(live)) onLive(false);
    push();
    kit.needs();
  }

  /** Everything the session holds goes: cookies, storage, cache, saved auth, open connections. */
  async function wipe(hv) {
    const ses = hv.ses;
    if (!ses) return;
    try {
      await ses.clearStorageData();
      await ses.clearCache();
      await ses.clearAuthCache();
      await ses.closeAllConnections();
    } catch (err) {
      log(`handover: clearing a session: ${err.message}`);
    }
  }

  function clearTimers(hv) {
    for (const t of hv.timers) {
      clearTimeout(t);
      clearInterval(t);
    }
    hv.timers.clear();
  }

  function startTimers(hv) {
    // The pause after a time without the person, and the hard cap, are checked here and again on every call.
    // The cap counts from the first arming in every state (signed in, armed, paused); a handover never armed ends the same time after it started.
    const t = setInterval(() => {
      const times = strict();
      const over = hv.capAt ? now() >= hv.capAt : now() - hv.startedAt >= times.capMs;
      if (over && (hv.state === "armed" || hv.state === "paused" || hv.state === "signin")) {
        void end(hv, "cap", { offer: Boolean(hv.armedAt) });
        return;
      }
      if (hv.state === "armed" && now() - hv.lastPerson >= times.idleMs) pause(hv, "nobody was here for a while");
      if (hv.state === "armed") {
        const here = presence({ idleMs: times.idleMs });
        if (!here.ok && here.pause) pause(hv, here.why ?? "the person is away");
      }
    }, 5_000);
    t.unref?.();
    hv.timers.add(t);
  }

  // ── The person's own input in the tab ──────────────────────────────

  /** A key or mouse event in the handover tab that this process did not send: the person. Returns "stop" when it is Stop. */
  function personInput(hv, input) {
    // Only what a person does counts: Chromium makes mouseMove and mouseLeave itself when a page loads under a resting pointer.
    if (!PERSON_EVENTS.has(String(input?.type))) return null;
    hv.lastPerson = now();
    hv.personAt = now();
    if (hv.state === "armed" && input?.type === "keyDown" && input.key === "Escape" && input.isAutoRepeat !== true) return "stop";
    return null;
  }

  // ── The page, as the board asks it ─────────────────────────────────

  /** Where the tab is and whether it shows a sign-in: one fixed script, in the isolated world. */
  async function pageNow(hv) {
    if (!hv.tab?.contents || hv.tab.contents.isDestroyed()) return null;
    try {
      await hv.tab.ready;
      if (hv.tab.prepFailed) return null;
      return await kit.inWorld(hv.tab, HANDOVER_STATE, { within: 4_000 });
    } catch {
      return { url: hv.tab.contents.getURL(), title: "", text: "", passwordField: false, maskedFocus: false, unread: true };
    }
  }

  /** Every call goes through here first: why it may not go on, or null. Pauses by itself for a sign-in. */
  async function gate(hv, sid, tabId) {
    if (!live(hv)) return "No tab has been handed to this task.";
    if (hv.capAt && now() >= hv.capAt && hv.state !== "ending") {
      void end(hv, "cap", { offer: true });
      return "The time for this handover is up.";
    }
    if (hv.state === "signin") return "The person has not armed the tab yet. Nothing is available until they do.";
    if (hv.state === "paused") return `The handover is paused (${hv.pauseReason ?? "paused"}). Nothing is available until the person arms it again.`;
    if (hv.state !== "armed") return "The handover is over.";
    if (hv.sid !== sid) return "This connection does not hold the handed-over tab. If you reconnected, ask the person to arm it again.";
    if (!hv.tab || hv.tab.id !== tabId) return "That is not the handed-over tab. handover_status gives its number.";
    const times = strict();
    // Claude Code reads its settings files again while it runs: a rule or a hook written since the arming ends the grant now.
    const settingsWhy = settingsCheck(taskFacts(hv.taskId) ?? {});
    if (settingsWhy) {
      pause(hv, "your Claude settings changed, and would now let this task act without asking");
      return `The handover paused: ${settingsWhy}`;
    }
    if (hv.capAt && now() >= hv.capAt) {
      void end(hv, "cap", { offer: true });
      return "The time for this handover is up.";
    }
    if (now() - hv.lastPerson >= times.idleMs) {
      pause(hv, "nobody was here for a while");
      return "The handover paused: the person has not been here for a while. They must arm it again.";
    }
    const here = presence({ idleMs: times.idleMs });
    if (!here.ok && here.pause) {
      pause(hv, here.why ?? "the person is away");
      return `The handover paused: ${here.why ?? "the person is away"}. They must arm it again.`;
    }
    if (!here.ok) return `Nothing is read or done now: ${here.why ?? "the window is hidden or the screen is locked"}. It goes on when the person is back.`;
    if (now() - hv.personAt < PERSON_QUIET_MS) return "The person is using the tab. Wait a few seconds and try again.";
    return null;
  }

  /** The state of the page, and the reason the handover must stop or refuse here, or null. */
  async function pageProblem(hv, epoch) {
    const here = await pageNow(hv);
    if (hv.epoch !== epoch) return "The handover ended while this was running. Nothing is returned.";
    if (!here?.url) return "The page could not be checked, so nothing was done.";
    const origin = originOf(here.url);
    if (origin !== hv.origin) return `The tab is not on ${shownOrigin(hv.origin)} now. Nothing is available until it is back there.`;
    const sign = signInPage({ url: here.url, passwordField: here.passwordField, maskedFocus: here.maskedFocus });
    if (sign) {
      pause(hv, sign.why);
      return `The handover paused: ${sign.why} The person must finish and arm it again.`;
    }
    const never = neverPage({ url: here.url, title: here.title, text: here.text });
    if (never) return never.why;
    return null;
  }

  // ── The tools ──────────────────────────────────────────────────────

  function status(hv, sid) {
    if (!live(hv) || hv.sid !== sid || hv.state !== "armed") {
      const why = !live(hv) ? "No tab has been handed to this task." : hv.state === "signin" ? "A tab is waiting for the person to sign in and arm it." : hv.state === "paused" ? `The handed-over tab is paused (${hv.pauseReason ?? "paused"}). The person must arm it again.` : hv.sid !== sid ? "A tab is handed over, but not to this connection." : "The handover is over.";
      return plain(`${why}\nNo handover tool works until the person arms the tab.`);
    }
    const times = strict();
    const left = Math.max(0, Math.round(((hv.capAt || now() + times.capMs) - now()) / 60_000));
    return plain([`The person armed a tab for you: tab ${hv.tab.id}, bound to ${shownOrigin(hv.origin)}.`, `About ${left} minutes are left. It pauses if the person is away for ${Math.round(times.idleMs / 60_000)} minutes.`, "Reads and scrolls are free. Every click, text, Enter, choice and address asks the person first and waits for their answer.", "Passwords, codes and card numbers are never shown to you, and account, security, billing, sharing and consent pages are refused."].join("\n"));
  }

  async function call(taskId, sid, toolName, input) {
    const checked = handoverToolArgs(toolName, input);
    if (!checked.ok) return fail(checked.error);
    const hv = byTask.get(String(taskId)) ?? null;
    if (toolName === "handover_status") return status(hv, sid);
    const refused = await gate(hv, sid, checked.args.tabId);
    if (refused) return fail(refused);
    const epoch = hv.epoch;
    const tab = hv.tab;
    // Checked first, and again right before input and before any text goes back.
    const mine = () => hv.state === "armed" && hv.epoch === epoch && hv.sid === sid && hv.tab === tab && Boolean(tab.contents) && !tab.contents.isDestroyed();
    const gone = fail("The handover was stopped, paused or ended while this ran. Nothing was done and nothing is returned.");
    let result;
    try {
      result = await kit.withTab(tab, async () => {
        const problem = await pageProblem(hv, epoch);
        if (problem) return { ...fail(problem), refused: true };
        if (!mine()) return gone;
        switch (toolName) {
          case "handover_read":
            return read(hv, mine);
          case "handover_scroll":
            return scroll(hv, checked.args, mine);
          case "handover_navigate":
            return navigate(hv, checked.args, mine);
          default:
            return act(hv, toolName, checked.args, mine);
        }
      });
    } catch (err) {
      result = fail(String(err?.message ?? err));
    }
    if (!mine() && !result.isError) result = gone;
    if (result.isError && hv.state === "armed") hv.refusedRun = (hv.refusedRun ?? 0) + 1;
    return result;
  }

  async function read(hv, mine) {
    if (!hv.readRate.take()) return fail("Too many reads in a minute. Wait a little.");
    if (hv.chars >= MAX_TEXT_CHARS) return fail(`This handover has handed ${MAX_TEXT_CHARS.toLocaleString("en-US")} characters of page text to you, which is the most it may. The person can end it and start another.`);
    const tab = hv.tab;
    let snap;
    try {
      snap = await kit.inWorld(tab, SNAPSHOT);
    } catch (err) {
      return fail(`The page could not be read: ${err.message}`);
    }
    if (!snap || typeof snap !== "object" || snap.error) return fail("The page could not be read.");
    tab.snap = snap.snap;
    tab.url = snap.url || tab.url;
    const body = readText({ url: snap.url, title: snap.title, text: snap.text, elements: Array.isArray(snap.elements) ? snap.elements : [], hidden: snap.hidden, cut: snap.cut, frames: snap.frames });
    const text = `tab ${tab.id}\n\n${fencePage(body)}`;
    // The grant is looked at again just before the text goes back: a Stop while the page was read returns nothing.
    if (!mine()) return fail("The handover was stopped, paused or ended while this ran. Nothing is returned.");
    hv.reads += 1;
    hv.chars += text.length;
    const r = recordOf(hv.taskId);
    r.reads += 1;
    r.chars += text.length;
    const origin = originOf(snap.url);
    if (origin) r.sites.set(origin, (r.sites.get(origin) ?? 0) + 1);
    note(hv, { op: "read", url: shownUrl(snap.url).split(/[?#]/)[0], ok: true, approvedBy: "free", chars: text.length });
    push();
    return plain(text);
  }

  async function scroll(hv, { direction }, mine) {
    if (!hv.readRate.take()) return fail("Too many reads in a minute. Wait a little.");
    const tab = hv.tab;
    try {
      if (direction === "top" || direction === "bottom") await kit.inWorld(tab, scrollEdge(direction));
      else {
        const size = await kit.inWorld(tab, SCROLL_STATE);
        const step = Math.max(200, Math.round((size?.height ?? 600) * 0.85));
        if (!mine()) return fail("The handover was stopped, paused or ended while this ran. Nothing was done.");
        kit.send(tab, [{ type: "mouseWheel", x: Math.round((size?.width ?? 800) / 2), y: Math.round((size?.height ?? 600) / 2), deltaX: 0, deltaY: direction === "down" ? -step : step, canScroll: true }]);
      }
    } catch (err) {
      return fail(`The page could not be scrolled: ${err.message}`);
    }
    await sleep(350);
    note(hv, { op: "scroll", url: hv.origin, ok: true, approvedBy: "free" });
    return plain(`tab ${tab.id}: scrolled ${direction}. Read again to see what came into view.`);
  }

  /** click, type, Enter and select: propose (measured here), ask, check again, perform inside the event. */
  async function act(hv, toolName, a, mine) {
    if (!hv.actions.take()) return fail("Too many requests in a minute. Each one asks the person: wait, and make fewer.");
    const tab = hv.tab;
    const op = { handover_click: "click", handover_type: "type", handover_enter: "enter", handover_select: "select" }[toolName];
    const mode = op === "click" ? "click" : op === "select" ? "select" : "type";
    const proposed = await kit.find(tab, a.ref, mode, a.value ?? "");
    if (proposed.problem) return proposed.problem;
    const f = proposed.found;
    const never = neverTarget(f);
    if (never) return fail(never);
    if (op !== "select" && f.covered) return fail(`Something else (a ${f.coveredBy ?? "layer"}) covers that element. Read the tab again to see what is on top.`);
    const pageUrl = tab.contents.getURL() || tab.url;
    const q = actionQuestion({ taskName: name(hv), op, pageUrl, origin: hv.origin, target: { role: f.role || f.tag, name: f.name }, href: f.href ?? null, form: f.form ?? null, text: op === "type" ? a.text : op === "select" ? f.chose ?? a.value : null });
    for (const target of [f.href, f.form]) {
      const barred = target ? neverPage({ url: target }) : null;
      if (barred) return fail(`That ${target === f.href ? "link" : "form"} goes to a page this handover does not use: ${barred.why}`);
    }
    if (f.href && originOf(f.href) !== hv.origin) q.command += `\nLook twice: This link leaves ${shownOrigin(hv.origin)}.`;
    const yes = await askPerson(hv, { ...q, kind: "hv-act", op });
    if (!yes) {
      note(hv, { op, target: label(f), url: pageUrl.split(/[?#]/)[0], ok: false, approvedBy: "you said no" });
      return fail("The person did not allow this. Nothing was done.");
    }
    if (!mine()) return fail("The handover was stopped, paused or ended while the person was answering. Nothing was done.");
    // The page may have moved while the person read the question: find it again, and refuse if it is not what they were shown.
    const again = await kit.find(tab, a.ref, mode, a.value ?? "");
    if (again.problem) return again.problem;
    const g = again.found;
    if (g.name !== f.name || g.href !== f.href || g.form !== f.form || neverTarget(g)) return fail("The page changed while the person was answering, so nothing was done. Read the tab again.");
    if (now() - hv.personAt < PERSON_QUIET_MS) return fail("The person started using the tab while you waited. Nothing was done; try again in a moment.");
    const before = tab.contents.getURL();
    if (g.href && originOf(g.href) === hv.origin) hv.approvedTarget = { url: g.href, until: now() + 10_000 };
    else if (g.form && originOf(g.form) === hv.origin) hv.approvedTarget = { url: g.form, until: now() + 10_000 };
    let refused;
    if (op === "select") {
      let done;
      try {
        done = await kit.inWorld(tab, chooseOption(a.ref, tab.snap, a.value));
      } catch (err) {
        return fail(`The page could not be used: ${err.message}`);
      }
      if (!done || done.error) return fail(kit.whyNot(done ?? {}));
    } else if (op === "click") {
      refused = await kit.perform(tab, a.ref, [() => kit.send(tab, kit.clickEvents(g.x, g.y))], { alive: mine });
    } else if (op === "type") {
      refused = await kit.perform(tab, a.ref, [
        () => kit.send(tab, kit.clickEvents(g.x, g.y)),
        () => kit.inWorld(tab, selectContents(a.ref, tab.snap)).catch(() => {}),
        () => kit.send(tab, kit.keyEvents(a.text)),
      ], { alive: mine });
    } else {
      refused = await kit.perform(tab, a.ref, [() => kit.send(tab, kit.clickEvents(g.x, g.y)), () => kit.send(tab, kit.keyEvents("\n"))], { alive: mine });
    }
    if (refused) {
      note(hv, { op, target: label(f), url: pageUrl.split(/[?#]/)[0], ok: false, approvedBy: "you, but the page changed" });
      return fail(refused);
    }
    await kit.settle(tab);
    hv.approvedTarget = null;
    note(hv, { op, target: label(f), url: pageUrl.split(/[?#]/)[0], ok: true, approvedBy: "you (Needs you)", ...(op === "type" ? { typed: String(a.text).length } : {}) });
    if (!mine()) return fail("The handover was stopped, paused or ended while this ran. Nothing is returned.");
    const now_ = tab.contents.getURL();
    return plain(`tab ${tab.id}: done.${now_ !== before ? " The page changed: read it again." : ""}\n\n${fencePage(JSON.stringify({ url: shownUrl(now_), title: oneLine(tab.title, 200) }, null, 2))}`);
  }

  const label = (f) => `${oneLine(f.role || f.tag || "element", 20)} ${JSON.stringify(oneLine(f.name, 80))}`;

  async function navigate(hv, { url }, mine) {
    if (!hv.actions.take()) return fail("Too many requests in a minute. Each one asks the person: wait, and make fewer.");
    const tab = hv.tab;
    let u;
    try {
      u = new URL(url);
    } catch {
      return fail("That is not a web address.");
    }
    if (u.origin !== hv.origin) return fail(`Only addresses on ${shownOrigin(hv.origin)} can be opened in this tab. Another site is refused.`);
    const verdict = agentNavigation(u.href, { settings: navSettings() });
    if (!verdict.ok) return fail(`Not opened: ${verdict.why}`);
    const never = neverPage({ url: u.href });
    if (never) return fail(never.why);
    const pageUrl = tab.contents.getURL() || tab.url;
    const q = actionQuestion({ taskName: name(hv), op: "navigate", pageUrl, origin: hv.origin, address: u.href });
    const yes = await askPerson(hv, { ...q, kind: "hv-act", op: "navigate" });
    if (!yes) {
      note(hv, { op: "navigate", url: u.href.split(/[?#]/)[0], ok: false, approvedBy: "you said no" });
      return fail("The person did not allow this. Nothing was opened.");
    }
    if (!mine()) return fail("The handover was stopped, paused or ended while the person was answering. Nothing was opened.");
    hv.approvedTarget = { url: u.href, until: now() + 15_000 };
    tab.loading = true;
    tab.contents.loadURL(u.href).catch(() => {});
    await kit.settle(tab, 20_000);
    hv.approvedTarget = null;
    note(hv, { op: "navigate", url: u.href.split(/[?#]/)[0], ok: true, approvedBy: "you (Needs you)" });
    if (!mine()) return fail("The handover was stopped, paused or ended while this ran. Nothing is returned.");
    return plain(`tab ${tab.id}: opened.\n\n${fencePage(JSON.stringify({ url: shownUrl(tab.contents.getURL()), title: oneLine(tab.title, 200) }, null, 2))}`);
  }

  // ── The person's calls ─────────────────────────────────────────────

  /** The person's own words: Stop, take the tab back, answer the sign-out offer. */
  async function act_(spec) {
    const s = spec && typeof spec === "object" ? spec : {};
    const hv = all.get(String(s.id ?? "")) ?? byTask.get(String(s.taskId ?? ""));
    if (!hv) return { error: "that handover is gone" };
    switch (s.action) {
      case "stop":
        await end(hv, "stop", { offer: false });
        return {};
      case "takeBack":
        await end(hv, "take-back", { offer: true });
        return {};
      case "signOut":
        await signOut(hv.id, s.yes === true);
        return {};
      case "pause":
        pause(hv, "you paused it");
        return {};
      default:
        return { error: "unknown action" };
    }
  }

  /** Stop, from anywhere in this process: the first thing it does is revoke. Everything of every task, or one task's. */
  async function stopAll(taskId = null) {
    for (const hv of [...byTask.values()]) if (taskId === null || hv.taskId === String(taskId)) await end(hv, "stop", { offer: false });
  }

  /** The task ended: its handover goes with it, at once. */
  async function endTask(taskId) {
    const hv = byTask.get(String(taskId));
    if (hv) await end(hv, "task-ended", { offer: false });
  }

  async function close() {
    for (const hv of [...byTask.values()]) {
      clearTimers(hv);
      hv.sid = null;
      hv.epoch += 1;
      kit.dropHeld((f) => f.handover === hv.id);
      if (hv.tab) kit.destroyTab(hv.tab);
      hv.tab = null;
      hv.state = "ended";
      await wipe(hv);
    }
    byTask.clear();
  }

  return {
    view,
    viewOf,
    refusalFor,
    startDescribe,
    start,
    armDescribe,
    arm,
    call,
    status,
    tools: HANDOVER_TOOLS,
    act: act_,
    stopAll,
    endTask,
    close,
    pause,
    connectionGone,
    connectionRefused,
    holds,
    boundSid,
    isMarked: (taskId) => markedTasks.has(String(taskId)),
    personInput,
    forTab: (tab) => tab?.hv ?? null,
    of: (taskId) => byTask.get(String(taskId)) ?? null,
    isLive: () => [...byTask.values()].some(live),
    /** For "What was done in your name": the task's actions, newest first, and the note about what went to the vendor. */
    record(taskId) {
      const r = records.get(String(taskId));
      const agent = taskInfo(taskId)?.agent ?? null;
      if (!r) return { empty: true };
      return { empty: false, entries: [...r.entries].reverse(), reads: r.reads, chars: r.chars, vendor: vendorNote({ agent, reads: r.reads, chars: r.chars, sites: [...r.sites.keys()].map((o) => shownOrigin(o)) }) };
    },
    /** For checks. */
    handovers: () => [...all.values()],
    cleanText: cleanPageText,
  };
}

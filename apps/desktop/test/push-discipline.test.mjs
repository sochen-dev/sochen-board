/**
 * A read never sends the windows their state. A page that asks for the
 * timeline (or anything else) each time it is sent state would otherwise
 * keep the app busy forever: send, ask, send again. index.mjs registers
 * reads with handle() and changes with mutation(); this checks the split
 * from the source, since index.mjs needs Electron to load.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../main/index.mjs", import.meta.url), "utf8");

/** The body of `function name(` up to the next function at the top level. */
function body(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `no function ${name}`);
  const end = source.indexOf("\n}\n", start);
  return source.slice(start, end);
}

// Channels that only read: none of them may change what a window shows.
const READS = new Set([
  "task:openFolder", "task:openIn", "task:openPreview", "task:thread", "task:diff", "confirm:begin", "passkey:addBegin",
  "timeline", "switcher", "switcher:leftOff", "ui:enter", "ui:set", "ui:last", "workflows:list", "integrations:list",
  "integrations:sendTest", "integrations:browse", "integrations:item", "run:checkpoints", "repo:inspect", "files:pick",
  "team:savePatch", "team:copyResult", "agents:describe", "agents:openDocs", "copy", "hooks:plan", "needs:all", "task:copyFileDiff",
  "app:openLicences", "app:openReleases", "git:openInstall", "workflows:example", "handoff:draft", "handoff:get",
  "ci:task", "ci:repo", "ci:openLink", "slack:preview", "slack:confirm", "slack:task", "task:switchPreview", "slack:app", "slack:offer", "slack:status",
  // Sochen Cloud: reads, and a terminal that streams to its own channel (cloud-terminal), never the board's state.
  "cloud:view", "cloud:credits", "cloud:computer", "cloud:terminal:open", "cloud:terminal:input", "cloud:terminal:resize", "cloud:terminal:close", "cloud:openLink",
  // A card's link, and an MCP App view's own channels: what they change is not what the windows are sent.
  "card:openLink", "mcpApp:open", "mcpApp:call", "mcpApp:close", "mcpApp:openLink",
  // The browser pushes its own state to its own page (browser.mjs), never the board's.
  "browser:state", "browser:open", "browser:do", "browser:bounds", "browser:answer", "browser:settings", "browser:history",
  "agentbrowser:do", "agentbrowser:bounds", "agentbrowser:settings", "agentbrowser:record", "handover:record",
]);

test("a teammate's request, a handoff and the inbox are answered only from the main window", () => {
  // needs:act and handoff:accept check which window asks, in the main process, not on the page's word.
  assert.match(source, /ipcMain\.handle\("needs:act",[\s\S]{0,400}event\.sender === full\.webContents/);
  assert.match(source, /ipcMain\.handle\("handoff:accept",[\s\S]{0,300}event\.sender !== full\.webContents/);
  assert.match(body("act"), /\(source === "team" \|\| source === "inbox" \|\| source === "slack" \|\| source === "crew"\) && !fromWindow/);
  assert.match(source, /\{ \.\.\.\(payload \?\? \{\}\), fromWindow \}/, "the page cannot claim to be the window");
});

test("a start from a Slack mention is made only from the main window, and approvals of a Slack-steered turn too", () => {
  assert.match(source, /ipcMain\.handle\("slack:offer:start",[\s\S]{0,300}event\.sender !== full\.webContents/);
  assert.match(body("act"), /source === "task" && !fromWindow[\s\S]{0,200}inbox\?\.steered\(id\)/);
});

test("handle() itself never pushes state; mutation() does, after the change", () => {
  assert.doesNotMatch(body("handle"), /pushState\(/);
  assert.match(body("mutation"), /await fn\(\.\.\.args\);\s*pushState\(\);/);
});

test("Sochen Cloud channels answer only the main window's top-level page, and a link with a user part never opens", () => {
  assert.match(body("handle"), /channel\.startsWith\("cloud:"\)[\s\S]{0,200}event\.senderFrame === event\.sender\.mainFrame[\s\S]{0,120}event\.sender === full\.webContents/);
  assert.match(source, /handle\("cloud:openLink"[\s\S]{0,900}target\.username \|\| target\.password/);
  assert.match(source, /handle\("cloud:openLink"[\s\S]{0,1800}\$\{target\.host\}/);
});

test("ipcMain itself is only ever given handle and on", () => {
  assert.deepEqual([...new Set([...source.matchAll(/ipcMain\.(\w+)\(/g)].map((m) => m[1]))].sort(), ["handle", "on"]);
});

test("every channel registered with handle() is a read, and every read is registered with handle()", () => {
  const handled = [...source.matchAll(/(?<!\.)\bhandle\("([^"]+)"/g)].map((m) => m[1]);
  const mutations = [...source.matchAll(/(?<!\.)\bmutation\("([^"]+)"/g)].map((m) => m[1]);
  assert.ok(handled.length > 10 && mutations.length > 10);
  for (const channel of handled) assert.ok(READS.has(channel), `${channel} is registered as a read; if it changes state, use mutation()`);
  for (const channel of mutations) assert.ok(!READS.has(channel), `${channel} is a read but pushes state`);
});

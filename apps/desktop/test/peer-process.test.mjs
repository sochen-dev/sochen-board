/**
 * Which program is on the other end of a connection to the board's tools (main/peer-process.mjs): the parsing, with a fake /proc,
 * and once for real, with a child process and the socket it opens to a server here.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { createPeerCheck, descendsFrom, parentOf, parseNetTcp } from "../main/peer-process.mjs";

test("the kernel's tables are read: ports from /proc/net/tcp, the parent from /proc/<pid>/stat even when the name holds brackets", () => {
  const rows = parseNetTcp("  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:C350 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0\n");
  assert.deepEqual(rows, [{ localAddr: "0100007F", remoteAddr: "0100007F", localPort: 0xc350, remotePort: 0x1f90, inode: "12345" }]);
  assert.equal(parentOf("812 (a) b)) S 77 812 812 0 -1"), 77);
});

const fakeProc = ({ tcp, fds, stats }) => ({
  readFile: async (p) => {
    if (p === "/proc/net/tcp") return tcp;
    const m = /^\/proc\/(\d+)\/stat$/.exec(p);
    if (m && stats[m[1]] !== undefined) return `${m[1]} (x) S ${stats[m[1]]} 1 1 0`;
    throw new Error("ENOENT");
  },
  readdir: async (p) => {
    if (p === "/proc") return [...Object.keys(fds), "self"];
    const m = /^\/proc\/(\d+)\/fd$/.exec(p);
    if (m && fds[m[1]]) return Object.keys(fds[m[1]]);
    throw new Error("EACCES");
  },
  readlink: async (p) => {
    const m = /^\/proc\/(\d+)\/fd\/(.+)$/.exec(p);
    return fds[m[1]][m[2]];
  },
});
const tcp = (inode) => `h\n 0: 0100007F:C350 0100007F:1F90 01 00000000:00000000 00:00000000 00000000 1000 0 ${inode} 1\n`;

test("a connection held by the agent or a process under it is ok; one held by any other program is foreign; what cannot be seen is unknown", async () => {
  const socket = { remotePort: 0xc350, localPort: 0x1f90, remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" };
  const stats = { 100: 1, 200: 100, 300: 1 };
  const agent = (id) => (id === "T" ? 100 : null);
  const run = (fds) => createPeerCheck({ agentPid: agent, proc: fakeProc({ tcp: tcp(555), fds, stats }), platform: "linux" })({ socket, taskId: "T" });
  assert.equal(await run({ 100: { 7: "socket:[555]" } }), "ok", "the agent itself");
  assert.equal(await run({ 200: { 7: "socket:[555]" } }), "ok", "a process under it");
  assert.equal(await run({ 300: { 7: "socket:[555]" } }), "foreign", "a program that only read the token");
  assert.equal(await run({ 100: { 7: "socket:[555]" }, 300: { 9: "socket:[555]" } }), "foreign", "shared with a stranger");
  assert.equal(await run({ 100: { 7: "socket:[1]" } }), "unknown", "no one holds it that can be seen");
  const noAgent = createPeerCheck({ agentPid: () => null, proc: fakeProc({ tcp: tcp(555), fds: { 100: { 7: "socket:[555]" } }, stats }), platform: "linux" });
  assert.equal(await noAgent({ socket, taskId: "T" }), "unknown");
  assert.equal(await createPeerCheck({ agentPid: agent, platform: "win32" })({ socket, taskId: "T" }), "unknown");
  assert.equal(await descendsFrom(200, 100, fakeProc({ tcp: "", fds: {}, stats })), true);
  assert.equal(await descendsFrom(300, 100, fakeProc({ tcp: "", fds: {}, stats })), false);
});

test("for real on this computer: a child process that connects here is seen as that child, and a stranger's pid is foreign", { skip: process.platform !== "linux" }, async (t) => {
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const port = server.address().port;
  const child = spawn(process.execPath, ["-e", `require("net").connect(${port}, "127.0.0.1", () => setTimeout(() => process.exit(0), 3000))`], { stdio: "ignore" });
  t.after(() => child.kill());
  const stranger = spawn("sleep", ["5"], { stdio: "ignore" });
  t.after(() => stranger.kill());
  const socket = await new Promise((r) => server.once("connection", r));
  assert.equal(await createPeerCheck({ agentPid: () => child.pid })({ socket, taskId: "x" }), "ok");
  assert.equal(await createPeerCheck({ agentPid: () => stranger.pid })({ socket, taskId: "x" }), "foreign");
});

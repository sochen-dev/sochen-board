/**
 * Which program is on the other end of a connection to the board's tools, on Linux, from /proc: the connecting socket's
 * inode in /proc/net/tcp, the processes that hold that inode in /proc/<pid>/fd, and whether each is the agent the board
 * started or a process under it (/proc/<pid>/stat gives the parent).
 *
 * It is a second check beside "exactly one connection was ever opened for this task's token": together they leave a
 * program that merely read the token (from ~/.sochen/mcp-<id>.json or the agent's environment) outside the agent's own
 * process tree unable to be the connection a tab is handed to. It does not stop a program the agent itself runs: that is
 * a command, and it asks.
 *
 * Verdicts: "ok" (every holder of the socket is the agent or under it), "foreign" (one is not), "unknown" (the board could
 * not tell: no /proc, no agent process id, a socket it could not find). A handover treats "unknown" as a refusal.
 */
import { readFile, readdir, readlink } from "node:fs/promises";

/** 127.0.0.1 as /proc/net/tcp writes it (little-endian hex). */
const LOOPBACK = "0100007F";

export const realProc = { readFile: (p) => readFile(p, "utf8"), readdir: (p) => readdir(p), readlink: (p) => readlink(p) };

/** /proc/net/tcp's rows: `{ localPort, remotePort, inode }`. */
export function parseNetTcp(text) {
  const rows = [];
  for (const line of String(text ?? "").split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10) continue;
    const port = (addr) => Number.parseInt(String(addr).split(":")[1] ?? "", 16);
    rows.push({ localAddr: String(f[1]).split(":")[0].toUpperCase(), remoteAddr: String(f[2]).split(":")[0].toUpperCase(), localPort: port(f[1]), remotePort: port(f[2]), inode: f[9] });
  }
  return rows;
}

/** The parent of a process from the text of /proc/<pid>/stat (the name in it may hold spaces and brackets, so the last ")" is found first). */
export function parentOf(stat) {
  const text = String(stat ?? "");
  const rest = text.slice(text.lastIndexOf(")") + 1).trim().split(/\s+/);
  const ppid = Number.parseInt(rest[1] ?? "", 10);
  return Number.isInteger(ppid) ? ppid : null;
}

/** Whether `pid` is `ancestor` or has it among its parents. */
export async function descendsFrom(pid, ancestor, proc = realProc) {
  let at = pid;
  for (let i = 0; i < 64 && at && at > 1; i++) {
    if (at === ancestor) return true;
    try {
      at = parentOf(await proc.readFile(`/proc/${at}/stat`));
    } catch {
      return false;
    }
  }
  return at === ancestor;
}

/** The processes that hold a socket with this inode (those whose descriptors this process may read). */
export async function holdersOf(inode, proc = realProc) {
  const out = [];
  const want = `socket:[${inode}]`;
  let pids = [];
  try {
    pids = (await proc.readdir("/proc")).filter((n) => /^\d+$/.test(n));
  } catch {
    return null;
  }
  for (const pid of pids) {
    let fds;
    try {
      fds = await proc.readdir(`/proc/${pid}/fd`);
    } catch {
      continue; // gone, or another user's
    }
    for (const fd of fds) {
      try {
        if ((await proc.readlink(`/proc/${pid}/fd/${fd}`)) === want) {
          out.push(Number(pid));
          break;
        }
      } catch {
        // the descriptor closed meanwhile
      }
    }
  }
  return out;
}

/**
 * `agentPid(taskId)` is the agent process's id now, or null. The returned function takes `{ socket, taskId }` for an HTTP
 * request's socket and resolves to "ok", "foreign" or "unknown".
 */
export function createPeerCheck({ agentPid, proc = realProc, platform = process.platform }) {
  return async function peerCheck({ socket, taskId }) {
    if (platform !== "linux") return "unknown";
    const agent = agentPid?.(taskId);
    if (!agent || !socket?.remotePort || !socket?.localPort) return "unknown";
    let rows;
    try {
      rows = parseNetTcp(await proc.readFile("/proc/net/tcp"));
    } catch {
      return "unknown";
    }
    // The client's end of the connection: both addresses (the server listens on 127.0.0.1 only) and both ports, and one row only:
    // another address with the same source port is another connection.
    const loop = (a) => String(a ?? "").replace(/^::ffff:/, "") === "127.0.0.1";
    if (!loop(socket.remoteAddress) || !loop(socket.localAddress)) return "unknown";
    const matches = rows.filter((r) => r.localAddr === LOOPBACK && r.remoteAddr === LOOPBACK && r.localPort === socket.remotePort && r.remotePort === socket.localPort && r.inode !== "0");
    if (matches.length !== 1) return "unknown";
    const mine = matches[0];
    const holders = await holdersOf(mine.inode, proc);
    if (!holders?.length) return "unknown";
    for (const pid of holders) if (!(await descendsFrom(pid, agent, proc))) return "foreign";
    return "ok";
  };
}

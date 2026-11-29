/**
 * The command Claude Code runs for each of Sochen Board's hooks.
 *
 * Claude Code hands the hook's JSON on stdin. This script forwards it to
 * the app only at the port named in `~/.sochen/claude-hook.json`, which
 * the app writes (owner-only) each time it starts listening, on a random
 * port with a fresh token, and removes when it stops. It prints the
 * app's answer only when that answer proves it knows the same token.
 *
 * Whenever anything is off (no file, a file someone else could write,
 * the app gone, no answer, an answer it cannot check), it prints nothing
 * and exits 0: Claude Code then carries on exactly as if Sochen Board were
 * not there. It never decides anything itself and never sends anything
 * to a port it did not read from that file.
 *
 * It runs as its own process from the unpacked copy, so it imports only
 * node: modules.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_INPUT = 2_000_000;
const MAX_ANSWER = 1_000_000;

/** The proof each side adds: an HMAC over the direction, a nonce and the body. */
export function hookMac(token, direction, nonce, body) {
  const digest = createHash("sha256").update(body).digest("hex");
  return createHmac("sha256", String(token)).update(`${direction}\n${nonce}\n${digest}`).digest("hex");
}

const same = (a, b) => {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Which run of a process `pid` is, so a pid the system hands to another
 * program after a crash is not taken for the app: on Linux the boot id and
 * the process's start time in clock ticks (/proc/<pid>/stat, field 22).
 * Elsewhere there is no cheap way from node: alone (Windows' creation time
 * needs a PowerShell or WMI call per hook), so this is null and only the
 * live-pid check and the answer's HMAC stand; a squatter on the port can
 * then read a hook's body after a crash and a pid reuse, but cannot answer.
 */
export function processStamp(pid, { platform = process.platform, read = (f) => readFileSync(f, "utf8") } = {}) {
  if (platform !== "linux") return null;
  try {
    const boot = read("/proc/sys/kernel/random/boot_id").trim();
    const stat = read(`/proc/${pid}/stat`);
    // The command name (field 2) is in parentheses and may hold spaces or ")".
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return boot && /^\d+$/.test(start ?? "") ? `${boot}:${start}` : null;
  } catch {
    return null;
  }
}

/** Where the app says it listens, or null when there is nothing to trust. */
export function readEndpoint(file = join(homedir(), ".sochen", "claude-hook.json")) {
  try {
    const info = lstatSync(file);
    if (!info.isFile()) return null;
    // On POSIX the file must be ours and closed to everyone else.
    if (process.platform !== "win32") {
      if (typeof process.getuid === "function" && info.uid !== process.getuid()) return null;
      if (info.mode & 0o077) return null;
    }
    const { port, token, pid, started } = JSON.parse(readFileSync(file, "utf8"));
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
    if (typeof token !== "string" || token.length < 32) return null;
    if (!Number.isInteger(pid) || pid < 1) return null;
    // A file left by an app that is no longer running is stale.
    // (The app runs as this user, so a pid owned by anyone else is stale too.)
    process.kill(pid, 0);
    // So is one whose pid now belongs to another program: the app wrote when it started.
    if (started != null && processStamp(pid) !== started) return null;
    return { port, token };
  } catch {
    return null;
  }
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    process.stdin.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_INPUT) chunks.push(chunk);
    });
    process.stdin.on("end", () => resolve(size <= MAX_INPUT ? Buffer.concat(chunks) : null));
    process.stdin.on("error", () => resolve(null));
  });
}

/** Post the hook to the app; resolves to the answer to print, or "" for none. */
export function forward({ port, token }, body) {
  return new Promise((resolve) => {
    const nonce = randomBytes(16).toString("hex");
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/hooks/claude",
        method: "POST",
        agent: false, // no kept-alive socket holding the process open
        headers: {
          "content-type": "application/json",
          "content-length": body.length,
          "x-sochen-nonce": nonce,
          "x-sochen-mac": hookMac(token, "request", nonce, body),
        },
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size <= MAX_ANSWER) chunks.push(chunk);
        });
        res.on("end", () => {
          const answer = Buffer.concat(chunks);
          if (res.statusCode !== 200 || size > MAX_ANSWER) return resolve("");
          if (!same(res.headers["x-sochen-mac"], hookMac(token, "response", nonce, answer))) return resolve("");
          try {
            const parsed = JSON.parse(answer.toString("utf8"));
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Object.keys(parsed).length) return resolve("");
            resolve(JSON.stringify(parsed));
          } catch {
            resolve("");
          }
        });
        res.on("error", () => resolve(""));
      },
    );
    req.on("error", () => resolve(""));
    req.end(body);
  });
}

async function main() {
  const body = await readStdin();
  const endpoint = body && readEndpoint();
  const answer = endpoint ? await forward(endpoint, body) : "";
  if (answer) process.stdout.write(`${answer}\n`);
  process.exitCode = 0;
}

// Run only as a script, not when the app or a test imports the helpers.
const invoked = process.argv[1] && import.meta.url.endsWith(String(process.argv[1]).replace(/\\/g, "/").split("/").pop());
if (invoked) main().catch(() => (process.exitCode = 0));

/**
 * Where Claude Code's hooks reach the app: http://127.0.0.1:<random port>/hooks/claude.
 *
 * The person's Claude Code settings run a command (sochen-claude-hook.mjs),
 * never an address, so the port can be random and the token fresh each
 * time this listens. Both go into `~/.sochen/claude-hook.json` (with the
 * pid and, on Linux, when this process started), owner-only,
 * written atomically, and removed when this stops. Each request carries an
 * HMAC of its body under that token (the token itself never travels), and
 * each answer carries one too, so the command trusts only this process.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { hookMac, processStamp } from "./sochen-claude-hook.mjs";

/** The file the hook command reads; under ~/.sochen like the app's other per-run files. */
export const hookEndpointFile = (home = homedir()) => join(home, ".sochen", "claude-hook.json");

const same = (a, b) => {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Write the endpoint file: owner-only (0600 in a 0700 folder; on Windows
 * the folder is in the person's profile, which only they, SYSTEM and
 * administrators can read), through a temp file and a rename.
 */
export async function publishEndpoint(file, { port, token, pid = process.pid, started = processStamp(pid) }) {
  const dir = join(file, "..");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  // `started` names this run of the process (Linux), so a reused pid is not taken for the app.
  await writeFile(temp, JSON.stringify({ port, token, pid, ...(started ? { started } : {}) }), { mode: 0o600, flag: "wx" });
  await chmod(temp, 0o600);
  await rename(temp, file);
}

/** Remove the endpoint file, but only if it is still this process's. Sync, so it runs on quit. */
export function withdrawEndpoint(file, pid = process.pid) {
  try {
    if (JSON.parse(readFileSync(file, "utf8")).pid !== pid) return;
    rmSync(file, { force: true });
  } catch {
    // gone already, or not ours to remove
  }
}

export function startHookServer({ token, external, file = hookEndpointFile(), log = () => {} }) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/hooks/claude" || req.method !== "POST") return res.writeHead(404).end();
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 2_000_000) return res.writeHead(413).end();
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    const nonce = String(req.headers["x-sochen-nonce"] ?? "");
    if (!/^[0-9a-f]{32}$/.test(nonce) || !same(req.headers["x-sochen-mac"], hookMac(token, "request", nonce, body))) {
      return res.writeHead(403).end();
    }
    let answer = {};
    try {
      answer = (await external.handle(JSON.parse(body.toString("utf8") || "{}"))) ?? {};
    } catch (err) {
      log(`hook failed: ${err.message}`);
      // An empty answer lets Claude Code carry on as if Sochen Board were not there.
    }
    const out = Buffer.from(JSON.stringify(answer));
    res.writeHead(200, { "content-type": "application/json", "x-sochen-mac": hookMac(token, "response", nonce, out) }).end(out);
  });
  // A permission or a Stop with tests to run may take a while to answer.
  server.requestTimeout = 0;
  server.headersTimeout = 30_000;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", async () => {
      try {
        await publishEndpoint(file, { port: server.address().port, token });
      } catch (err) {
        server.close();
        return reject(err);
      }
      const close = server.close.bind(server);
      server.close = (cb) => {
        withdrawEndpoint(file);
        return close(cb);
      };
      resolve(server);
    });
  });
}

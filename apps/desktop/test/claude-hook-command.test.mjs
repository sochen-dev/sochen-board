/**
 * The command Claude Code runs for Sochen Board's hooks: it talks only to
 * the port named in the owner-only endpoint file, trusts only an answer
 * signed with that file's token, and otherwise prints nothing and exits 0.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hookEndpointFile, startHookServer } from "../main/hook-server.mjs";
import { processStamp } from "../main/sochen-claude-hook.mjs";

const SCRIPT = fileURLToPath(new URL("../main/sochen-claude-hook.mjs", import.meta.url));
const posix = process.platform !== "win32";
const linux = process.platform === "linux";
const input = { hook_event_name: "PermissionRequest", session_id: "s-1", tool_name: "Bash", tool_input: { command: "ls" } };

function runHook(home, payload = input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], { env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

/** A listener that is not the app: it records what reaches it and answers "allow". */
async function squatter() {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push({ headers: req.headers, url: req.url, body });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, seen, port: server.address().port };
}

async function home() {
  const dir = await mkdtemp(join(tmpdir(), "sochen-hookcmd-"));
  await mkdir(join(dir, ".sochen"), { recursive: true });
  return dir;
}

async function writeEndpoint(dir, info, mode = 0o600) {
  const file = hookEndpointFile(dir);
  await writeFile(file, JSON.stringify(info), { mode });
  await chmod(file, mode);
}

const deadPid = () =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", ""]);
    child.on("close", () => resolve(child.pid));
  });

test("with no endpoint file the hook prints nothing and exits 0", async () => {
  const dir = await home();
  const { code, stdout } = await runHook(dir);
  assert.equal(code, 0);
  assert.equal(stdout, "");
});

test("a stale endpoint file (the app is gone) sends nothing, even with a listener on that port", async () => {
  const dir = await home();
  const s = await squatter();
  try {
    await writeEndpoint(dir, { port: s.port, token: randomBytes(32).toString("hex"), pid: await deadPid() });
    const { code, stdout } = await runHook(dir);
    assert.equal(code, 0);
    assert.equal(stdout, "");
    assert.equal(s.seen.length, 0);
  } finally {
    s.server.close();
  }
});

test("a process stamp names one run of a pid: boot id and start time, read past any name", () => {
  // Field 2 is the command name in parentheses, which may itself hold spaces and ")".
  const files = {
    "/proc/sys/kernel/random/boot_id": "6f1c0d2e-boot\n",
    "/proc/42/stat": "42 (we ird) (name) S 1 42 42 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 987654 1000 10 18446744073709551615\n",
  };
  const read = (f) => {
    if (!(f in files)) throw new Error("ENOENT");
    return files[f];
  };
  assert.equal(processStamp(42, { platform: "linux", read }), "6f1c0d2e-boot:987654");
  assert.equal(processStamp(43, { platform: "linux", read }), null, "a pid that is gone has no stamp");
  assert.equal(processStamp(42, { platform: "darwin", read }), null);
  assert.equal(processStamp(42, { platform: "win32", read }), null);
  if (linux) assert.match(processStamp(process.pid), /^[0-9a-f-]+:\d+$/);
});

test("an endpoint file whose pid now belongs to another run is stale, even with that pid alive", async () => {
  const dir = await home();
  const s = await squatter();
  try {
    // This test's own pid is alive, but the file says it was another run of it.
    await writeEndpoint(dir, { port: s.port, token: randomBytes(32).toString("hex"), pid: process.pid, started: "another-boot:1" });
    const { code, stdout } = await runHook(dir);
    assert.equal(code, 0);
    assert.equal(stdout, "");
    assert.equal(s.seen.length, 0);
    if (linux) {
      // The stamp of this very run is trusted as far as the port (the answer's HMAC still decides).
      await writeEndpoint(dir, { port: s.port, token: randomBytes(32).toString("hex"), pid: process.pid, started: processStamp(process.pid) });
      await runHook(dir);
      assert.equal(s.seen.length, 1);
    }
  } finally {
    s.server.close();
  }
});

test("an answer that is not signed with the file's token is never printed, and the token never travels", async () => {
  const dir = await home();
  const s = await squatter();
  const token = randomBytes(32).toString("hex");
  try {
    await writeEndpoint(dir, { port: s.port, token, pid: process.pid });
    const { code, stdout } = await runHook(dir);
    assert.equal(code, 0);
    assert.equal(stdout, "");
    assert.equal(s.seen.length, 1);
    assert.doesNotMatch(JSON.stringify(s.seen[0]), new RegExp(token));
  } finally {
    s.server.close();
  }
});

test("an endpoint file others could write is ignored", { skip: !posix && "file modes are POSIX" }, async () => {
  const dir = await home();
  const s = await squatter();
  try {
    await writeEndpoint(dir, { port: s.port, token: randomBytes(32).toString("hex"), pid: process.pid }, 0o644);
    const { stdout } = await runHook(dir);
    assert.equal(stdout, "");
    assert.equal(s.seen.length, 0);
  } finally {
    s.server.close();
  }
});

test("the app's own listener answers through the hook, and once it stops the hook goes quiet", async () => {
  const dir = await home();
  const file = hookEndpointFile(dir);
  const got = [];
  const answer = { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "no" } } };
  const external = { handle: async (payload) => (got.push(payload), answer) };
  const server = await startHookServer({ token: randomBytes(32).toString("hex"), external, file });
  assert.equal(server.address().address, "127.0.0.1");
  assert.notEqual(server.address().port, 47821);
  if (posix) assert.equal((await stat(file)).mode & 0o777, 0o600);
  // On Linux the file also names this run of the app's process.
  if (linux) assert.equal(JSON.parse(await readFile(file, "utf8")).started, processStamp(process.pid));
  const { code, stdout } = await runHook(dir);
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout), answer);
  assert.deepEqual(got, [input]);
  // A request without the token's proof is refused.
  const res = await fetch(`http://127.0.0.1:${server.address().port}/hooks/claude`, { method: "POST", body: "{}" });
  assert.equal(res.status, 403);
  await new Promise((r) => server.close(r));
  assert.equal(existsSync(file), false);
  const after = await runHook(dir);
  assert.equal(after.code, 0);
  assert.equal(after.stdout, "");
});

test("an empty answer from the app prints nothing (no decision)", async () => {
  const dir = await home();
  const server = await startHookServer({ token: randomBytes(32).toString("hex"), external: { handle: async () => ({}) }, file: hookEndpointFile(dir) });
  try {
    const { code, stdout } = await runHook(dir);
    assert.equal(code, 0);
    assert.equal(stdout, "");
  } finally {
    server.close();
  }
});

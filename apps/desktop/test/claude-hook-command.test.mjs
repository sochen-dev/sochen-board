/**
 * The command Claude Code runs for Sochen Board's hooks: it talks only to
 * the port named in the owner-only endpoint file, trusts only an answer
 * signed with that file's token, and otherwise prints nothing and exits 0.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hookEndpointFile, startHookServer } from "../main/hook-server.mjs";

const SCRIPT = fileURLToPath(new URL("../main/sochen-claude-hook.mjs", import.meta.url));
const posix = process.platform !== "win32";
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

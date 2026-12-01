/**
 * Smoke test of a packaged build: start it with a fresh profile and wait
 * for the main process's ready line, then stop it. Exit 0 when it got
 * there, 1 when it exited, crashed or took too long (its output is
 * printed then).
 *
 *   node scripts/smoke.mjs <program> [--timeout 120]
 *
 * <program> is the AppImage, linux-unpacked/sochen-board or
 * win-unpacked/Sochen Board.exe. On Linux run it under a display
 * (xvfb-run -a). The profile is a new temporary folder: its own data
 * folder (--user-data-dir), home and config folders, so nothing of the
 * machine's is read or changed. `--no-sandbox` because CI runners (and
 * Ubuntu 24.04's AppArmor) refuse Chromium's sandbox to an AppImage.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const READY = /\[sochen\] ready\b/;

/** The environment and arguments for a run with a profile under `dir`. */
export function smokeLaunch(program, dir, { platform = process.platform, env = process.env } = {}) {
  const home = join(dir, "home");
  const profile = {
    ...env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    // An AppImage without FUSE (CI runners have none) unpacks itself and runs.
    APPIMAGE_EXTRACT_AND_RUN: "1",
    // Never a dev server, whatever the runner's environment says.
    VITE_DEV_SERVER_URL: "",
  };
  // The login shell is not read in a smoke run: it is the runner's, not a person's.
  delete profile.SHELL;
  const args = [`--user-data-dir=${join(dir, "data")}`];
  if (platform === "linux") args.push("--no-sandbox", "--disable-gpu");
  return { command: resolve(program), args, env: profile };
}

function stop(child) {
  if (child.exitCode !== null) return;
  if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
  else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  }
}

export async function smoke(program, { timeoutMs = 120_000, log = (line) => process.stdout.write(line) } = {}) {
  if (!existsSync(program)) throw new Error(`${program} does not exist`);
  const dir = await mkdtemp(join(tmpdir(), "sochen-smoke-"));
  const { command, args, env } = smokeLaunch(program, dir);
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
  let output = "";
  const result = await new Promise((done) => {
    const timer = setTimeout(() => done({ ok: false, why: `no ready line in ${Math.round(timeoutMs / 1000)} s` }), timeoutMs);
    const read = (chunk) => {
      output += chunk;
      if (READY.test(output)) {
        clearTimeout(timer);
        done({ ok: true });
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("error", (err) => {
      clearTimeout(timer);
      done({ ok: false, why: err.message });
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      done({ ok: READY.test(output), why: `exited (${signal ?? code}) before it was ready` });
    });
  });
  stop(child);
  await new Promise((r) => setTimeout(r, 1_500));
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => {});
  if (!result.ok) log(`${output}\n`);
  else log(`${output.split(/\r?\n/).find((l) => READY.test(l))}\n`);
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const program = process.argv[2];
  const at = process.argv.indexOf("--timeout");
  const timeoutMs = (at > 0 ? Number(process.argv[at + 1]) : 120) * 1000;
  if (!program) {
    console.error("usage: node scripts/smoke.mjs <program> [--timeout seconds]");
    process.exit(2);
  }
  const { ok, why } = await smoke(program, { timeoutMs });
  console.log(ok ? `smoke: ${program} started and was ready` : `smoke: ${program} failed: ${why}`);
  process.exit(ok ? 0 : 1);
}

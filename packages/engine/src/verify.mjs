/**
 * Checking a turn with the repo's own tests, run by Sochen Board itself.
 *
 * An agent's own test run is evidence, not proof: it can skip the run,
 * run the wrong suite, or be stopped by its sandbox (on Windows, Codex's
 * sandbox makes `node --test` fail with spawn EPERM before any test code
 * runs). So after a turn, Sochen Board runs the repo's test command outside
 * any sandbox and reads the result strictly (test-run.mjs). That verdict
 * is the one the next-prompt queue trusts.
 *
 * The command comes from `.sochen.json` (`{"test": "…"}`) when the repo
 * has one, else from what the repo is: a package.json test script run by
 * the package manager its lockfile names, Cargo, Go, or pytest.
 *
 * Those files are the agent's to edit in its worktree, so the command is
 * run only once the person approved it for this repo (test-trust.mjs).
 * Until then the turn's verdict is "unapproved": not green, not red.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { agentEnv } from "./agent-bin.mjs";
import { terminateProcessTree } from "./drivers/process.mjs";
import { readTestRun } from "./test-run.mjs";
import { unapprovedRun } from "./test-trust.mjs";

const NPM_PLACEHOLDER = /no test specified/i;

/** The package manager the repo's lockfile names: npm, pnpm, yarn or bun. */
export function packageManager(cwd, { exists = existsSync } = {}) {
  if (exists(join(cwd, "pnpm-lock.yaml"))) return "pnpm";
  if (exists(join(cwd, "yarn.lock"))) return "yarn";
  if (exists(join(cwd, "bun.lock")) || exists(join(cwd, "bun.lockb"))) return "bun";
  return "npm";
}

/**
 * The Python to run pytest with: `python3` first (Debian and Ubuntu ship
 * no `python`), then `python`, then, on Windows, the `py` launcher. The
 * Windows Store's python.exe stubs in WindowsApps only open the Store, so
 * they do not count. With none on PATH, the usual name for the system.
 */
export function pythonFor({ env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const { join: joinPath, delimiter } = platform === "win32" ? win32 : posix;
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  const dirs = String((pathKey && env[pathKey]) || "").split(delimiter).filter(Boolean);
  const names = platform === "win32" ? ["python3", "python", "py"] : ["python3", "python"];
  for (const name of names) {
    for (const dir of dirs) {
      if (platform === "win32" && /[\\/]Microsoft[\\/]WindowsApps[\\/]?$/i.test(dir)) continue;
      if (exists(joinPath(dir, platform === "win32" ? `${name}.exe` : name))) return name;
    }
  }
  return platform === "win32" ? "python" : "python3";
}

/** The command that tests this repo, as `{ line, source, script? }`, or null. */
export async function testCommandFor(cwd, { exists = existsSync, read = (p) => readFile(p, "utf8"), env = process.env, platform = process.platform } = {}) {
  try {
    const config = JSON.parse(await read(join(cwd, ".sochen.json")));
    if (typeof config.test === "string" && config.test.trim()) return { line: config.test.trim(), source: ".sochen.json" };
  } catch {
    // no config, or not JSON: fall through to detection
  }
  try {
    const pkg = JSON.parse(await read(join(cwd, "package.json")));
    const script = pkg.scripts?.test;
    if (typeof script === "string" && script.trim() && !NPM_PLACEHOLDER.test(script)) {
      // `bun test` is Bun's own runner, not the script.
      const manager = packageManager(cwd, { exists });
      // `pnpm test` is only a name: the script behind it (and the pretest and
      // posttest the package manager runs around it) is what runs, so it is part
      // of what the person approves.
      const parts = ["pretest", "test", "posttest"].filter((k) => typeof pkg.scripts[k] === "string" && pkg.scripts[k].trim()).map((k) => `${k}: ${pkg.scripts[k].trim()}`);
      return { line: `${manager === "bun" ? "bun run" : manager} test`, source: "package.json", script: parts.join("\n") };
    }
  } catch {
    // no package.json
  }
  if (exists(join(cwd, "Cargo.toml"))) return { line: "cargo test", source: "Cargo.toml" };
  if (exists(join(cwd, "go.mod"))) return { line: "go test ./...", source: "go.mod" };
  if (["pyproject.toml", "pytest.ini", "setup.cfg", "tox.ini"].some((f) => exists(join(cwd, f)))) {
    return { line: `${pythonFor({ env, platform, exists })} -m pytest -q`, source: "python project" };
  }
  return null;
}

/** Keep the end of long output: the summary lines live there. */
const TAIL = 200_000;

/**
 * Run the repo's tests. Resolves to the read run plus `{ line, source,
 * durationMs }`, or null when the repo has no test command we can find.
 *
 * `repo` is the person's own repo (not a worktree of it) and `trust` the
 * app's record of what they approved there. A command that is not approved
 * is not run: the result is the "unapproved" verdict, which no gate reads
 * as green. `dir` is where in the checkout it runs, `""` for its root.
 * `command`, with its `script` and `source`, is a line the caller resolved.
 */
export async function verifyRepo(cwd, { timeoutMs = 10 * 60_000, command, script, source, repo = cwd, dir = "", trust = null } = {}) {
  const resolved = command ? { line: command, source: source ?? "given", ...(script ? { script } : {}) } : await testCommandFor(cwd);
  if (!resolved) return null;
  const found = { ...resolved, dir };
  const state = trust ? trust.check(repo, found) : "pending";
  if (state !== "approved") return unapprovedRun(found, state === "declined" ? "declined" : "pending");
  const started = Date.now();
  const { output, exitCode, timedOut } = await new Promise((resolve) => {
    // The line is the repo's own (its config or its manifest), so it runs
    // through the platform shell the way the repo's owner would run it.
    const child = process.platform === "win32"
      ? spawn("cmd.exe", ["/d", "/s", "/c", `"${found.line}"`], { cwd, env: agentEnv(process.env, { CI: "1" }), windowsHide: true, windowsVerbatimArguments: true })
      : spawn("sh", ["-c", found.line], { cwd, env: agentEnv(process.env, { CI: "1" }) });
    let out = "";
    const keep = (chunk) => {
      out += chunk.toString("utf8");
      if (out.length > TAIL * 2) out = out.slice(-TAIL);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => {
      terminateProcessTree(child);
      resolve({ output: out.slice(-TAIL), exitCode: null, timedOut: true });
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ output: out.slice(-TAIL), exitCode: null, timedOut: false });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ output: out.slice(-TAIL), exitCode: code, timedOut: false });
    });
  });
  const run = readTestRun({ command: found.line, output, exitCode, kind: "test" });
  return {
    ...run,
    reason: timedOut ? `no result after ${Math.round(timeoutMs / 60_000)} min` : run.reason,
    line: found.line,
    source: found.source,
    durationMs: Date.now() - started,
    outputTail: output.slice(-2_000),
  };
}

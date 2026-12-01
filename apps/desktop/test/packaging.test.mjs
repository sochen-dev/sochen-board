import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DESKTOP = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = join(DESKTOP, "..", "..");
const pkg = JSON.parse(readFileSync(join(DESKTOP, "package.json"), "utf8"));
const build = pkg.build;

/** Every .mjs the packaged app ships from these folders. */
function sources() {
  const dirs = [join(DESKTOP, "main"), ...readdirSync(join(REPO, "packages")).map((p) => join(REPO, "packages", p, "src"))];
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".mjs")) out.push(path);
    }
  };
  for (const dir of dirs) walk(dir);
  return out;
}

/**
 * Scripts handed to another process by path: the code says so by mapping
 * app.asar to app.asar.unpacked, because a separate process cannot read
 * inside the archive.
 */
function spawnedScripts() {
  const found = [];
  for (const file of sources()) {
    const text = readFileSync(file, "utf8");
    const re = /new URL\("([^"]+\.mjs)", import\.meta\.url\)\)\s*\.replace\(\/app\\\.asar/g;
    for (const m of text.matchAll(re)) found.push(join(dirname(file), m[1]));
  }
  return found;
}

/** Where a source file sits inside the packaged app. */
function packagedPath(file) {
  const rel = relative(REPO, file).split(sep).join("/");
  const inPackage = rel.match(/^packages\/([^/]+)\/(.+)$/);
  if (inPackage) return `node_modules/@sochen/${inPackage[1]}/${inPackage[2]}`;
  if (rel.startsWith("apps/sync/")) return `node_modules/@sochen/sync/${rel.slice("apps/sync/".length)}`;
  return relative(DESKTOP, file).split(sep).join("/");
}

test("every script run as its own process is unpacked from the archive", () => {
  const scripts = spawnedScripts();
  assert.ok(scripts.length >= 2, "the context watchdog and the permission relay at least");
  for (const script of scripts) {
    const path = packagedPath(script);
    const listed = build.asarUnpack.some((pattern) => pattern === path || (pattern.startsWith("**/") && path.endsWith(pattern.slice(3))));
    assert.ok(listed, `${path} is spawned by path but not in build.asarUnpack`);
  }
});

test("an unpacked script needs nothing from inside the archive", () => {
  for (const script of spawnedScripts()) {
    const text = readFileSync(script, "utf8");
    for (const m of text.matchAll(/^\s*import\s[^"']*["']([^"']+)["']/gm)) {
      assert.match(m[1], /^node:/, `${packagedPath(script)} imports ${m[1]}, which stays inside app.asar`);
    }
  }
});

test("installers: per-user NSIS and a portable zip on Windows; AppImage, deb and rpm on Linux", () => {
  const targets = (list) => list.map((t) => (typeof t === "string" ? t : t.target));
  assert.deepEqual(targets(build.win.target), ["nsis", "zip"]);
  assert.equal(build.nsis.oneClick, false);
  assert.equal(build.nsis.perMachine, false);
  assert.equal(build.nsis.allowElevation, false);
  assert.equal(build.nsis.deleteAppDataOnUninstall, false, "the uninstaller asks instead");
  assert.deepEqual(targets(build.linux.target), ["AppImage", "deb", "rpm"]);
  assert.equal(build.linux.desktop.entry.StartupWMClass, build.linux.executableName);
  assert.equal(pkg.desktopName, `${build.linux.executableName}.desktop`);
});

test("updates come from the project's own GitHub Releases, and builds never publish by themselves", () => {
  assert.deepEqual(build.publish.map((p) => [p.provider, p.owner, p.repo]), [["github", "sochen-dev", "sochen-board"]]);
  // app-update.yml copies these; the app follows published releases, never drafts.
  assert.ok(build.publish.every((p) => p.releaseType === undefined));
  // Tasks run in git worktrees.
  assert.ok(build.deb.recommends.includes("git"));
  for (const name of ["dist", "dist:win", "dist:linux"]) assert.match(pkg.scripts[name], /--publish never/);
});

/** Where an import specifier in `from` lands on disk, for the app's own code; null for node: and npm packages. */
function resolveImport(spec, from) {
  if (spec.startsWith(".")) return join(dirname(from), spec);
  const own = spec.match(/^@sochen\/([^/]+)(?:\/(.+))?$/);
  if (!own) return null;
  const dir = own[1] === "sync" ? join(REPO, "apps", "sync") : join(REPO, "packages", own[1]);
  const exp = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).exports;
  if (!own[2]) {
    const root = exp["."];
    return join(dir, typeof root === "string" ? root : root.default);
  }
  if (exp[`./${own[2]}`]) return join(dir, exp[`./${own[2]}`]);
  return join(dir, "src", own[2]);
}

/** Every module the packaged app can load: from the main process and the scripts run as their own processes. */
function reachable() {
  const seen = new Set();
  const todo = [join(DESKTOP, "main", "index.mjs"), ...spawnedScripts()];
  while (todo.length) {
    const file = todo.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    const specs = [
      ...text.matchAll(/^\s*(?:import|export)\s[^"';]*?from\s*["']([^"']+)["']/gm),
      ...text.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
      ...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
    ].map((m) => m[1]);
    for (const spec of specs) {
      const path = resolveImport(spec, file);
      if (path && path.endsWith(".mjs")) todo.push(path);
    }
  }
  return seen;
}

/** Whether electron-builder's file list leaves this packaged path out. */
const excluded = (path) =>
  build.files.filter((f) => f.startsWith("!")).some((f) => {
    const glob = f.slice(1);
    const re = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, "(?:.*/)?").replace(/\*/g, "[^/]*")}$`);
    return re.test(path);
  });

test("every module the app ships is one it loads: nothing dead, no repo scripts, no relay server", () => {
  const live = reachable();
  const shipped = [...sources(), ...readdirSync(join(REPO, "apps", "sync", "src")).map((f) => join(REPO, "apps", "sync", "src", f))]
    .filter((file) => !excluded(packagedPath(file)));
  const dead = shipped.filter((file) => !live.has(file)).map((file) => relative(REPO, file).split(sep).join("/"));
  assert.deepEqual(dead, [], "shipped but never loaded: delete it, or leave it out in build.files");
  for (const gone of ["engine/src/core.mjs", "engine/src/opencode.mjs"]) assert.ok(!sources().some((f) => f.split(sep).join("/").endsWith(gone)), gone);
  for (const out of ["node_modules/@sochen/sync/src/server.mjs", "node_modules/@sochen/sync/src/main.mjs", "node_modules/@sochen/sync/Dockerfile", "node_modules/@sochen/engine/src/agents/check.mjs"]) {
    assert.ok(excluded(out), `${out} stays out of the app`);
  }
  assert.ok(!excluded("node_modules/@sochen/sync/src/protocol.mjs"), "the request signature the team client needs");
});

test("the Linux menu entry's Comment is the short one: electron-builder writes linux.description there", () => {
  // app-builder-lib's LinuxTargetHelper sets Comment from the target's description, over desktop.entry.Comment.
  assert.equal(build.linux.description, build.linux.desktop.entry.Comment);
  assert.ok(build.linux.description.length <= 80, "a tooltip, not a paragraph");
  for (const target of ["deb", "rpm", "appImage"]) assert.equal(build[target]?.description, undefined, `${target} keeps the same Comment`);
});

test("the Windows uninstaller has the app take its Claude Code hooks out before its files go, and the app knows the switch", () => {
  const nsis = readFileSync(join(DESKTOP, "build", "installer.nsh"), "utf8");
  const uninstall = nsis.slice(nsis.indexOf("!macro customUnInstall"));
  assert.match(uninstall, /ExecWait '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" --remove-claude-hooks'/);
  assert.ok(uninstall.indexOf("--remove-claude-hooks") < uninstall.indexOf("!macroend"));
  const main = readFileSync(join(DESKTOP, "main", "index.mjs"), "utf8");
  assert.match(main, /process\.argv\.includes\("--remove-claude-hooks"\)\) \{\s*(\/\/.*\s*)*claudeHooks\.removeInstalled\(\)/);
});

test("the app ships its LICENSE and NOTICE, and third-party notices the build writes fresh each time", () => {
  const files = Object.fromEntries(build.extraFiles.map((r) => [r.to, r.from]));
  assert.equal(files.LICENSE, "../../LICENSE");
  assert.equal(files.NOTICE, "../../NOTICE");
  assert.equal(files["THIRD-PARTY-NOTICES.txt"], "dist/renderer/THIRD-PARTY-NOTICES.txt");
  for (const to of ["LICENSE", "NOTICE"]) assert.ok(readFileSync(join(DESKTOP, files[to]), "utf8").length > 0, `${files[to]} exists`);
  assert.match(readFileSync(join(DESKTOP, "renderer", "vite.config.ts"), "utf8"), /noticesPlugin\(\)/, "the renderer build writes the notices");
  for (const name of ["dist", "dist:win", "dist:linux"]) assert.match(pkg.scripts[name], /^pnpm build && /);
});

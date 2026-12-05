/**
 * What the app weighs: the renderer bundle (raw and gzip), the main
 * process's own code, and, when asked, the unpacked app and installers
 * electron-builder makes.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { APP, ELECTRON } from "./launch.mjs";

const kb = (b) => Math.round(b / 102.4) / 10;
const mb = (b) => Math.round(b / 1e5) / 10;

function files(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : [join(dir, d.name)]));
}

/** Bytes on disk under `dir`, following no links. */
export function duBytes(dir) {
  // No `du` on Windows: add up the files (sizes of files only, so a little under du's figure).
  if (process.platform === "win32") return files(dir).reduce((sum, f) => sum + statSync(f).size, 0);
  try {
    return Number(execFileSync("du", ["-sb", dir], { encoding: "utf8" }).split("\t")[0]);
  } catch {
    return null;
  }
}

/** The renderer as built in dist/renderer: scripts, styles, fonts and the rest. */
export function rendererBundle(dist = join(APP, "dist", "renderer")) {
  const all = files(dist);
  if (!all.length) return { error: `no build in ${dist}; run the build first` };
  const groups = { js: [], css: [], fonts: [], other: [] };
  for (const f of all) {
    const ext = extname(f);
    const key = ext === ".js" ? "js" : ext === ".css" ? "css" : /\.(woff2?|ttf|otf)$/.test(ext) ? "fonts" : "other";
    const raw = readFileSync(f);
    groups[key].push({ file: relative(dist, f), raw: raw.length, gzip: gzipSync(raw, { level: 9 }).length });
  }
  const sum = (list, k) => list.reduce((s, x) => s + x[k], 0);
  const out = {};
  for (const [k, list] of Object.entries(groups)) out[k] = { files: list.length, rawKB: kb(sum(list, "raw")), gzipKB: kb(sum(list, "gzip")) };
  out.largestJs = groups.js.sort((a, b) => b.raw - a.raw).slice(0, 3).map((x) => ({ file: x.file, rawKB: kb(x.raw), gzipKB: kb(x.gzip) }));
  out.totalKB = kb(sum(all.map((f) => ({ raw: statSync(f).size })), "raw"));
  // What each page loads before it runs: its script and the chunks it preloads (lazy pages come later).
  out.pages = {};
  for (const page of all.filter((f) => f.endsWith(".html"))) {
    const html = readFileSync(page, "utf8");
    const refs = [...html.matchAll(/<(?:script[^>]*\bsrc|link[^>]*rel="modulepreload"[^>]*\bhref)="\.?\/?([^"]+\.js)"/g)].map((m) => join(dist, m[1]));
    const list = refs.filter((f) => existsSync(f)).map((f) => {
      const raw = readFileSync(f);
      return { raw: raw.length, gzip: gzipSync(raw, { level: 9 }).length };
    });
    out.pages[relative(dist, page)] = { scripts: list.length, rawKB: kb(sum(list, "raw")), gzipKB: kb(sum(list, "gzip")) };
  }
  return out;
}

/** The main process's own code: apps/desktop/main and the workspace packages it loads. */
export function mainCode() {
  const roots = [join(APP, "main"), ...["engine", "store", "orchestrator", "integrations", "context", "sync"].map((p) => join(APP, "..", "..", "packages", p, "src"))]
    .concat([join(APP, "..", "sync", "src")]);
  let bytes = 0;
  let count = 0;
  for (const r of roots) {
    for (const f of files(r)) {
      if (!/\.m?js$/.test(f) || f.endsWith(".d.mts")) continue;
      bytes += statSync(f).size;
      count++;
    }
  }
  return { files: count, rawKB: kb(bytes) };
}

/**
 * The app as electron-builder lays it out (`--dir`, from the Electron in
 * node_modules, so nothing is downloaded), and, with `installers`, the
 * Linux installers (electron-builder may fetch its packaging tools once).
 */
export function packaged({ installers = false, log = () => {} } = {}) {
  if (process.platform !== "linux") return { error: "the installed size is measured on Linux only for now (electron-builder --linux --dir)" };
  const out = {};
  const builder = join(APP, "node_modules", ".bin", "electron-builder");
  const electronDist = dirname(ELECTRON);
  const run = (args) => execFileSync(builder, [...args, "--publish", "never", `-c.electronDist=${electronDist}`], { cwd: APP, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false" } });
  try {
    log("packaging: electron-builder --dir");
    run(["--linux", "--x64", "--dir"]);
    const dir = join(APP, "release", "linux-unpacked");
    out.installedMB = mb(duBytes(dir));
    const asar = join(dir, "resources", "app.asar");
    out.asarMB = existsSync(asar) ? mb(statSync(asar).size) : null;
    out.unpackedResourcesMB = mb(duBytes(join(dir, "resources")));
  } catch (err) {
    out.error = `electron-builder --dir failed: ${String(err.stderr ?? err.message).slice(-400)}`;
    return out;
  }
  if (installers) {
    for (const target of ["deb", "AppImage"]) {
      try {
        log(`packaging: electron-builder --linux ${target}`);
        run(["--linux", target, "--x64"]);
        const file = readdirSync(join(APP, "release")).find((f) => f.endsWith(target === "deb" ? "_amd64.deb" : "x86_64.AppImage"));
        out[target] = file ? { file, MB: mb(statSync(join(APP, "release", file)).size) } : { error: "no file" };
      } catch (err) {
        out[target] = { error: String(err.stderr ?? err.message).slice(-300) };
      }
    }
  }
  return out;
}

/**
 * THIRD-PARTY-NOTICES.txt: every package whose code or files end up in
 * the renderer bundle (React, the Geist fonts...), and every third-party
 * package in the main process's node_modules (electron-updater and what
 * it needs, yaml...), with its license text, as their licenses ask when
 * they are passed on. Some of the latter ship no license file at all
 * (lazy-val), so the file covers them too. Read from the installed
 * packages; nothing is fetched.
 *
 * `noticesPlugin()` is a Vite plugin: it reads which files went into the
 * build and writes the notices next to the pages; electron-builder copies
 * them into the app's folder (`extraFiles` in package.json).
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

/** The package folder a bundled file came from, or null for the app's own files. */
export function packageDirOf(file) {
  const path = String(file).replace(/\?.*$/, "").replace(/^\0/, "");
  const marker = `${sep}node_modules${sep}`;
  const at = path.lastIndexOf(marker);
  if (at < 0) return null;
  const rest = path.slice(at + marker.length).split(sep);
  const name = rest[0]?.startsWith("@") ? rest.slice(0, 2) : rest.slice(0, 1);
  if (!name.length || name.some((n) => !n)) return null;
  return join(path.slice(0, at + marker.length), ...name);
}

const LICENSE_FILE = /^(licen[cs]e|copying|notice)(\.(md|txt))?$/i;

const MIT_TEXT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/**
 * One package's notice: name, version, license, and its license files'
 * text. An MIT package that ships no license file gets the standard MIT
 * text with the author its package.json names.
 */
export function noticeOf(dir, { read = (f) => readFileSync(f, "utf8"), list = (d) => readdirSync(d) } = {}) {
  const pkg = JSON.parse(read(join(dir, "package.json")));
  const files = list(dir).filter((f) => LICENSE_FILE.test(f)).sort();
  const texts = files.map((f) => read(join(dir, f)).trim());
  if (!texts.length && pkg.license === "MIT") {
    const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
    texts.push(`(The package ships no license file; this is the MIT License it declares.)\n\nCopyright (c) ${author || `the ${pkg.name} authors`}\n\n${MIT_TEXT}`);
  }
  return { name: pkg.name, version: pkg.version, license: pkg.license ?? "see its package", text: texts.join("\n\n") };
}

/** Where `name` resolves from a package folder, the way Node looks it up; null when not installed. */
export function resolvePackage(name, fromDir) {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    if (basename(dir) !== "node_modules") {
      const candidate = join(dir, "node_modules", ...name.split("/"));
      if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    }
    if (dirname(dir) === dir) return null;
  }
}

/**
 * The folders of the third-party packages in the main process's
 * node_modules: the production dependency closure of the package in
 * `rootDir` (dependencies, and optional ones that are installed), walked
 * through the app's own workspace packages (@sochen/*), which are not
 * listed. This is what electron-builder packs into app.asar.
 */
export function productionPackageDirs(rootDir) {
  const found = new Set();
  const seen = new Set();
  const root = realpathSync(rootDir);
  const walk = (dir) => {
    if (seen.has(dir)) return;
    seen.add(dir);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (dir !== root && !pkg.name.startsWith("@sochen/")) found.add(dir);
    const deps = [...Object.keys(pkg.dependencies ?? {}).map((n) => [n, false]), ...Object.keys(pkg.optionalDependencies ?? {}).map((n) => [n, true])];
    for (const [name, optional] of deps) {
      const at = resolvePackage(name, dir);
      if (at) walk(at);
      else if (!optional) throw new Error(`${name} (needed by ${pkg.name}) is not installed`);
    }
  };
  walk(root);
  return [...found];
}

/** The whole file, one package after another, sorted by name. */
export function formatNotices(notices, product = "Sochen Board") {
  const head = `${product} includes the following third-party software, in its pages and its main process.\n`;
  const body = [...notices]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((n) => `${"-".repeat(72)}\n${n.name} ${n.version} (${n.license})\n\n${n.text || `Licensed under ${n.license}.`}\n`);
  return [head, ...body].join("\n");
}

/** One notice per package (name and version), whether the pages or the main process carry it. */
export function collectNotices(dirs) {
  const byKey = new Map();
  for (const dir of dirs) {
    const notice = noticeOf(dir);
    byKey.set(`${notice.name}@${notice.version}`, notice);
  }
  return [...byKey.values()];
}

export function noticesPlugin({ appDir = null } = {}) {
  let root = process.cwd();
  return {
    name: "sochen-third-party-notices",
    apply: "build",
    configResolved(config) {
      root = config.root;
    },
    generateBundle(_options, bundle) {
      const files = [...this.getModuleIds()];
      // Fonts and images reached from CSS are assets, not modules; their names are relative to the pages' root.
      for (const item of Object.values(bundle)) if (item.type === "asset") files.push(...(item.originalFileNames ?? []).map((f) => resolve(root, f)));
      const dirs = new Set(files.map(packageDirOf).filter((d) => d && existsSync(join(d, "package.json"))));
      // The main process's packages: from the desktop package, one folder above the pages' root.
      for (const dir of productionPackageDirs(appDir ?? resolve(root, ".."))) dirs.add(dir);
      const notices = collectNotices(dirs);
      this.emitFile({ type: "asset", fileName: "THIRD-PARTY-NOTICES.txt", source: formatNotices(notices) });
    },
  };
}

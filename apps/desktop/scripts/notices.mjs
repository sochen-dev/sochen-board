/**
 * THIRD-PARTY-NOTICES.txt: the licence of everything the packaged app
 * carries that is not Sochen Board's own code.
 *
 * Two sources, both read from the installed packages, never the network:
 * - the main process's node_modules: the production dependency closure of
 *   apps/desktop/package.json, through the workspace packages (which are
 *   the app's own, under its LICENSE) to every third-party package;
 * - the renderer bundle: the packages Vite put into it, code and files
 *   (the fonts), as renderer/vite.config.ts lists them in
 *   dist/bundled-packages.json.
 *
 * `pnpm --filter desktop build` runs this after the renderer build, so the
 * file always matches what was bundled; electron-builder ships it in the
 * app's resources next to LICENSE and NOTICE.
 *
 *   node scripts/notices.mjs [--out <file>]
 */
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DESKTOP = join(dirname(fileURLToPath(import.meta.url)), "..");
export const BUNDLED_LIST = join(DESKTOP, "dist", "bundled-packages.json");
export const NOTICES_FILE = join(DESKTOP, "dist", "notices", "THIRD-PARTY-NOTICES.txt");

const ours = (name) => name.startsWith("@sochen/");
const LICENCE_FILE = /^(licen[cs]e|copying|unlicense)(\.[a-z0-9-]+)?$/i;
const NOTICE_FILE = /^notice(\.[a-z0-9]+)?$/i;

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

/** Where `name` resolves from a package folder, the way Node looks it up; null when not installed. */
export function resolvePackage(name, fromDir) {
  let dir = fromDir;
  for (;;) {
    if (basename(dir) !== "node_modules") {
      const candidate = join(dir, "node_modules", ...name.split("/"));
      if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** A package by its folder: name, version, licence and where it came from. */
export function packageAt(dir) {
  const pkg = readJson(join(dir, "package.json"));
  const repo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
  const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
  return { name: pkg.name, version: pkg.version, license: pkg.license ?? pkg.licenses?.map?.((l) => l.type).join(" OR ") ?? "UNKNOWN", homepage: pkg.homepage ?? repo ?? null, author: author ?? null, dir, pkg };
}

/**
 * The production dependency closure of the package in `rootDir`: every
 * dependency and installed optional dependency, recursively. The app's own
 * workspace packages are walked through but not listed. A dependency that
 * is not installed is an error (the build would ship without it); an
 * optional one is skipped.
 */
export function productionPackages(rootDir) {
  const found = new Map();
  const seen = new Set();
  const walk = (dir) => {
    const real = realpathSync(dir);
    if (seen.has(real)) return;
    seen.add(real);
    const info = packageAt(real);
    if (real !== realpathSync(rootDir) && !ours(info.name)) found.set(`${info.name}@${info.version}`, info);
    const deps = [...Object.keys(info.pkg.dependencies ?? {}).map((n) => [n, false]), ...Object.keys(info.pkg.optionalDependencies ?? {}).map((n) => [n, true])];
    for (const [name, optional] of deps) {
      const at = resolvePackage(name, real);
      if (!at) {
        if (optional) continue;
        throw new Error(`${name} (needed by ${info.name}) is not installed`);
      }
      walk(at);
    }
  };
  walk(rootDir);
  return [...found.values()];
}

/** The packages Vite put into the renderer bundle, from the list its build wrote. */
export function rendererPackages(listFile = BUNDLED_LIST) {
  if (!existsSync(listFile)) throw new Error(`${listFile} is missing: build the renderer first (pnpm --filter desktop build)`);
  return readJson(listFile)
    .map((dir) => packageAt(realpathSync(dir)))
    .filter((p) => !ours(p.name));
}

const MIT = (holder) => `Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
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
 * A package's licence text: its licence files, then its NOTICE file (which
 * Apache-2.0 requires to travel too). A package that ships no licence file
 * gets the standard text of the licence it declares where that text has
 * only a holder to fill in (MIT); anything else is an error, so a package
 * with an unknown licence never ships unnoticed.
 */
export function licenceText(p) {
  const files = readdirSync(p.dir).sort();
  const texts = files.filter((f) => LICENCE_FILE.test(f)).map((f) => readFileSync(join(p.dir, f), "utf8").trim());
  if (!texts.length) {
    if (p.license === "MIT") texts.push(`(No licence file in the package; the standard MIT text, with the author it names.)\n\n${MIT(p.author ?? `the ${p.name} authors`)}`);
    else throw new Error(`${p.name}@${p.version} ships no licence file and declares ${p.license}`);
  }
  for (const f of files.filter((f) => NOTICE_FILE.test(f))) texts.push(readFileSync(join(p.dir, f), "utf8").trim());
  return texts.join("\n\n");
}

const RULE = "-".repeat(78);

/** The notices file's text, packages in name order, each once. */
export function renderNotices({ main, renderer, product = "Sochen Board" }) {
  const byKey = new Map();
  for (const [where, list] of [["main process", main], ["window", renderer]]) {
    for (const p of list) {
      const key = `${p.name}@${p.version}`;
      const entry = byKey.get(key) ?? { ...p, where: [] };
      if (!entry.where.includes(where)) entry.where.push(where);
      byKey.set(key, entry);
    }
  }
  const all = [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  const head = [
    `${product}: third-party notices`,
    "",
    `${product} is licensed under the Apache License 2.0 (the LICENSE and NOTICE`,
    "files next to this one). It includes the following third-party software,",
    "each under its own licence, reproduced below. Electron and Chromium carry",
    "their own notices in LICENSE.electron.txt and LICENSES.chromium.html in the",
    "program's folder.",
    "",
    ...all.map((p) => `  ${p.name} ${p.version} (${p.license})`),
    "",
  ];
  const body = all.map((p) => [RULE, `${p.name} ${p.version}`, `Licence: ${p.license}`, p.homepage ? `From: ${p.homepage}` : null, `Used in: the ${p.where.join(" and the ")}`, "", licenceText(p), ""].filter((l) => l !== null).join("\n"));
  return `${[...head, ...body].join("\n")}\n`;
}

/** Collect and write the file. */
export async function writeNotices({ desktopDir = DESKTOP, listFile = BUNDLED_LIST, out = NOTICES_FILE } = {}) {
  const text = renderNotices({ main: productionPackages(desktopDir), renderer: rendererPackages(listFile) });
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, text);
  return { out, text };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--out");
  const { out, text } = await writeNotices(at > 0 ? { out: process.argv[at + 1] } : {});
  console.log(`wrote ${out} (${text.split("\n").filter((l) => l === RULE).length} packages)`);
}

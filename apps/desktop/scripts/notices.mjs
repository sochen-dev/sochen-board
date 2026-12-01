/**
 * THIRD-PARTY-NOTICES.txt for the pages: every package whose code or
 * files end up in the renderer bundle (React, the Geist fonts...), with
 * its license text, as their licenses ask when they are passed on. The
 * main process's packages ship in the app with their own license files.
 *
 * `noticesPlugin()` is a Vite plugin: it reads which files went into the
 * build and writes the notices next to the pages; electron-builder copies
 * them into the app's folder (`extraFiles` in package.json).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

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

/** One package's notice: name, version, license, and its license files' text. */
export function noticeOf(dir, { read = (f) => readFileSync(f, "utf8"), list = (d) => readdirSync(d) } = {}) {
  const pkg = JSON.parse(read(join(dir, "package.json")));
  const files = list(dir).filter((f) => LICENSE_FILE.test(f)).sort();
  const texts = files.map((f) => read(join(dir, f)).trim());
  return { name: pkg.name, version: pkg.version, license: pkg.license ?? "see its package", text: texts.join("\n\n") };
}

/** The whole file, one package after another, sorted by name. */
export function formatNotices(notices, product = "Sochen Board") {
  const head = `${product} includes the following third-party software in its pages.\n`;
  const body = [...notices]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((n) => `${"-".repeat(72)}\n${n.name} ${n.version} (${n.license})\n\n${n.text || `Licensed under ${n.license}.`}\n`);
  return [head, ...body].join("\n");
}

export function noticesPlugin() {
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
      const notices = [...dirs].map((d) => noticeOf(d));
      this.emitFile({ type: "asset", fileName: "THIRD-PARTY-NOTICES.txt", source: formatNotices(notices) });
    },
  };
}

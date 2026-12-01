import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { productionCsp } from "./csp.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));

/** The package folder a bundled file comes from, or null for the app's own code. */
function packageDir(path: string): string | null {
  const norm = path.replace(/\\/g, "/").split("?")[0];
  const at = norm.lastIndexOf("/node_modules/");
  if (at < 0) return null;
  const rest = norm.slice(at + "/node_modules/".length).split("/");
  const name = rest[0].startsWith("@") ? rest.slice(0, 2).join("/") : rest[0];
  return `${norm.slice(0, at)}/node_modules/${name}`;
}

/**
 * The packages whose code or files end up in the bundle, by folder, for
 * the licence notices (scripts/notices.mjs reads the list). Modules come
 * from the module graph; files a stylesheet refers to (the fonts) from
 * the emitted assets' original paths.
 */
function bundledPackages(file: string): Plugin {
  return {
    name: "sochen-bundled-packages",
    apply: "build",
    generateBundle(_options, bundle) {
      const dirs = new Set<string>();
      for (const id of this.getModuleIds()) {
        const dir = packageDir(id.replace(/^\0/, ""));
        if (dir) dirs.add(dir);
      }
      for (const out of Object.values(bundle)) {
        if (out.type !== "asset") continue;
        for (const name of out.originalFileNames ?? []) {
          const dir = packageDir(resolve(root, name));
          if (dir) dirs.add(dir);
        }
      }
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify([...dirs].sort(), null, 2)}\n`);
    },
  };
}

/** A built page's CSP without the dev server's websocket (csp.mjs). */
const buildCsp: Plugin = { name: "sochen-production-csp", apply: "build", transformIndexHtml: (html) => productionCsp(html) };

// Two pages: the desktop window (index.html) and the tray popup and pill (tray.html, ?view= picks which).
export default defineConfig({
  root,
  base: "./",
  plugins: [react(), buildCsp, bundledPackages(fileURLToPath(new URL("../dist/bundled-packages.json", import.meta.url)))],
  clearScreen: false,
  build: {
    outDir: fileURLToPath(new URL("../dist/renderer", import.meta.url)),
    emptyOutDir: true,
    target: "chrome130",
    // Never inline assets as data: URLs: the page's CSP loads fonts and
    // images only from the app itself.
    assetsInlineLimit: 0,
    // The desktop window, and the tray popup and pill, which load none of the app's pages.
    rollupOptions: { input: { index: fileURLToPath(new URL("index.html", import.meta.url)), tray: fileURLToPath(new URL("tray.html", import.meta.url)) } },
  },
  server: { port: 5199, strictPort: true },
});

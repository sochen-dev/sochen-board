import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { noticesPlugin } from "../scripts/notices.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));

// Two pages: the desktop window (index.html) and the tray popup and pill (tray.html, ?view= picks which).
// The licenses of what the pages bundle go next to them (THIRD-PARTY-NOTICES.txt).
export default defineConfig({
  root,
  base: "./",
  plugins: [react(), noticesPlugin()],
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

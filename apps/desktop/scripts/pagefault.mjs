#!/usr/bin/env node
/**
 * Put a built pagefault-server where electron-builder picks it up:
 * `dist/pagefault/<os>-<arch>/` (electron-builder's `${os}-${arch}`),
 * with its THIRD-PARTY-NOTICES.txt. extraResources copies that folder to
 * `resources/pagefault/` in the packaged app, where @sochen/context finds it.
 *
 *   cargo build --release --locked --target x86_64-unknown-linux-gnu
 *   node apps/desktop/scripts/pagefault.mjs --os linux --arch x64
 *
 * --os is linux or win, --arch x64 or arm64; both default to this machine.
 * The binary is taken from `target/<triple>/release/`, or from
 * `target/release/` for this machine's own build.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { notices } from "../../../scripts/pagefault-notices.mjs";

const ROOT = join(import.meta.dirname, "..", "..", "..");

/** electron-builder's names for a platform and arch, to the Rust target that builds for it. */
const TRIPLES = {
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
  "win-x64": "x86_64-pc-windows-msvc",
};

const HOST_OS = { linux: "linux", win32: "win" }[process.platform] ?? process.platform;

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const os = arg("os", HOST_OS);
const arch = arg("arch", process.arch);
const key = `${os}-${arch}`;
const triple = TRIPLES[key];
if (!triple) {
  console.error(`pagefault: no build for ${key} (one of ${Object.keys(TRIPLES).join(", ")})`);
  process.exit(2);
}

const file = `pagefault-server${os === "win" ? ".exe" : ""}`;
const candidates = [join(ROOT, "target", triple, "release", file)];
if (os === HOST_OS && arch === process.arch) candidates.push(join(ROOT, "target", "release", file));
const from = candidates.find((p) => existsSync(p));
if (!from) {
  console.error(`pagefault: no release build for ${triple}; looked at\n  ${candidates.join("\n  ")}\nRun: cargo build --release --locked --target ${triple}`);
  process.exit(1);
}

const dir = join(import.meta.dirname, "..", "dist", "pagefault", key);
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
copyFileSync(from, join(dir, file));
chmodSync(join(dir, file), 0o755);
writeFileSync(join(dir, "THIRD-PARTY-NOTICES.txt"), notices(triple));
console.log(`pagefault: ${from} -> ${join(dir, file)} (+ THIRD-PARTY-NOTICES.txt)`);

#!/usr/bin/env node
/**
 * Third-party notices for pagefault-server: every crate compiled into the
 * binary for one target (normal dependencies only, after cargo's platform
 * filter), with its licence and the licence files it ships, plus the Rust
 * standard library and the C code bundled into it. Read from Cargo.lock
 * through `cargo metadata` and from the crates' own sources in cargo's
 * registry, so nothing is fetched beyond what a build fetches.
 *
 *   node scripts/pagefault-notices.mjs [--target <triple>] [--out <file>]
 *
 * --target defaults to the host's; without --out the notices go to stdout.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const CRATE = "pagefault";
const LICENCE_FILE = /^(licen[cs]e|copying|copyright|notice|unlicense)([-_.].*)?$/i;

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? null : process.argv[i + 1];
}

const run = (command, args) => execFileSync(command, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

function hostTriple() {
  return /^host: (\S+)$/m.exec(run("rustc", ["-vV"]))[1];
}

/** The packages linked into the binary for `target`: normal dependencies of the crate, transitively. */
function linkedPackages(target) {
  const meta = JSON.parse(
    run("cargo", ["metadata", "--format-version", "1", "--locked", "--filter-platform", target, "--manifest-path", join(ROOT, "Cargo.toml")]),
  );
  const byId = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const root = meta.packages.find((p) => p.name === CRATE && p.source === null);
  if (!root) throw new Error(`no ${CRATE} crate in this workspace`);
  const seen = new Set();
  const queue = [root.id];
  while (queue.length) {
    for (const dep of nodes.get(queue.shift()).deps) {
      const normal = dep.dep_kinds.some((k) => k.kind === null);
      if (normal && !seen.has(dep.pkg)) {
        seen.add(dep.pkg);
        queue.push(dep.pkg);
      }
    }
  }
  return [...seen].map((id) => byId.get(id)).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** A standard licence text from the Rust toolchain's own copies, for a crate that ships none. */
function toolchainLicence(spdx) {
  try {
    const file = join(run("rustc", ["--print", "sysroot"]).trim(), "share", "doc", "rust", "licenses", `${spdx}.txt`);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

/** The licence files a crate ships, as [{ name, text }]. */
function licenceFiles(pkg) {
  const dir = dirname(pkg.manifest_path);
  const names = new Set(readdirSync(dir).filter((f) => LICENCE_FILE.test(f)));
  if (pkg.license_file) names.add(pkg.license_file);
  return [...names]
    .sort()
    .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }))
    .filter((f) => f.text.trim());
}

const normalise = (text) => text.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").trim();
const home = (pkg) => pkg.repository || pkg.homepage || `https://crates.io/crates/${pkg.name}`;

export function notices(target) {
  const packages = linkedPackages(target);
  // One copy of each distinct text, with every crate that ships it.
  const texts = new Map();
  const add = (text, label) => {
    const key = normalise(text);
    if (!texts.has(key)) texts.set(key, []);
    texts.get(key).push(label);
  };
  const missing = [];
  for (const pkg of packages) {
    const files = licenceFiles(pkg);
    for (const f of files) add(f.text, `${pkg.name} ${pkg.version} (${f.name})`);
    if (!files.length) missing.push(pkg);
  }
  for (const pkg of missing) {
    // No licence file in the published crate: the standard text of each licence it names.
    const ids = String(pkg.license ?? "").match(/[A-Za-z0-9.-]+/g)?.filter((t) => !["OR", "AND", "WITH"].includes(t)) ?? [];
    for (const id of ids) {
      const text = toolchainLicence(id);
      if (text) add(text, `${pkg.name} ${pkg.version} (standard ${id} text; the crate ships none)`);
    }
  }
  const std = toolchainLicence("MIT");

  const out = [];
  out.push("Third-party notices for pagefault-server");
  out.push("=========================================");
  out.push("");
  out.push("pagefault-server is Sochen Board's local context server, built from");
  out.push("crates/pagefault in the Sochen Board repository (Apache-2.0; see the");
  out.push("app's LICENSE and NOTICE). This file lists the Rust crates its");
  out.push(`${target} build is made from, read from Cargo.lock, with their licences`);
  out.push("(procedural macros among them run only while it is compiled).");
  out.push("");
  out.push("Crates");
  out.push("------");
  for (const pkg of packages) out.push(`${pkg.name} ${pkg.version}  ${pkg.license ?? "(no licence declared)"}  ${home(pkg)}`);
  out.push("");
  out.push("Also in the binary");
  out.push("------------------");
  out.push("The Rust standard library (MIT OR Apache-2.0), https://github.com/rust-lang/rust");
  if (packages.some((p) => p.name === "libsqlite3-sys")) {
    out.push("SQLite, compiled in by libsqlite3-sys: public domain, https://sqlite.org/copyright.html");
  }
  out.push("");
  out.push("Licence texts");
  out.push("-------------");
  for (const [text, users] of [...texts].sort((a, b) => a[1][0].localeCompare(b[1][0]))) {
    out.push("");
    out.push(`----- ${users.join(", ")}`);
    out.push("");
    out.push(text);
  }
  if (std) {
    out.push("");
    out.push("----- The Rust standard library (MIT text; it is also offered under Apache-2.0)");
    out.push("");
    out.push("Copyrights in the Rust project are retained by their contributors.");
    out.push("");
    out.push(normalise(std));
  }
  out.push("");
  return out.join("\n");
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const text = notices(arg("target") ?? hostTriple());
  const file = arg("out");
  if (file) writeFileSync(file, text);
  else process.stdout.write(text);
}

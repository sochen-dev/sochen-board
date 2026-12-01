import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { licenceText, productionPackages, renderNotices, rendererPackages, resolvePackage, writeNotices } from "../scripts/notices.mjs";

const DESKTOP = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The renderer list as the Vite build writes it, for the packages a build bundles. */
async function rendererList() {
  const dir = await mkdtemp(join(tmpdir(), "sochen-notices-"));
  const file = join(dir, "bundled-packages.json");
  const dirs = ["react", "react-dom", "@fontsource/geist-sans", "@fontsource/geist-mono"].map((name) => resolvePackage(name, DESKTOP));
  dirs.push(resolvePackage("scheduler", dirs[1]));
  await writeFile(file, JSON.stringify(dirs));
  return { dir, file };
}

test("the main process's list is the production closure: electron-updater and what it needs, yaml through the orchestrator, never the app's own packages or dev tools", () => {
  const names = productionPackages(DESKTOP).map((p) => p.name);
  for (const name of ["electron-updater", "builder-util-runtime", "lazy-val", "semver", "yaml"]) assert.ok(names.includes(name), `${name} is shipped in node_modules`);
  assert.ok(!names.some((n) => n.startsWith("@sochen/")), "the workspace packages are Sochen Board's own");
  for (const dev of ["electron", "electron-builder", "vite", "react", "typescript"]) assert.ok(!names.includes(dev), `${dev} is not in node_modules of the packaged app`);
});

test("the notices cover the renderer bundle (React, the fonts with the OFL text) and the main process, each with its licence", async () => {
  const { file } = await rendererList();
  const text = renderNotices({ main: productionPackages(DESKTOP), renderer: rendererPackages(file) });
  for (const name of ["react", "react-dom", "scheduler", "@fontsource/geist-sans", "@fontsource/geist-mono", "electron-updater", "yaml", "lazy-val"]) {
    assert.match(text, new RegExp(`^  ${name.replace("/", "\\/")} \\S+ \\(`, "m"), `${name} is listed`);
  }
  assert.match(text, /SIL OPEN FONT LICENSE Version 1\.1/);
  assert.match(text, /Permission is hereby granted, free of charge/);
  assert.match(text, /^lazy-val \S+\nLicence: MIT\n[\s\S]*?Copyright \(c\) /m, "a package without a licence file gets the standard text");
  assert.match(text, /^react \S+\nLicence: MIT\n.*\nUsed in: the window$/m);
  assert.match(text, /^electron-updater \S+\nLicence: MIT\n.*\nUsed in: the main process$/m);
  assert.match(text, /Apache License 2\.0/);
});

test("written to a file, from the list the renderer build left", async () => {
  const { dir, file } = await rendererList();
  const out = join(dir, "out", "THIRD-PARTY-NOTICES.txt");
  const { text } = await writeNotices({ listFile: file, out });
  assert.match(text, /@fontsource\/geist-sans/);
  await assert.rejects(writeNotices({ listFile: join(dir, "missing.json"), out }), /build the renderer first/);
});

test("a package with no licence file and a licence without a standard text stops the build", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-notices-"));
  await mkdir(join(dir, "odd"));
  await writeFile(join(dir, "odd", "package.json"), JSON.stringify({ name: "odd", version: "1.0.0", license: "SEE LICENSE IN terms.txt" }));
  assert.throws(() => licenceText({ name: "odd", version: "1.0.0", license: "SEE LICENSE IN terms.txt", dir: join(dir, "odd") }), /ships no licence file/);
  await writeFile(join(dir, "odd", "LICENSE.md"), "Some licence");
  await writeFile(join(dir, "odd", "NOTICE"), "Some notice");
  assert.equal(licenceText({ name: "odd", version: "1.0.0", license: "X", dir: join(dir, "odd") }), "Some licence\n\nSome notice");
});

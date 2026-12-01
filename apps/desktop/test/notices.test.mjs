/**
 * The packaged app carries the licenses of what its pages bundle: each
 * package found from the build's files, with its own license text.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatNotices, noticeOf, packageDirOf } from "../scripts/notices.mjs";

test("a bundled file maps to its package's folder; the app's own files to none", () => {
  const nm = join("repo", "node_modules", ".pnpm", "react@19.0.0", "node_modules");
  assert.equal(packageDirOf(join(nm, "react", "cjs", "react.production.js")), join(nm, "react"));
  assert.equal(packageDirOf(join(nm, "@fontsource", "geist-sans", "files", "a.woff2")), join(nm, "@fontsource", "geist-sans"));
  assert.equal(packageDirOf(`${join(nm, "react", "index.js")}?commonjs-proxy`), join(nm, "react"));
  assert.equal(packageDirOf(join("repo", "apps", "desktop", "renderer", "src", "main.tsx")), null);
});

test("each package's notice has its name, version, license and license text, sorted by name", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sochen-notices-"));
  const a = join(dir, "zeta");
  const b = join(dir, "alpha");
  await mkdir(a);
  await mkdir(b);
  await writeFile(join(a, "package.json"), JSON.stringify({ name: "zeta", version: "1.0.0", license: "MIT" }));
  await writeFile(join(a, "LICENSE"), "MIT License\n\nCopyright (c) Zeta Authors\n");
  await writeFile(join(b, "package.json"), JSON.stringify({ name: "alpha", version: "2.0.0", license: "OFL-1.1" }));
  await writeFile(join(b, "LICENSE.md"), "SIL OPEN FONT LICENSE Version 1.1\n");
  const notices = [noticeOf(a), noticeOf(b)];
  assert.equal(notices[0].text, "MIT License\n\nCopyright (c) Zeta Authors");
  const text = formatNotices(notices);
  assert.ok(text.indexOf("alpha 2.0.0 (OFL-1.1)") < text.indexOf("zeta 1.0.0 (MIT)"));
  assert.match(text, /SIL OPEN FONT LICENSE/);
  assert.match(text, /Copyright \(c\) Zeta Authors/);
});

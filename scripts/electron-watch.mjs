/**
 * The patch clock: compare the Electron version this app pins with what
 * the npm registry has, and say what an issue should tell the maintainers.
 * Run by .github/workflows/electron-watch.yml; it only reads (the registry,
 * and apps/desktop/package.json) and prints JSON, which the workflow turns
 * into an issue.
 *
 *   node scripts/electron-watch.mjs            prints { pinned, newest, ..., issues: [...] }
 *
 * Electron supports its newest few stable major lines (see the timelines
 * page, https://www.electronjs.org/docs/latest/tutorial/electron-timelines).
 * SUPPORTED_MAJORS is that count; change it here if the policy changes.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SUPPORTED_MAJORS = 3;
export const MARK = { newer: "<!-- electron-watch:newer -->", support: "<!-- electron-watch:support -->" };

const parse = (v) => String(v).split(".").map((n) => Number.parseInt(n, 10));
const stable = (v) => /^\d+\.\d+\.\d+$/.test(v);

export function compare(a, b) {
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** Work out what is new, given the pinned version and every version the registry lists. */
export function assess({ pinned, versions }) {
  const all = versions.filter(stable).sort(compare);
  const major = Number.parseInt(pinned, 10);
  const inLine = all.filter((v) => parse(v)[0] === major);
  const newest = inLine.at(-1) ?? pinned;
  const newestMajor = parse(all.at(-1) ?? pinned)[0];
  const supported = major > newestMajor - SUPPORTED_MAJORS;
  const issues = [];
  if (compare(newest, pinned) > 0) {
    issues.push({
      marker: MARK.newer,
      title: `Electron ${newest} is out`,
      body:
        `${MARK.newer}\nThe board pins Electron ${pinned}. Electron ${newest} is the newest release in the ${major}.x line.\n\n` +
        `- Release notes: https://github.com/electron/electron/releases/tag/v${newest}\n` +
        `- Check whether it fixes a high or critical Chromium bug, and whether one is exploited in the wild.\n\n` +
        `The target is in docs/release.md: a board release within 7 days of a patch that fixes a high or critical Chromium bug, 48 hours for one exploited in the wild.`,
    });
  }
  if (!supported) {
    issues.push({
      marker: MARK.support,
      title: `Electron ${major}.x is no longer supported`,
      body:
        `${MARK.support}\nThe board pins Electron ${pinned}, but the newest major is ${newestMajor}, and Electron supports only the newest ${SUPPORTED_MAJORS} majors.\n\n` +
        `Move to a supported major before the next release (docs/release.md).`,
    });
  }
  return { pinned, line: `${major}.x`, newest, newestMajor, supported, issues };
}

async function main() {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../apps/desktop/package.json", import.meta.url)), "utf8"));
  const pinned = pkg.devDependencies?.electron;
  if (!stable(pinned)) throw new Error(`apps/desktop/package.json pins electron as "${pinned}", not an exact version`);
  const res = await fetch("https://registry.npmjs.org/electron", { headers: { accept: "application/vnd.npm.install-v1+json" } });
  if (!res.ok) throw new Error(`npm registry answered ${res.status}`);
  const { versions } = await res.json();
  console.log(JSON.stringify(assess({ pinned, versions: Object.keys(versions) })));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

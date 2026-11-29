#!/usr/bin/env node
/**
 * `pnpm agents:check`: which agents' terms were last read more than 90
 * days ago (or never), and how each ACP preset matches the official ACP
 * registry snapshot. It only reports: dates never fail a build.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { TERMS_MAX_DAYS, staleTerms } from "../packages/engine/src/agents/check.mjs";
import { officialReport } from "../packages/engine/src/agents/official.mjs";

const snapshot = JSON.parse(await readFile(join(import.meta.dirname, "..", "packages", "engine", "src", "agents", "acp-registry.snapshot.json"), "utf8"));

const stale = staleTerms();
if (!stale.length) console.log(`Terms: every agent's terms were read in the last ${TERMS_MAX_DAYS} days.`);
else {
  console.log(`Terms to read again (older than ${TERMS_MAX_DAYS} days, or never):`);
  for (const s of stale) console.log(`  ${s.label}: ${s.url} (${s.reviewed ? `read ${s.reviewed}, ${s.days} days ago` : "never read"})`);
}

console.log(`\nACP presets against the registry snapshot of ${snapshot.fetched ?? "an unknown date"}:`);
for (const r of officialReport(snapshot)) {
  console.log(`  ${r.ok ? "ok " : "NO "} ${r.id}: ${r.how ?? "no match"}${r.note ? ` (${r.note})` : ""}`);
}

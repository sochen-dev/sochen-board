#!/usr/bin/env node
/**
 * Refresh the trimmed snapshot of the official ACP registry that the
 * agent tests check every ACP preset against.
 *
 *   node scripts/refresh-agent-registry.mjs            fetch and write
 *   node scripts/refresh-agent-registry.mjs FILE.json  trim a copy you fetched yourself
 *
 * A contributor runs this by hand; the app never fetches the registry.
 * After a refresh, run `pnpm --filter engine test`: a preset that no
 * longer matches its official entry fails there.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { REGISTRY_URL, trimRegistry } from "../packages/engine/src/agents/official.mjs";

const OUT = join(import.meta.dirname, "..", "packages", "engine", "src", "agents", "acp-registry.snapshot.json");

const from = process.argv[2];
const raw = from
  ? JSON.parse(await readFile(from, "utf8"))
  : await (async () => {
      const res = await fetch(REGISTRY_URL, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`${REGISTRY_URL}: HTTP ${res.status}`);
      return res.json();
    })();
const snapshot = trimRegistry(raw, { fetched: new Date().toISOString().slice(0, 10) });
await writeFile(OUT, JSON.stringify(snapshot, null, 2) + "\n");
console.log(`${snapshot.agents.length} agents written to ${OUT}`);

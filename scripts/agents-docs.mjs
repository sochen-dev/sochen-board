#!/usr/bin/env node
/**
 * `pnpm docs:agents`: write the policy table in docs/guide/agent-use.md
 * from the agent registry, between its markers.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withPolicyTable } from "../packages/engine/src/agents/check.mjs";

const file = join(import.meta.dirname, "..", "docs", "guide", "agent-use.md");
const before = await readFile(file, "utf8");
const after = withPolicyTable(before);
if (after === before) console.log("docs/guide/agent-use.md is up to date.");
else {
  await writeFile(file, after);
  console.log("docs/guide/agent-use.md: policy table written.");
}

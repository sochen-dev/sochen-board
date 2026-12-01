/**
 * A first workflow for a repo that has none: the bug-fix recipe from this
 * package's README (examples/fix-with-test.yaml), written into the
 * repo's `.sochen/workflows` when the person asks, the way the Factory
 * page writes `.sochen/factory.yaml`. It is checked with the same parser
 * that reads it, and a file that is already there is never replaced.
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { WORKFLOW_DIR, formatError, knownAgents, parseWorkflow } from "./schema.mjs";

export const EXAMPLE_WORKFLOW_NAME = "fix-with-test";
/** Where it goes, relative to the repo, with forward slashes for showing. */
export const EXAMPLE_WORKFLOW_PATH = `.sochen/workflows/${EXAMPLE_WORKFLOW_NAME}.yaml`;

/** The file's text: examples/fix-with-test.yaml, kept equal by a test. */
export const EXAMPLE_WORKFLOW_TEXT = `name: fix-with-test
description: Write a failing test for the bug, fix it, check, ask you, merge.
inputs:
  task:
    description: The bug, as reported.
    from: [github, linear, sentry]
budget: { time: 3h, attempts: 10 }
defaults: { agent: claude, permission: edits }
steps:
  - id: reproduce
    prompt: |
      Add a test that fails because of this bug, and run it to see it fail. Do not fix the bug yet.

      {{inputs.task}}
  - id: fix
    needs: [reproduce]
    prompt: |
      Fix this bug so the test you added passes, without changing what the test checks.

      {{inputs.task}}

      The step before said: {{steps.reproduce.reply}}
  - id: test
    needs: [fix]
    gate: { fix: fix }
  - id: approve
    needs: [test]
    person: "Merge the fix? The tests are green. The agent said: {{steps.fix.reply}}"
  - id: merge
    needs: [approve]
    merge: {}
`;

/** What the page shows before anything is written. */
export function exampleWorkflow() {
  return { name: EXAMPLE_WORKFLOW_NAME, path: EXAMPLE_WORKFLOW_PATH, text: EXAMPLE_WORKFLOW_TEXT };
}

/**
 * Write the example into `repo`. Resolves to `{ file, text }`; refuses
 * when the file exists, and writes nothing when the parser finds a fault
 * (an agent that is not known here, say).
 */
export async function writeExampleWorkflow(repo, { agents = knownAgents() } = {}) {
  const file = join(repo, WORKFLOW_DIR, `${EXAMPLE_WORKFLOW_NAME}.yaml`);
  if (existsSync(file)) throw new Error(`${EXAMPLE_WORKFLOW_PATH} is already in this repo; open it in your editor instead`);
  const { errors } = parseWorkflow(EXAMPLE_WORKFLOW_TEXT, { file, agents });
  if (errors.length) throw new Error(errors.map(formatError).join("\n"));
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, EXAMPLE_WORKFLOW_TEXT, { flag: "wx" });
  return { file, text: EXAMPLE_WORKFLOW_TEXT };
}

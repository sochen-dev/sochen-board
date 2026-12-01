import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { EXAMPLE_WORKFLOW_PATH, EXAMPLE_WORKFLOW_TEXT, exampleWorkflow, loadWorkflows, parseWorkflow, writeExampleWorkflow } from "../src/index.mjs";
import { AGENTS, cleanupAll, tempDir } from "./helpers.mjs";

after(cleanupAll);

test("the example the app writes is the README's fix-with-test.yaml, and it parses", async () => {
  const file = await readFile(new URL("../examples/fix-with-test.yaml", import.meta.url), "utf8");
  assert.equal(EXAMPLE_WORKFLOW_TEXT, file.replace(/\r\n/g, "\n"));
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  assert.match(readme, /examples\/fix-with-test\.yaml/);
  const { workflow, errors } = parseWorkflow(EXAMPLE_WORKFLOW_TEXT, { agents: AGENTS });
  assert.deepEqual(errors, []);
  assert.equal(workflow.name, "fix-with-test");
  assert.deepEqual(exampleWorkflow(), { name: "fix-with-test", path: ".sochen/workflows/fix-with-test.yaml", text: EXAMPLE_WORKFLOW_TEXT });
});

test("added to a repo, it is in .sochen/workflows and the repo's workflows list it", async () => {
  const repo = await tempDir();
  const { file } = await writeExampleWorkflow(repo, { agents: AGENTS });
  assert.equal(file, join(repo, ...EXAMPLE_WORKFLOW_PATH.split("/")));
  assert.equal(await readFile(file, "utf8"), EXAMPLE_WORKFLOW_TEXT);
  const { workflows, errors } = await loadWorkflows(repo, { agents: AGENTS });
  assert.deepEqual(errors, []);
  assert.deepEqual(workflows.map((w) => w.workflow.name), ["fix-with-test"]);
});

test("a file already there is never replaced, and a fault writes nothing", async () => {
  const repo = await tempDir();
  await mkdir(join(repo, ".sochen", "workflows"), { recursive: true });
  const mine = join(repo, ".sochen", "workflows", "fix-with-test.yaml");
  await writeFile(mine, "name: fix-with-test\n# mine\n");
  await assert.rejects(writeExampleWorkflow(repo, { agents: AGENTS }), /already in this repo/);
  assert.equal(await readFile(mine, "utf8"), "name: fix-with-test\n# mine\n");

  const other = await tempDir();
  await assert.rejects(writeExampleWorkflow(other, { agents: { codex: "codex-exec" } }), /claude/);
  await assert.rejects(readFile(join(other, ".sochen", "workflows", "fix-with-test.yaml")), { code: "ENOENT" });
});

/**
 * Set-up for factory tests: a repo with workflows and a factory file, a
 * fake intake (issues as a service would list them) and fake signals.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "@sochen/engine/worktree.mjs";
import { Factories } from "../src/factory.mjs";
import { tempRepo } from "./helpers.mjs";

/** A workflow that waits on a person, so its run stays open. */
export const HOLD = `name: hold
inputs:
  task: {}
steps:
  - id: ask
    person: "Look at: {{inputs.task}}"
`;

/** A workflow whose only step is the repo's tests. */
export const CHECK = `name: check
inputs:
  task: {}
steps:
  - id: test
    gate: {}
`;

/** Write files into a repo and commit them. */
export async function commitFiles(repo, files, message = "add files") {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(repo, rel, ".."), { recursive: true });
    await writeFile(join(repo, rel), text);
  }
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "-m", message]);
}

/** A repo with these workflows and this factory file, committed. */
export async function factoryRepo(factory, workflows = { hold: HOLD, check: CHECK }) {
  const repo = await tempRepo();
  const files = { ".sochen/factory.yaml": factory };
  for (const [name, text] of Object.entries(workflows)) files[`.sochen/workflows/${name}.yaml`] = text;
  await commitFiles(repo, files, "factory");
  return repo;
}

/**
 * Stands in for the app's integrations: `items` per service is what a
 * list returns; `get` builds a prompt the way the app does, with the note.
 */
export class FakeSources {
  constructor(items = {}) {
    this.items = items;
    this.lists = [];
    this.gets = [];
    this.off = new Set();
  }

  connected(service) {
    return !this.off.has(service);
  }

  async list(service, params) {
    this.lists.push({ service, params });
    return (this.items[service] ?? []).map((i) => ({ ...i }));
  }

  async get(service, ref) {
    this.gets.push({ service, ref });
    const item = (this.items[service] ?? []).find((i) => i.ref === ref);
    if (!item) throw new Error(`${service} has no ${ref}`);
    return { prompt: `${service} ${ref}: ${item.title}\n\n${item.body ?? ""}`, source: { service, ref, url: item.url ?? null, title: item.title } };
  }
}

/** Fake Sentry and PostHog readings: `values[service]` is a number, or a function of the params. */
export class FakeSignals {
  constructor(values = {}) {
    this.values = values;
    this.reads = [];
  }

  connected(service) {
    return service in this.values;
  }

  async read(service, signal, params) {
    this.reads.push({ service, signal, params });
    const v = this.values[service];
    return { value: typeof v === "function" ? v(params) : v };
  }
}

export function factories(ctx, options = {}) {
  return new Factories({ orchestrator: ctx.orch, ...options });
}

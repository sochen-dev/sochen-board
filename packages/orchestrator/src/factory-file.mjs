/**
 * Writing `.sochen/factory.yaml` from the app's short "Start a factory"
 * form. The new factory is added to the file's list (a file that is there
 * keeps its other factories and comments), and the result is checked with
 * the same parser that reads it, against the repo's workflows, before
 * anything is written. A form that would make a broken file writes nothing.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Document, isSeq, parseDocument } from "yaml";
import { FACTORY_FILE, parseFactories } from "./factory-schema.mjs";
import { formatError, knownAgents, readWorkflowFiles } from "./schema.mjs";

const clean = (v) => (typeof v === "string" ? v.trim() : v === null || v === undefined ? "" : String(v).trim());

/**
 * The form as a factory entry, in the file's own shape.
 * @param {object} spec
 * @param {string} spec.name
 * @param {{ github?: { repo: string, label: string }, linear?: { team: string, label: string }, sentry?: { project: string }, schedule?: { cron: string, task: string } }} [spec.intake]
 * @param {{ bugs?: { label?: string, workflow: string }, rest: string }} spec.routing
 * @param {{ concurrent?: number, attempts?: number, quiet?: string, retries?: number, reverts?: number, red?: number }} [spec.limits]
 */
export function factoryEntry(spec) {
  const entry = { name: clean(spec.name) };
  if (clean(spec.description)) entry.description = clean(spec.description);
  const intake = [];
  const i = spec.intake ?? {};
  if (i.github && (clean(i.github.repo) || clean(i.github.label))) intake.push({ github: { repo: clean(i.github.repo), label: clean(i.github.label) } });
  if (i.linear && (clean(i.linear.team) || clean(i.linear.label))) intake.push({ linear: { team: clean(i.linear.team), label: clean(i.linear.label) } });
  if (i.sentry && clean(i.sentry.project)) intake.push({ sentry: { project: clean(i.sentry.project) } });
  if (i.schedule && (clean(i.schedule.cron) || clean(i.schedule.task))) intake.push({ schedule: { cron: clean(i.schedule.cron), task: clean(i.schedule.task) } });
  intake.push("manual");
  entry.intake = intake;
  const stations = [];
  const r = spec.routing ?? {};
  if (r.bugs && clean(r.bugs.workflow)) {
    const when = {};
    if (clean(r.bugs.label)) when.label = clean(r.bugs.label);
    if (i.sentry && clean(i.sentry.project)) {
      // Errors from Sentry are bugs too; they get their own station so either rule routes them.
      stations.push({ id: "errors", workflow: clean(r.bugs.workflow), when: { from: "sentry" } });
    }
    if (when.label) stations.push({ id: "bugs", workflow: clean(r.bugs.workflow), when });
  }
  stations.push({ id: "everything-else", workflow: clean(r.rest) });
  entry.stations = stations;
  const l = spec.limits ?? {};
  const limits = {};
  if (Number.isInteger(l.concurrent)) limits.concurrent = l.concurrent;
  if (Number.isInteger(l.attempts)) limits.daily = { attempts: l.attempts };
  if (clean(l.quiet)) limits.quiet = clean(l.quiet);
  if (Number.isInteger(l.retries)) limits.retries = l.retries;
  if (typeof l.reverts === "number" || typeof l.red === "number") {
    limits.stop = {};
    if (typeof l.reverts === "number") limits.stop.reverts = `${l.reverts}%`;
    if (typeof l.red === "number") limits.stop.red = `${l.red}%`;
  }
  if (Object.keys(limits).length) entry.limits = limits;
  entry.people = ["merge"];
  return entry;
}

/** The file's text with this factory added: to the list there, or as a new file. */
export function withFactory(existing, entry) {
  if (existing && existing.trim()) {
    const doc = parseDocument(existing);
    if (doc.errors.length) throw new Error(`${FACTORY_FILE} is not valid YAML now; fix it first`);
    const list = doc.get("factories", true);
    if (!isSeq(list)) throw new Error(`${FACTORY_FILE} has no "factories" list to add to; fix it first`);
    list.items.push(doc.createNode(entry));
    return doc.toString();
  }
  const doc = new Document({ factories: [entry] });
  doc.commentBefore = " Factories: work in, merged changes out. See packages/orchestrator/README.md.";
  return doc.toString();
}

/**
 * Add a factory to a repo's file, after checking the whole file would
 * read back without a mistake. Returns `{ file, text }`; throws with every
 * problem, each with its line, when it would not.
 */
export async function writeFactory(repo, spec, { agents = knownAgents() } = {}) {
  const file = join(repo, FACTORY_FILE);
  const existing = existsSync(file) ? await readFile(file, "utf8") : null;
  const entry = factoryEntry(spec);
  if (!entry.name) throw new Error("give the factory a name");
  const text = withFactory(existing, entry);
  const { errors } = parseFactories(text, { file, agents, workflows: await readWorkflowFiles(repo) });
  if (errors.length) throw new Error(errors.map(formatError).join("\n"));
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
  return { file, text };
}

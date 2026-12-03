/**
 * A run's jobs as a pipeline: one node per job of the workflow (a matrix
 * job's variants grouped under it), edges from each job's `needs`, and a
 * column per stage, so the page can draw it as a graph and as a list.
 *
 * The jobs come from the provider; the `needs` come from the workflow file
 * at the pushed commit. Only the `jobs:` map is read from that file, with a
 * small reader for the plain block YAML workflows are written in. When the
 * file cannot be read or is written some other way, there are no edges and
 * every job is its own stage: the jobs and their states are still right.
 */
import { combine, stateOf } from "./status.mjs";

const unquote = (s) => String(s ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
const indentOf = (line) => line.length - line.trimStart().length;

/** A line without its comment: a # that starts the line or follows a space, outside quotes. */
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).trimEnd();
  }
  return line.trimEnd();
}

/** `a`, `[a, b]` or `"a"`: the names in an inline value. */
function inlineList(value) {
  const v = value.trim();
  if (!v) return [];
  if (v.startsWith("[")) {
    return v.replace(/^\[|\]$/g, "").split(",").map(unquote).filter(Boolean);
  }
  return [unquote(v)];
}

/**
 * The jobs a workflow file declares: id → { name, needs, matrix }. Null
 * when there is no block-style `jobs:` map to read.
 */
export function workflowJobs(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n").map(stripComment);
  const start = lines.findIndex((l) => /^["']?jobs["']?\s*:\s*$/.test(l));
  if (start < 0) return null;
  const jobs = {};
  let jobIndent = null;
  let current = null;
  let propIndent = null;
  let listFor = null; // collecting a block list for `needs`
  let strategyIndent = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = indentOf(line);
    if (indent === 0) break; // the next top-level key
    const body = line.trim();
    if (jobIndent === null) jobIndent = indent;
    if (indent === jobIndent) {
      const m = /^["']?([A-Za-z_][\w-]*)["']?\s*:\s*$/.exec(body);
      if (!m) return Object.keys(jobs).length ? jobs : null;
      current = m[1];
      jobs[current] = { name: null, needs: [], matrix: false };
      propIndent = null;
      listFor = null;
      strategyIndent = null;
      continue;
    }
    if (!current || indent < jobIndent) continue;
    if (propIndent === null) propIndent = indent;
    // A block list, indented or not ("needs:\n  - build" and "needs:\n- build" are both YAML).
    if (listFor && indent >= propIndent && body.startsWith("- ")) {
      jobs[current][listFor].push(unquote(body.slice(2)));
      continue;
    }
    if (indent === propIndent) {
      listFor = null;
      strategyIndent = null;
      const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(body);
      if (!m) continue;
      const [, key, value] = m;
      if (key === "name") jobs[current].name = unquote(value) || null;
      else if (key === "needs") {
        if (value.trim()) jobs[current].needs = inlineList(value);
        else listFor = "needs";
      } else if (key === "strategy") {
        strategyIndent = indent;
        if (/\bmatrix\s*:/.test(value)) jobs[current].matrix = true;
      }
      continue;
    }
    if (strategyIndent !== null && indent > strategyIndent && /^matrix\s*:/.test(body)) jobs[current].matrix = true;
  }
  for (const job of Object.values(jobs)) job.needs = [...new Set(job.needs)].filter((n) => n in jobs);
  return Object.keys(jobs).length ? jobs : null;
}

/** "test (ubuntu-latest, 22)" → "test": how GitHub names a matrix job's variant. */
export const baseName = (name) => String(name ?? "").replace(/\s+\([^()]*\)$/, "");

/** Longer names, or more expressions, are matched only exactly: the workflow file is the repo's content. */
const MAX_LABEL = 300;
const MAX_PARTS = 12;

/**
 * Whether a job name is one a workflow job's `name` would give, where each
 * `${{ … }}` stands for any text. No regular expression: the fixed parts
 * are found in order with indexOf, leftmost first (which is enough for
 * wildcards that match anything), so the time is linear in the name.
 */
export function nameMatches(label, name) {
  if (!label.includes("${{") || label.length > MAX_LABEL || name.length > MAX_LABEL) return false;
  const parts = label.split(/\$\{\{[^}]*\}\}/);
  if (parts.length > MAX_PARTS + 1) return false;
  const first = parts[0];
  const last = parts.at(-1);
  if (!name.startsWith(first) || name.length < first.length + last.length || !name.endsWith(last)) return false;
  let at = first.length;
  const end = name.length - last.length;
  for (const part of parts.slice(1, -1)) {
    const found = name.indexOf(part, at);
    if (found < 0 || found + part.length > end) return false;
    at = found + part.length;
  }
  return true;
}

/** Which workflow job a provider's job belongs to, or null. */
function keyFor(jobName, workflow) {
  if (!workflow) return null;
  const candidates = [jobName, baseName(jobName), jobName.split(" / ")[0]];
  for (const [id, w] of Object.entries(workflow)) {
    const label = w.name ?? id;
    if (candidates.includes(label) || candidates.includes(id)) return id;
    if (candidates.some((c) => nameMatches(label, c))) return id;
  }
  return null;
}

const ms = (a, b) => (a && b ? Math.max(0, Date.parse(b) - Date.parse(a)) : null);

/**
 * One attempt's jobs as a pipeline.
 * @param {{ name: string, status: string|null, conclusion: string|null, startedAt: string|null, completedAt: string|null, url: string|null, id: number }[]} jobs
 * @param {Record<string, { name: string|null, needs: string[], matrix: boolean }> | null} workflow
 * @param {{ complete?: boolean }} [o] the run has finished: jobs it never made were skipped
 */
export function buildPipeline(jobs, workflow = null, { complete = false } = {}) {
  const groups = new Map(); // key → { label, members }
  const declared = workflow ? Object.keys(workflow) : [];
  for (const id of declared) groups.set(id, { label: workflow[id].name && !workflow[id].name.includes("${{") ? workflow[id].name : id, members: [], declared: true });
  for (const job of jobs) {
    const key = keyFor(job.name, workflow) ?? `job:${baseName(job.name)}`;
    if (!groups.has(key)) groups.set(key, { label: baseName(job.name), members: [], declared: false });
    groups.get(key).members.push(job);
  }
  const nodes = [];
  for (const [id, g] of groups) {
    const members = [...g.members].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const states = members.map((j) => stateOf(j.status, j.conclusion));
    // A declared job with nothing yet waits for the jobs it needs; once the run is over, it was skipped.
    const state = members.length ? combine(states) : complete ? "skipped" : "queued";
    const starts = members.map((j) => j.startedAt).filter(Boolean).sort();
    const ends = members.map((j) => j.completedAt).filter(Boolean).sort();
    const allDone = members.length > 0 && members.every((j) => j.status === "completed");
    const failed = members.find((j) => stateOf(j.status, j.conclusion) === "failure");
    nodes.push({
      id,
      label: g.label,
      state,
      matrix: members.length > 1 || Boolean(workflow?.[id]?.matrix),
      jobs: members.map((j, i) => ({ id: j.id, name: j.name, state: states[i], startedAt: j.startedAt, completedAt: j.completedAt, durationMs: ms(j.startedAt, j.completedAt), url: j.url })),
      startedAt: starts[0] ?? null,
      completedAt: allDone ? ends.at(-1) ?? null : null,
      durationMs: allDone ? ms(starts[0], ends.at(-1)) : null,
      url: (failed ?? members[0])?.url ?? null,
      needs: (workflow?.[id]?.needs ?? []).filter((n) => groups.has(n)),
    });
  }
  // Stages: a job's column is one more than the furthest job it needs.
  const depth = layers(nodes);
  for (const n of nodes) n.column = depth.get(n.id) ?? 0;
  // Within a stage: the workflow's order, then the order jobs started.
  const order = new Map(nodes.map((n, i) => [n.id, i]));
  nodes.sort((a, b) => a.column - b.column || order.get(a.id) - order.get(b.id));
  const edges = nodes.flatMap((n) => n.needs.map((from) => ({ from, to: n.id })));
  return { nodes, edges, columns: nodes.reduce((m, n) => Math.max(m, n.column + 1), 0), edgesKnown: Boolean(workflow) };
}

/**
 * Each node's stage, without recursion (a needs chain can be as long as the
 * workflow file makes it): the longest path from a node with no needs, by
 * Kahn's order. A cycle (not a valid workflow) leaves its nodes at 0.
 */
export function layers(nodes) {
  const ids = new Set(nodes.map((n) => n.id));
  const waiting = new Map(nodes.map((n) => [n.id, n.needs.filter((x) => ids.has(x) && x !== n.id).length]));
  const after = new Map(nodes.map((n) => [n.id, []]));
  for (const n of nodes) for (const x of n.needs) if (ids.has(x) && x !== n.id) after.get(x).push(n.id);
  const depth = new Map(nodes.map((n) => [n.id, 0]));
  const ready = nodes.filter((n) => waiting.get(n.id) === 0).map((n) => n.id);
  for (let i = 0; i < ready.length; i++) {
    const id = ready[i];
    for (const next of after.get(id)) {
      depth.set(next, Math.max(depth.get(next), depth.get(id) + 1));
      waiting.set(next, waiting.get(next) - 1);
      if (waiting.get(next) === 0) ready.push(next);
    }
  }
  for (const n of nodes) if (waiting.get(n.id) > 0) depth.set(n.id, 0);
  return depth;
}

/**
 * Every attempt of a run as its own pipeline, oldest first: a re-run keeps
 * the earlier attempts, and the page can show them.
 */
export function attemptsOf(run, jobs, workflow = null) {
  const byAttempt = new Map();
  for (const j of jobs) {
    const a = j.attempt ?? 1;
    if (!byAttempt.has(a)) byAttempt.set(a, []);
    byAttempt.get(a).push(j);
  }
  if (!byAttempt.has(run.attempt ?? 1)) byAttempt.set(run.attempt ?? 1, []);
  return [...byAttempt.keys()].sort((a, b) => a - b).map((attempt) => {
    const latest = attempt === (run.attempt ?? 1);
    const complete = latest ? run.status === "completed" : true;
    const pipeline = buildPipeline(byAttempt.get(attempt), workflow, { complete });
    return { attempt, latest, state: latest ? stateOf(run.status, run.conclusion) : combine(pipeline.nodes.map((n) => n.state)), pipeline };
  });
}

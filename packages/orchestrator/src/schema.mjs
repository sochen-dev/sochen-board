/**
 * Workflow definitions: `.sochen/workflows/*.yaml` in a repo.
 *
 * A definition is read with the `yaml` package and checked against the
 * schema below (README.md has the public version). Every problem is
 * reported with the line and column it is on, all of them at once, so a
 * person fixing a file sees the whole list rather than one error per try.
 *
 * What comes out is a plain, normalised object: every default filled in,
 * durations in milliseconds, `needs` complete (a join needs its fan-out).
 * Its sha256 is the workflow's digest; a changed file is a new version.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { LineCounter, isMap, isScalar, isSeq, parseDocument } from "yaml";
import { FLEET_AGENTS } from "@sochen/engine/fleet.mjs";
import { policyFor } from "@sochen/engine/agent-policy.mjs";

export const WORKFLOW_DIR = join(".sochen", "workflows");

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const STEP_ID = /^[a-z][a-z0-9-]{0,39}$/;
const INPUT = /^[a-z][a-z0-9_]{0,39}$/;
const TIME_OF_DAY = /^([01]\d|2[0-3]):([0-5]\d)$/;
const PERMISSIONS = ["read-only", "ask", "edits"];
export const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
/** Services an input can be filled from: an issue, an error, a ticket. */
export const SOURCE_SERVICES = ["github", "linear", "sentry", "hubspot"];
/** Where a finished run can be told about; "source" is the item the run started from. */
export const NOTIFY_TARGETS = ["slack", "github", "linear", "hubspot", "source"];
/** What a notification may say; the person's own ticks in the app narrow it further. */
export const NOTIFY_FIELDS = ["workflow", "status", "repo", "reason", "duration", "source", "branch", "tests", "task", "reply"];
const RUN_ENDS = ["succeeded", "failed", "canceled"];
const MAX_NOTIFY = 10;

/** The key that makes a step what it is; exactly one per step. */
const KIND_KEYS = { prompt: "agent", gate: "gate", person: "person", fanout: "fanout", join: "join", merge: "merge", wait: "wait" };
const STEP_KEYS = {
  agent: ["id", "needs", "prompt", "agent", "permission", "silence"],
  gate: ["id", "needs", "gate"],
  person: ["id", "needs", "person"],
  fanout: ["id", "needs", "fanout"],
  join: ["id", "needs", "join"],
  merge: ["id", "needs", "merge"],
  wait: ["id", "needs", "wait"],
};
/** What `{{steps.<id>.<field>}}` may read, by the kind of step it names. */
const FIELDS = {
  agent: ["reply"],
  fanout: ["replies"],
  join: ["replies"],
  gate: ["verdict", "reason"],
  person: ["answer"],
  merge: ["commit"],
  wait: [],
};

export const DEFAULT_BUDGET = { timeMs: 8 * 3_600_000, attempts: 30 };
const MAX_STEPS = 100;
const MAX_CHILDREN = 16;

const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;

/** "10m" → 600000. Units: ms, s, m, h, d. Null when it is not a duration. */
export function parseDuration(text) {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/.exec(String(text ?? "").trim());
  if (!m) return null;
  const ms = Math.round(Number(m[1]) * { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2]]);
  return ms > 0 ? ms : null;
}

/** "file:line:col: message", the shape editors and terminals link. */
export const formatError = (e) => `${e.file ?? "workflow"}:${e.line}:${e.col}: ${e.message}`;

export class WorkflowError extends Error {
  constructor(errors) {
    super(errors.map(formatError).join("\n"));
    this.name = "WorkflowError";
    this.errors = errors;
  }
}

/** The agents a step may name, as `{ id: driver }`. */
export const knownAgents = () => Object.fromEntries(Object.entries(FLEET_AGENTS).map(([id, entry]) => [id, entry.driver]));

const quoteList = (items) => items.map((i) => `"${i}"`).join(", ");

/**
 * Why `agent` cannot run in a workflow, or null when it can. A workflow
 * is automation from end to end, so an agent that runs only when the
 * person drives it is refused here, where the file is read.
 */
export function automationRefusal(agent, what, policyOf = policyFor) {
  const policy = policyOf(agent);
  if (policy.use !== "interactive") return null;
  return `${what} uses agent "${agent}", which runs only when you drive it: ${policy.why} Pick an agent that may run on its own`;
}

/**
 * Read one definition. Returns `{ workflow, errors }`: the normalised
 * workflow when there are no errors, else null and every error found.
 * `agents` is `{ id: driver }`, the agents steps may name; `policyOf`
 * says which of them may run on their own (agent-policy.mjs).
 */
export function parseWorkflow(source, { file = null, agents = knownAgents(), defaults: over = null, policyOf = policyFor } = {}) {
  const lineCounter = new LineCounter();
  const doc = parseDocument(String(source ?? ""), { lineCounter, prettyErrors: false, uniqueKeys: true });
  const errors = [];
  const at = (node) => lineCounter.linePos(node?.range?.[0] ?? 0);
  const error = (node, message) => errors.push({ file, ...at(node), message });

  if (doc.errors.length) {
    for (const e of doc.errors) {
      const pos = e.linePos?.[0] ?? lineCounter.linePos(e.pos?.[0] ?? 0);
      errors.push({ file, line: pos.line, col: pos.col, message: `not valid YAML: ${String(e.message).split("\n")[0]}` });
    }
    return { workflow: null, errors };
  }
  if (!doc.contents || (isScalar(doc.contents) && doc.contents.value === null)) {
    error(null, "the file is empty; a workflow needs a name and steps");
    return { workflow: null, errors };
  }

  // ── Reading nodes ──────────────────────────────────────────────────

  /** A mapping's entries by key, or null (with an error) if it is not one. */
  const entries = (node, what) => {
    if (!isMap(node)) {
      error(node, `${what} should be a mapping of "key: value" lines`);
      return null;
    }
    const out = new Map();
    for (const pair of node.items) {
      if (!isScalar(pair.key) || typeof pair.key.value !== "string") {
        error(pair.key, `${what} has a key that is not a plain word`);
        continue;
      }
      out.set(pair.key.value, { key: pair.key, node: pair.value, owner: pair.key });
    }
    return out;
  };
  const onlyKeys = (map, allowed, what) => {
    for (const [key, entry] of map) {
      if (!allowed.includes(key)) error(entry.key, `${what} has no "${key}"; it takes ${quoteList(allowed)}`);
    }
  };
  /** The node an error about this entry should point at: its value, or its key when empty. */
  const where = (entry) => entry.node ?? entry.owner;
  const isEmpty = (entry) => !entry.node || (isScalar(entry.node) && entry.node.value === null);
  const text = (entry, what, { required = false } = {}) => {
    if (!entry || isEmpty(entry)) {
      if (required && entry) error(where(entry), `${what} is empty`);
      return null;
    }
    if (!isScalar(entry.node) || typeof entry.node.value !== "string") {
      error(where(entry), `${what} should be text`);
      return null;
    }
    if (required && !entry.node.value.trim()) {
      error(where(entry), `${what} is empty`);
      return null;
    }
    return entry.node.value;
  };
  const duration = (entry, what) => {
    if (!entry) return null;
    const value = isScalar(entry.node) ? entry.node.value : undefined;
    const ms = typeof value === "string" ? parseDuration(value) : null;
    if (ms === null) error(where(entry), `${what} should be a duration such as 30s, 10m, 4h or 2d`);
    return ms;
  };
  const oneOf = (entry, choices, what, fallback) => {
    if (!entry) return fallback;
    const value = isScalar(entry.node) ? entry.node.value : undefined;
    if (!choices.includes(value)) {
      error(where(entry), `${what} should be one of ${quoteList(choices)}`);
      return fallback;
    }
    return value;
  };
  const words = (entry, what) => {
    if (!entry || isEmpty(entry)) return [];
    if (isScalar(entry.node) && typeof entry.node.value === "string") return [{ value: entry.node.value, node: entry.node }];
    if (!isSeq(entry.node)) {
      error(where(entry), `${what} should be a list, such as [a, b]`);
      return [];
    }
    const out = [];
    for (const item of entry.node.items) {
      if (!isScalar(item) || typeof item.value !== "string") error(item, `${what} should list plain words`);
      else out.push({ value: item.value, node: item });
    }
    return out;
  };

  // ── The top level ──────────────────────────────────────────────────

  const root = entries(doc.contents, "a workflow");
  if (!root) return { workflow: null, errors };
  onlyKeys(root, ["name", "description", "inputs", "budget", "defaults", "steps", "notify"], "a workflow");

  const nameEntry = root.get("name");
  let name = null;
  if (!nameEntry) error(doc.contents, 'a workflow needs a "name"');
  else {
    name = text(nameEntry, "name", { required: true });
    if (name !== null && !NAME.test(name)) {
      error(where(nameEntry), "name should be lowercase letters, digits and dashes, such as implement-and-review");
    }
  }
  const description = root.has("description") ? text(root.get("description"), "description") : null;

  const inputs = {};
  if (root.has("inputs") && !isEmpty(root.get("inputs"))) {
    const map = entries(root.get("inputs").node, "inputs");
    for (const [key, entry] of map ?? []) {
      if (!INPUT.test(key)) error(entry.key, `input "${key}" should be lowercase letters, digits and underscores`);
      const input = { description: null, required: true, default: null };
      if (!isEmpty(entry)) {
        const fields = entries(entry.node, `input "${key}"`);
        if (fields) {
          onlyKeys(fields, ["description", "required", "default", "from"], `input "${key}"`);
          input.description = text(fields.get("description"), "description");
          if (fields.has("required")) {
            const value = isScalar(fields.get("required").node) ? fields.get("required").node.value : null;
            if (typeof value !== "boolean") error(where(fields.get("required")), "required should be true or false");
            else input.required = value;
          }
          if (fields.has("default")) {
            input.default = text(fields.get("default"), "default");
            input.required = false;
          }
          if (fields.has("from")) {
            const from = words(fields.get("from"), `input "${key}"'s from`);
            for (const f of from) if (!SOURCE_SERVICES.includes(f.value)) error(f.node, `input "${key}" can be filled from ${quoteList(SOURCE_SERVICES)}, not "${f.value}"`);
            // Only when given, so existing definitions keep their digest.
            if (from.length) input.from = [...new Set(from.map((f) => f.value))];
          }
        }
      }
      inputs[key] = input;
    }
  }

  const budget = { ...DEFAULT_BUDGET };
  if (root.has("budget") && !isEmpty(root.get("budget"))) {
    const map = entries(root.get("budget").node, "budget");
    if (map) {
      onlyKeys(map, ["time", "attempts"], "budget");
      if (map.has("time")) budget.timeMs = duration(map.get("time"), "budget time") ?? budget.timeMs;
      if (map.has("attempts")) {
        const value = isScalar(map.get("attempts").node) ? map.get("attempts").node.value : null;
        if (!Number.isInteger(value) || value < 1 || value > 500) error(where(map.get("attempts")), "budget attempts should be a whole number from 1 to 500");
        else budget.attempts = value;
      }
    }
  }

  const defaults = { agent: "claude", permission: "ask", silenceMs: null };
  if (root.has("defaults") && !isEmpty(root.get("defaults"))) {
    const map = entries(root.get("defaults").node, "defaults");
    if (map) {
      onlyKeys(map, ["agent", "permission", "silence"], "defaults");
      if (map.has("agent")) defaults.agent = text(map.get("agent"), "the default agent", { required: true }) ?? defaults.agent;
      defaults.permission = oneOf(map.get("permission"), PERMISSIONS, "the default permission", defaults.permission);
      if (map.has("silence")) defaults.silenceMs = duration(map.get("silence"), "the default silence");
    }
  }
  // A factory's station can set the agent and permission its steps use
  // when they do not name their own; it outranks the file's own defaults.
  if (over?.agent) defaults.agent = over.agent;
  if (over?.permission) defaults.permission = over.permission;

  // ── Notifications ──────────────────────────────────────────────────

  let notify = null;
  if (root.has("notify") && !isEmpty(root.get("notify"))) {
    const entry = root.get("notify");
    if (!isSeq(entry.node)) error(where(entry), 'notify should be a list, each item starting with "- to:"');
    else if (entry.node.items.length > MAX_NOTIFY) error(where(entry), `a workflow has at most ${MAX_NOTIFY} notifications`);
    else {
      notify = [];
      for (const item of entry.node.items) {
        const map = entries(item, "a notification");
        if (!map) continue;
        onlyKeys(map, ["to", "on", "issue", "state", "fields", "note"], "a notification");
        if (!map.has("to")) {
          error(item, `a notification needs "to": one of ${quoteList(NOTIFY_TARGETS)}`);
          continue;
        }
        const to = oneOf(map.get("to"), NOTIFY_TARGETS, "a notification's to", null);
        if (!to) continue;
        const n = { to, on: ["succeeded", "failed"] };
        if (map.has("on")) {
          const on = words(map.get("on"), "a notification's on");
          for (const w of on) if (!RUN_ENDS.includes(w.value)) error(w.node, `"${w.value}" is not how a run ends; use ${quoteList(RUN_ENDS)}`);
          if (on.length) n.on = [...new Set(on.map((w) => w.value))];
        }
        const needsIssue = ["github", "linear", "hubspot"].includes(to);
        if (map.has("issue")) {
          if (!needsIssue) error(map.get("issue").key, `a notification to ${to} takes no "issue"`);
          n.issue = text(map.get("issue"), "a notification's issue", { required: true });
          const shape = { github: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/, linear: /^[A-Za-z][A-Za-z0-9_]{0,9}-\d+$/, hubspot: /^(ticket|deal)\/\d+$/ }[to];
          const example = { github: "owner/repo#12", linear: "ENG-123", hubspot: "ticket/123" }[to];
          if (n.issue && shape && !shape.test(n.issue)) error(where(map.get("issue")), `a ${to} issue looks like ${example}`);
        } else if (needsIssue) error(map.get("to").key, `a notification to ${to} needs "issue", such as ${{ github: "owner/repo#12", linear: "ENG-123", hubspot: "ticket/123" }[to]}`);
        if (map.has("state")) {
          if (to !== "linear" && to !== "source") error(map.get("state").key, 'only a notification to linear (or to a Linear source) takes "state"');
          n.state = text(map.get("state"), "a notification's state", { required: true });
        }
        if (map.has("fields")) {
          const fields = words(map.get("fields"), "a notification's fields");
          for (const f of fields) if (!NOTIFY_FIELDS.includes(f.value)) error(f.node, `"${f.value}" is not a field a notification can carry; use ${quoteList(NOTIFY_FIELDS)}`);
          n.fields = [...new Set(fields.map((f) => f.value))];
        }
        if (map.has("note")) n.note = text(map.get("note"), "a notification's note", { required: true });
        if (to === "source" && !Object.values(inputs).some((i) => i.from)) {
          error(map.get("to").node, 'a notification to "source" needs an input with "from", so the run has an issue to answer');
        }
        notify.push(n);
      }
    }
  }

  // ── Steps ──────────────────────────────────────────────────────────

  const steps = [];
  const nodes = new Map(); // id → { node, needsNode, refs: [{ text, node }] }
  const stepsEntry = root.get("steps");
  if (!stepsEntry || isEmpty(stepsEntry)) error(stepsEntry?.owner ?? doc.contents, 'a workflow needs "steps", a list of at least one');
  else if (!isSeq(stepsEntry.node)) error(where(stepsEntry), "steps should be a list, each item starting with \"- id:\"");
  else if (!stepsEntry.node.items.length) error(stepsEntry.owner, 'a workflow needs "steps", a list of at least one');
  else if (stepsEntry.node.items.length > MAX_STEPS) error(where(stepsEntry), `a workflow has at most ${MAX_STEPS} steps`);
  else {
    for (const item of stepsEntry.node.items) {
      const map = entries(item, "a step");
      if (!map) continue;
      const idEntry = map.get("id");
      const id = idEntry ? text(idEntry, "a step's id", { required: true }) : null;
      if (!idEntry) {
        error(item, 'every step needs an "id"');
        continue;
      }
      if (id === null) continue;
      if (!STEP_ID.test(id)) error(where(idEntry), `step id "${id}" should start with a letter and use lowercase letters, digits and dashes`);
      if (nodes.has(id)) {
        error(where(idEntry), `step id "${id}" is used twice`);
        continue;
      }
      const label = `step "${id}"`;
      const kinds = Object.keys(KIND_KEYS).filter((key) => map.has(key));
      if (kinds.length !== 1) {
        error(kinds.length ? map.get(kinds[1]).key : item, kinds.length
          ? `${label} has both "${kinds[0]}" and "${kinds[1]}"; a step does one thing`
          : `${label} needs one of ${quoteList(Object.keys(KIND_KEYS))}`);
        nodes.set(id, { node: item, refs: [] });
        continue;
      }
      const kind = KIND_KEYS[kinds[0]];
      onlyKeys(map, STEP_KEYS[kind], label);
      const needs = words(map.get("needs"), `${label}'s needs`);
      const step = { id, kind, needs: needs.map((n) => n.value) };
      const info = { node: item, needs, refs: [], kind, idNode: where(idEntry) };

      const agentFields = (fields, what) => {
        const agentEntry = fields.get("agent");
        const agent = agentEntry ? text(agentEntry, `${what}'s agent`, { required: true }) : defaults.agent;
        if (agent && !Object.hasOwn(agents, agent)) {
          error(agentEntry ? where(agentEntry) : item, `${what} names agent "${agent}", which Sochen Board does not know; use one of ${quoteList(Object.keys(agents))}`);
        } else if (agent) {
          const refusal = automationRefusal(agent, what, policyOf);
          if (refusal) error(agentEntry ? where(agentEntry) : item, refusal);
        }
        const permission = oneOf(fields.get("permission"), PERMISSIONS, `${what}'s permission`, defaults.permission);
        if (agents[agent] === "acp" && permission !== "ask") {
          error(where(fields.get("permission") ?? agentEntry ?? { owner: item }), `${what} uses agent "${agent}", which speaks ACP and only runs with permission "ask"`);
        }
        const silenceMs = fields.has("silence") ? duration(fields.get("silence"), `${what}'s silence`) : defaults.silenceMs;
        return { agent, permission, silenceMs };
      };

      if (kind === "agent") {
        const promptEntry = map.get("prompt");
        step.prompt = text(promptEntry, `${label}'s prompt`, { required: true }) ?? "";
        Object.assign(step, agentFields(map, label));
        info.refs.push({ text: step.prompt, node: where(promptEntry) });
      } else if (kind === "gate") {
        const entry = map.get("gate");
        step.command = null;
        step.timeoutMs = null;
        step.fix = null;
        if (!isEmpty(entry)) {
          const fields = entries(entry.node, `${label}'s gate`);
          if (fields) {
            onlyKeys(fields, ["command", "timeout", "fix"], `${label}'s gate`);
            step.command = text(fields.get("command"), "the gate's command", { required: fields.has("command") });
            if (fields.has("timeout")) step.timeoutMs = duration(fields.get("timeout"), "the gate's timeout");
            if (fields.has("fix")) {
              step.fix = text(fields.get("fix"), "the gate's fix step", { required: true });
              info.fixNode = where(fields.get("fix"));
            }
          }
        }
      } else if (kind === "person") {
        const entry = map.get("person");
        step.answer = "approve";
        if (!isEmpty(entry) && isScalar(entry.node)) {
          step.ask = text(entry, `${label}'s question`, { required: true }) ?? "";
          info.refs.push({ text: step.ask, node: where(entry) });
        } else {
          const fields = isEmpty(entry) ? null : entries(entry.node, `${label}'s person`);
          if (!fields?.has("ask")) error(where(entry), `${label} needs "ask": what to ask the person`);
          if (fields) {
            onlyKeys(fields, ["ask", "answer"], `${label}'s person`);
            step.ask = text(fields.get("ask"), `${label}'s question`, { required: true }) ?? "";
            step.answer = oneOf(fields.get("answer"), ["approve", "text"], `${label}'s answer`, "approve");
            if (fields.has("ask")) info.refs.push({ text: step.ask, node: where(fields.get("ask")) });
          }
        }
      } else if (kind === "fanout") {
        const entry = map.get("fanout");
        const fields = isEmpty(entry) ? new Map() : entries(entry.node, `${label}'s fanout`);
        if (fields && !fields.size) error(where(entry), `${label}'s fanout needs "each" and "prompt"`);
        else if (fields) {
          onlyKeys(fields, ["each", "prompt", "agent", "permission", "require", "silence", "parallel"], `${label}'s fanout`);
          const each = words(fields.get("each"), `${label}'s each`);
          if (!fields.has("each")) error(where(entry), `${label}'s fanout needs "each": a list of 2 to ${MAX_CHILDREN} items, one child each`);
          else if (each.length < 2 || each.length > MAX_CHILDREN) error(where(fields.get("each")), `${label}'s each should list 2 to ${MAX_CHILDREN} items`);
          step.each = each.map((e) => e.value);
          step.prompt = text(fields.get("prompt"), `${label}'s prompt`, { required: true }) ?? "";
          if (!fields.has("prompt")) error(where(entry), `${label}'s fanout needs "prompt"; {{item}} in it is each item`);
          else info.refs.push({ text: step.prompt, node: where(fields.get("prompt")), item: true });
          step.require = oneOf(fields.get("require"), ["all", "any"], `${label}'s require`, "all");
          // Children at once. Unset: one at a time on a personal plan, else all of them.
          if (fields.has("parallel")) {
            const p = fields.get("parallel");
            const value = isScalar(p.node) ? p.node.value : null;
            if (!Number.isInteger(value) || value < 1 || value > MAX_CHILDREN) error(where(p), `${label}'s parallel should be a whole number from 1 to ${MAX_CHILDREN}`);
            else step.parallel = value;
          }
          Object.assign(step, agentFields(fields, label));
        }
      } else if (kind === "join") {
        step.from = text(map.get("join"), `${label}'s join`, { required: true });
        info.joinNode = where(map.get("join"));
        if (step.from && !step.needs.includes(step.from)) step.needs.push(step.from);
      } else if (kind === "merge") {
        const entry = map.get("merge");
        step.message = null;
        step.fix = null;
        if (!isEmpty(entry)) {
          const fields = entries(entry.node, `${label}'s merge`);
          if (fields) {
            onlyKeys(fields, ["message", "fix"], `${label}'s merge`);
            step.message = text(fields.get("message"), "the merge message", { required: fields.has("message") });
            if (step.message) info.refs.push({ text: step.message, node: where(fields.get("message")) });
            // With the app's CI gate on: the step that gets a red CI's failure, as a gate's fix gets red tests.
            if (fields.has("fix")) {
              step.fix = text(fields.get("fix"), "the merge's fix step", { required: true });
              info.fixNode = where(fields.get("fix"));
            }
          }
        }
      } else if (kind === "wait") {
        const entry = map.get("wait");
        const fields = isEmpty(entry) ? new Map() : entries(entry.node, `${label}'s wait`);
        if (fields && !fields.size) error(where(entry), `${label}'s wait needs "for" (a duration) or "until" (a time of day)`);
        else if (fields) {
          onlyKeys(fields, ["for", "until", "days"], `${label}'s wait`);
          if (fields.has("for") === fields.has("until")) {
            error(where(entry), `${label}'s wait takes exactly one of "for" (a duration) and "until" (a time of day)`);
          }
          if (fields.has("for")) step.forMs = duration(fields.get("for"), `${label}'s wait`);
          if (fields.has("until")) {
            step.until = text(fields.get("until"), `${label}'s until`, { required: true });
            if (step.until && !TIME_OF_DAY.test(step.until)) error(where(fields.get("until")), `${label}'s until should be a 24-hour time such as "02:30"`);
            const days = words(fields.get("days"), `${label}'s days`);
            for (const d of days) if (!DAYS.includes(d.value)) error(d.node, `"${d.value}" is not a day; use ${quoteList(DAYS)}`);
            step.days = days.length ? days.map((d) => d.value) : [...DAYS];
          } else if (fields.has("days")) error(fields.get("days").key, `${label}'s days go with "until"`);
        }
      }
      steps.push(step);
      nodes.set(id, info);
    }
  }

  // ── The graph ──────────────────────────────────────────────────────

  const byId = new Map(steps.map((s) => [s.id, s]));
  for (const step of steps) {
    const info = nodes.get(step.id);
    for (const need of info.needs ?? []) {
      if (need.value === step.id) error(need.node, `step "${step.id}" cannot need itself`);
      else if (!byId.has(need.value) && !nodes.has(need.value)) error(need.node, `step "${step.id}" needs "${need.value}", and there is no step with that id`);
    }
    if (step.kind === "join" && step.from) {
      const from = byId.get(step.from);
      if (!from) error(info.joinNode, `step "${step.id}" joins "${step.from}", and there is no step with that id`);
      else if (from.kind !== "fanout") error(info.joinNode, `step "${step.id}" joins "${step.from}", which is not a fanout`);
    }
    step.needs = [...new Set(step.needs.filter((n) => n !== step.id && byId.has(n)))];
  }

  // Needs must form a DAG: report each cycle once, where it closes.
  const state = new Map(); // id → "open" | "done"
  let cyclic = false;
  const visit = (id, path) => {
    if (state.get(id) === "done") return;
    if (state.get(id) === "open") {
      cyclic = true;
      const loop = [...path.slice(path.indexOf(id)), id];
      const info = nodes.get(path.at(-1));
      const needNode = info.needs?.find((n) => n.value === id)?.node ?? info.idNode;
      error(needNode, `steps wait on each other in a circle: ${loop.join(" → ")}`);
      return;
    }
    state.set(id, "open");
    for (const need of byId.get(id)?.needs ?? []) visit(need, [...path, id]);
    state.set(id, "done");
  };
  for (const step of steps) visit(step.id, []);

  if (!cyclic) {
    const ancestors = new Map();
    const ancestorsOf = (id) => {
      if (ancestors.has(id)) return ancestors.get(id);
      const set = new Set();
      for (const need of byId.get(id)?.needs ?? []) {
        set.add(need);
        for (const a of ancestorsOf(need)) set.add(a);
      }
      ancestors.set(id, set);
      return set;
    };
    for (const step of steps) {
      const info = nodes.get(step.id);
      const before = ancestorsOf(step.id);
      for (const ref of info.refs) {
        for (const m of ref.text.matchAll(PLACEHOLDER)) {
          const parts = m[1].split(".");
          if (parts[0] === "inputs" && parts.length === 2) {
            if (!Object.hasOwn(inputs, parts[1])) error(ref.node, `{{${m[1]}}} names input "${parts[1]}", which "inputs" does not declare`);
          } else if (parts[0] === "item" && parts.length === 1) {
            if (!ref.item) error(ref.node, "{{item}} only means something in a fanout's prompt");
          } else if (parts[0] === "steps" && parts.length === 3) {
            const target = byId.get(parts[1]);
            if (!target) error(ref.node, `{{${m[1]}}} names step "${parts[1]}", and there is no step with that id`);
            else if (!before.has(parts[1])) error(ref.node, `{{${m[1]}}} reads step "${parts[1]}", which "${step.id}" does not wait for; add it to needs`);
            else if (!FIELDS[target.kind].includes(parts[2])) {
              error(ref.node, `{{${m[1]}}}: a ${target.kind} step has ${FIELDS[target.kind].length ? quoteList(FIELDS[target.kind]) : "nothing to read"}`);
            }
          } else {
            error(ref.node, `{{${m[1]}}} is not something a workflow can fill in; use {{inputs.<name>}}, {{steps.<id>.reply}} or, in a fanout, {{item}}`);
          }
        }
      }
      if ((step.kind === "gate" || step.kind === "merge") && step.fix) {
        const fix = byId.get(step.fix);
        const whose = `the ${step.kind}'s fix`;
        if (!fix) error(info.fixNode, `${whose} names "${step.fix}", and there is no step with that id`);
        else if (fix.kind !== "agent") error(info.fixNode, `${whose} should be an agent step; "${step.fix}" is a ${fix.kind} step`);
        else if (!before.has(step.fix)) error(info.fixNode, `${whose} should be a step "${step.id}" waits for; "${step.fix}" is not`);
      }
    }
  }

  errors.sort((a, b) => a.line - b.line || a.col - b.col);
  if (errors.length) return { workflow: null, errors };
  return {
    workflow: { name, description, inputs, budget, steps, ...(notify?.length ? { notify } : {}) },
    errors,
  };
}

/** The text of every `.sochen/workflows/*.yaml` (and `.yml`) in a repo, by file name. */
export async function readWorkflowFiles(repo) {
  const dir = join(repo, WORKFLOW_DIR);
  let names = [];
  try {
    names = (await readdir(dir)).filter((n) => /\.ya?ml$/i.test(n)).sort();
  } catch {
    return [];
  }
  return Promise.all(names.map(async (name) => ({ file: join(dir, name), text: await readFile(join(dir, name), "utf8") })));
}

/** The sha256 of a normalised workflow: same definition, same digest. */
export function digestOf(workflow) {
  return createHash("sha256").update(JSON.stringify(workflow)).digest("hex");
}

/**
 * Read every `.sochen/workflows/*.yaml` (and `.yml`) in a repo. Returns
 * `{ workflows: [{ file, workflow }], errors }`; one bad file never hides
 * the good ones.
 */
export async function loadWorkflows(repo, { agents, policyOf } = {}) {
  const workflows = [];
  const errors = [];
  const seen = new Map();
  for (const { file, text } of await readWorkflowFiles(repo)) {
    const parsed = parseWorkflow(text, { file, agents, policyOf });
    errors.push(...parsed.errors);
    if (!parsed.workflow) continue;
    if (seen.has(parsed.workflow.name)) {
      errors.push({ file, line: 1, col: 1, message: `workflow "${parsed.workflow.name}" is also defined in ${seen.get(parsed.workflow.name)}` });
      continue;
    }
    seen.set(parsed.workflow.name, file);
    workflows.push({ file, workflow: parsed.workflow });
  }
  return { workflows, errors };
}

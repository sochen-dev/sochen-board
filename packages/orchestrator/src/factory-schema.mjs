/**
 * Factory definitions: `.sochen/factory.yaml` in a repo.
 *
 * A factory is a long-running line that turns incoming work into merged
 * changes. It names where work comes in (intake), which workflow each kind
 * of work goes to (stations), how much it may do (limits), when it stops
 * itself (the stop rule), which steps always wait for a person, and what
 * it measures afterwards. README.md has the public schema.
 *
 * As with workflows, every problem is reported at once with its line and
 * column, and what comes out is a plain, normalised object whose sha256 is
 * the factory's digest. A station's workflow is checked here too, with the
 * station's agent and permission, and must ask a person before it merges.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { LineCounter, isMap, isScalar, isSeq, parseDocument } from "yaml";
import { parseCron, parseQuiet } from "./cron.mjs";
import { policyFor } from "@sochen/engine/agent-policy.mjs";
import { fallbackRefusal } from "@sochen/engine/plan-limits.mjs";
import { automationRefusal, knownAgents, parseDuration, parseWorkflow, readWorkflowFiles } from "./schema.mjs";

export const FACTORY_FILE = join(".sochen", "factory.yaml");

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const STATION_ID = /^[a-z][a-z0-9-]{0,39}$/;
const PERMISSIONS = ["read-only", "ask", "edits"];
/** Where work can come in from: services, a schedule, or a person typing it. */
export const INTAKE_KINDS = ["github", "linear", "sentry", "slack", "schedule", "manual"];
/** A Slack channel: its id (C…, G…), or its name, with or without "#". */
const SLACK_CHANNEL = /^(?:[CG][A-Z0-9]{6,}|#?[a-z0-9][a-z0-9._-]{0,79})$/;
/** A Slack user id (U…, or W… on Enterprise Grid). */
const SLACK_USER = /^[UW][A-Z0-9]{2,}$/;
/** How often a Slack channel is read when the file does not say, and never more often than once a minute. */
const SLACK_EVERY_MS = 2 * 60_000;
/** What each service source takes, and which of it is required. */
const SOURCE_PARAMS = {
  github: { keys: ["repo", "label"], required: ["repo", "label"] },
  linear: { keys: ["team", "label"], required: ["team", "label"] },
  sentry: { keys: ["project", "release"], required: ["project"] },
};
const STEP_KINDS = ["agent", "gate", "person", "fanout", "join", "merge", "wait"];
const MAX_FACTORIES = 20;
const MAX_INTAKE = 20;
const MAX_STATIONS = 20;

export const FACTORY_DEFAULTS = {
  everyMs: 10 * 60_000,
  // Runs at once when the file does not say: one when a station's agent is
  // on a personal plan (factory.mjs decides, as it is signed in now).
  concurrent: 2,
  planConcurrent: 1,
  daily: { attempts: 40, timeMs: 8 * 3_600_000 },
  retries: 1,
  stop: { reverts: 0.2, red: 0.5, last: 10 },
  people: ["merge"],
  followupMs: 7 * 86_400_000,
  posthogAfterMs: 2 * 86_400_000,
};

const quoteList = (items) => items.map((i) => `"${i}"`).join(", ");

/** "20%" or 0.2 → 0.2; null when it is neither. */
function fraction(value) {
  if (typeof value === "number" && value >= 0 && value <= 1) return value;
  const m = /^(\d+(?:\.\d+)?)\s*%$/.exec(String(value ?? "").trim());
  if (!m) return null;
  const n = Number(m[1]) / 100;
  return n <= 1 ? n : null;
}

/**
 * Read one factory file. `workflows` is the repo's workflow files as
 * `[{ file, text }]`; each station must name one of them. Returns
 * `{ factories, errors }`, where each factory is `{ factory, workflows }`:
 * the normalised definition, and per station the workflow as that station
 * runs it.
 */
export function parseFactories(source, { file = null, agents = knownAgents(), workflows = [], policyOf = policyFor } = {}) {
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
    return { factories: [], errors };
  }
  if (!doc.contents || (isScalar(doc.contents) && doc.contents.value === null)) {
    error(null, 'the file is empty; it needs "factories", a list of at least one');
    return { factories: [], errors };
  }

  // ── Reading nodes (the same shapes and words as workflow files) ─────

  const isEmpty = (node) => !node || (isScalar(node) && node.value === null);
  const entries = (node, what) => {
    if (!isMap(node)) {
      error(node, `${what} should be a mapping of "key: value" lines`);
      return null;
    }
    const out = new Map();
    for (const pair of node.items) {
      if (!isScalar(pair.key) || typeof pair.key.value !== "string") error(pair.key, `${what} has a key that is not a plain word`);
      else out.set(pair.key.value, { key: pair.key, node: pair.value });
    }
    return out;
  };
  const onlyKeys = (map, allowed, what) => {
    for (const [key, entry] of map) if (!allowed.includes(key)) error(entry.key, `${what} has no "${key}"; it takes ${quoteList(allowed)}`);
  };
  const where = (entry) => (isEmpty(entry.node) ? entry.key : entry.node);
  const text = (entry, what, { required = true } = {}) => {
    if (!entry) return null;
    if (isEmpty(entry.node)) {
      if (required) error(where(entry), `${what} is empty`);
      return null;
    }
    const value = isScalar(entry.node) ? entry.node.value : undefined;
    if (typeof value !== "string" && typeof value !== "number") {
      error(where(entry), `${what} should be text`);
      return null;
    }
    const s = String(value).trim();
    if (required && !s) error(where(entry), `${what} is empty`);
    return s || null;
  };
  const whole = (entry, what, min, max, fallback) => {
    if (!entry) return fallback;
    const value = isScalar(entry.node) ? entry.node.value : null;
    if (!Number.isInteger(value) || value < min || value > max) {
      error(where(entry), `${what} should be a whole number from ${min} to ${max}`);
      return fallback;
    }
    return value;
  };
  const duration = (entry, what, fallback, minMs = 1) => {
    if (!entry) return fallback;
    const value = isScalar(entry.node) ? entry.node.value : undefined;
    const ms = typeof value === "string" ? parseDuration(value) : null;
    if (ms === null) error(where(entry), `${what} should be a duration such as 30s, 10m, 4h or 2d`);
    else if (ms < minMs) error(where(entry), `${what} should be at least ${Math.round(minMs / 60_000)}m`);
    return ms === null || ms < minMs ? fallback : ms;
  };
  const words = (entry, what) => {
    if (!entry || isEmpty(entry.node)) return [];
    if (isScalar(entry.node)) return [{ value: String(entry.node.value), node: entry.node }];
    if (!isSeq(entry.node)) {
      error(where(entry), `${what} should be a list, such as [a, b]`);
      return [];
    }
    const out = [];
    for (const item of entry.node.items) {
      if (!isScalar(item) || item.value === null || typeof item.value === "object") error(item, `${what} should list plain words`);
      else out.push({ value: String(item.value), node: item });
    }
    return out;
  };
  const percent = (entry, what) => {
    if (!entry) return undefined;
    if (isScalar(entry.node) && (entry.node.value === "off" || entry.node.value === false)) return null;
    const value = fraction(isScalar(entry.node) ? entry.node.value : null);
    if (value === null) error(where(entry), `${what} should be a share such as 20%, or off`);
    return value;
  };

  // ── The repo's workflows, by name ───────────────────────────────────

  const byName = new Map();
  for (const wf of workflows) {
    const parsed = parseWorkflow(wf.text, { file: wf.file, agents, policyOf });
    if (parsed.workflow && !byName.has(parsed.workflow.name)) byName.set(parsed.workflow.name, { ...wf, workflow: parsed.workflow });
    else if (!parsed.workflow) {
      // A broken file still has a name worth matching, to say why.
      const name = /^name:\s*["']?([a-z0-9-]+)/m.exec(wf.text)?.[1];
      if (name && !byName.has(name)) byName.set(name, { ...wf, workflow: null, errors: parsed.errors });
    }
  }

  // ── The top level ──────────────────────────────────────────────────

  const root = entries(doc.contents, "a factory file");
  if (!root) return { factories: [], errors };
  onlyKeys(root, ["factories"], "a factory file");
  const list = root.get("factories");
  if (!list || isEmpty(list.node)) {
    error(list?.key ?? doc.contents, 'a factory file needs "factories", a list of at least one');
    return { factories: [], errors };
  }
  if (!isSeq(list.node)) {
    error(where(list), 'factories should be a list, each item starting with "- name:"');
    return { factories: [], errors };
  }
  if (list.node.items.length > MAX_FACTORIES) error(where(list), `a repo has at most ${MAX_FACTORIES} factories`);

  const out = [];
  const names = new Set();
  for (const item of list.node.items.slice(0, MAX_FACTORIES)) {
    const before = errors.length;
    const map = entries(item, "a factory");
    if (!map) continue;
    onlyKeys(map, ["name", "description", "intake", "stations", "limits", "people", "measure"], "a factory");

    let name = null;
    if (!map.has("name")) error(item, 'a factory needs a "name"');
    else {
      name = text(map.get("name"), "name");
      if (name && !NAME.test(name)) error(where(map.get("name")), "name should be lowercase letters, digits and dashes, such as issues-to-merges");
      else if (name && names.has(name)) error(where(map.get("name")), `factory "${name}" is defined twice`);
      if (name) names.add(name);
    }
    const label = `factory "${name ?? "?"}"`;
    const description = map.has("description") ? text(map.get("description"), "description", { required: false }) : null;

    // Intake.
    const intake = [];
    const intakeEntry = map.get("intake");
    if (intakeEntry && !isEmpty(intakeEntry.node)) {
      if (!isSeq(intakeEntry.node)) error(where(intakeEntry), `${label}'s intake should be a list, such as "- github: { repo: owner/repo, label: agent }"`);
      else if (intakeEntry.node.items.length > MAX_INTAKE) error(where(intakeEntry), `a factory has at most ${MAX_INTAKE} intake sources`);
      else {
        for (const node of intakeEntry.node.items) {
          if (isScalar(node)) {
            if (node.value === "manual") intake.push({ kind: "manual" });
            else error(node, `an intake source is "manual" or one of ${quoteList(INTAKE_KINDS.filter((k) => k !== "manual"))} with its settings`);
            continue;
          }
          const fields = entries(node, "an intake source");
          if (!fields) continue;
          const kinds = INTAKE_KINDS.filter((k) => fields.has(k));
          if (kinds.length !== 1) {
            error(kinds.length ? fields.get(kinds[1]).key : node, kinds.length
              ? `an intake source has both "${kinds[0]}" and "${kinds[1]}"; give each its own line`
              : `an intake source needs one of ${quoteList(INTAKE_KINDS)}`);
            continue;
          }
          const kind = kinds[0];
          if (kind === "manual") {
            onlyKeys(fields, ["manual"], "a manual intake");
            intake.push({ kind: "manual" });
          } else if (kind === "schedule") {
            onlyKeys(fields, ["schedule"], "a schedule");
            const s = entries(fields.get("schedule").node, "a schedule");
            if (!s) continue;
            onlyKeys(s, ["cron", "task", "title"], "a schedule");
            if (!s.has("cron")) error(where(fields.get("schedule")), 'a schedule needs "cron", such as "30 9 * * mon-fri" (local time)');
            if (!s.has("task")) error(where(fields.get("schedule")), 'a schedule needs "task": what to do each time');
            const cron = text(s.get("cron"), "a schedule's cron");
            if (cron) {
              try {
                parseCron(cron);
              } catch (err) {
                error(where(s.get("cron")), err.message);
              }
            }
            const task = text(s.get("task"), "a schedule's task");
            const title = s.has("title") ? text(s.get("title"), "a schedule's title") : null;
            intake.push({ kind: "schedule", cron: cron ? parseCronSafe(cron) : null, task, title: title ?? (task ? task.split(/\r?\n/)[0].slice(0, 80) : null) });
          } else if (kind === "slack") {
            onlyKeys(fields, ["slack", "every"], "a slack intake");
            const p = isEmpty(fields.get("slack").node) ? new Map() : entries(fields.get("slack").node, "a slack intake");
            if (!p) continue;
            onlyKeys(p, ["channel", "keyword", "from"], "a slack intake");
            const at = where(fields.get("slack"));
            let channel = null;
            if (!p.has("channel")) error(at, 'a slack intake needs "channel": its id (C0123456789) or its name (#requests)');
            else if (isEmpty(p.get("channel").node)) {
              // In YAML, "# …" after a space is a comment.
              error(where(p.get("channel")), 'slack\'s channel is empty; a name that starts with "#" needs quotes: "#requests"');
            } else {
              channel = text(p.get("channel"), "slack's channel");
              if (channel && !SLACK_CHANNEL.test(channel)) error(where(p.get("channel")), "slack's channel is a channel id, such as C0123456789, or a name, such as #requests");
            }
            let keyword = "sochen:";
            if (p.has("keyword")) {
              keyword = text(p.get("keyword"), "slack's keyword");
              if (keyword && keyword.length > 40) error(where(p.get("keyword")), "slack's keyword should be a short word, such as sochen:");
            }
            const from = words(p.get("from"), "slack's from");
            if (!p.has("from") || !from.length) {
              error(p.has("from") ? where(p.get("from")) : at, 'a slack intake needs "from": the Slack user ids (U0123ABCD) of the people who may file work; nothing from anyone else is taken');
            }
            for (const u of from) if (!SLACK_USER.test(u.value)) error(u.node, `"${u.value}" is not a Slack user id; they look like U0123ABCD (a profile's "Copy member ID")`);
            const everyMs = duration(fields.get("every"), "every", SLACK_EVERY_MS, 60_000);
            intake.push({ kind, params: { channel: channel ? channel.replace(/^#/, "") : null, keyword, from: [...new Set(from.map((u) => u.value))] }, everyMs });
          } else {
            onlyKeys(fields, [kind, "every"], `a ${kind} intake`);
            const spec = SOURCE_PARAMS[kind];
            const p = isEmpty(fields.get(kind).node) ? new Map() : entries(fields.get(kind).node, `a ${kind} intake`);
            if (!p) continue;
            onlyKeys(p, spec.keys, `a ${kind} intake`);
            const params = {};
            for (const key of spec.keys) {
              if (p.has(key)) params[key] = text(p.get(key), `${kind}'s ${key}`);
              else if (spec.required.includes(key)) {
                error(where(fields.get(kind)), key === "label"
                  ? `a ${kind} intake needs "label": a factory takes only the issues you label for it, such as agent`
                  : `a ${kind} intake needs "${key}"`);
              }
            }
            if (kind === "github" && params.repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(params.repo)) error(where(p.get("repo")), "a GitHub repo looks like owner/repo");
            const everyMs = duration(fields.get("every"), "every", FACTORY_DEFAULTS.everyMs, 60_000);
            intake.push({ kind, params: Object.fromEntries(Object.entries(params).filter(([, v]) => v)), everyMs });
          }
        }
      }
    }
    if (!intake.some((i) => i.kind === "manual")) intake.push({ kind: "manual" });

    // Stations.
    const stations = [];
    const variants = {};
    const fallbacks = {}; // station id → its workflow with the fallback agent
    const stationsEntry = map.get("stations");
    if (!stationsEntry || isEmpty(stationsEntry.node)) error(stationsEntry?.key ?? item, `${label} needs "stations": the workflows its work goes through`);
    else if (!isSeq(stationsEntry.node)) error(where(stationsEntry), 'stations should be a list, each item starting with "- workflow:"');
    else if (stationsEntry.node.items.length > MAX_STATIONS) error(where(stationsEntry), `a factory has at most ${MAX_STATIONS} stations`);
    else {
      const ids = new Set();
      let catchAll = null;
      for (const node of stationsEntry.node.items) {
        const s = entries(node, "a station");
        if (!s) continue;
        onlyKeys(s, ["id", "workflow", "when", "agent", "permission", "fallback"], "a station");
        if (!s.has("workflow")) {
          error(node, 'a station needs "workflow": one from .sochen/workflows');
          continue;
        }
        const workflow = text(s.get("workflow"), "a station's workflow");
        const id = s.has("id") ? text(s.get("id"), "a station's id") : workflow;
        if (id && !STATION_ID.test(id)) error(where(s.get("id") ?? s.get("workflow")), `station id "${id}" should start with a letter and use lowercase letters, digits and dashes`);
        if (id && ids.has(id)) error(where(s.get("id") ?? s.get("workflow")), `two stations are called "${id}"; give one an "id"`);
        if (id) ids.add(id);
        if (catchAll) error(node, `station "${id}" comes after "${catchAll}", which takes everything, so no work would reach it`);

        let when = null;
        if (s.has("when") && !isEmpty(s.get("when").node)) {
          const w = entries(s.get("when").node, `station "${id}"'s when`);
          if (w) {
            onlyKeys(w, ["label", "from", "title"], `station "${id}"'s when`);
            const from = words(w.get("from"), "when's from");
            for (const f of from) if (!INTAKE_KINDS.includes(f.value)) error(f.node, `"${f.value}" is not an intake; use ${quoteList(INTAKE_KINDS)}`);
            when = {
              labels: words(w.get("label"), "when's label").map((l) => l.value.toLowerCase()),
              from: from.map((f) => f.value),
              title: w.has("title") ? (text(w.get("title"), "when's title") ?? "").toLowerCase() || null : null,
            };
            if (!when.labels.length && !when.from.length && !when.title) when = null;
          }
        }
        if (!when) catchAll = id;

        const agentEntry = s.get("agent");
        const agent = agentEntry ? text(agentEntry, "a station's agent") : null;
        if (agent && !Object.hasOwn(agents, agent)) error(where(agentEntry), `station "${id}" names agent "${agent}", which Sochen Board does not know; use one of ${quoteList(Object.keys(agents))}`);
        // A factory runs with no one at the keyboard: its station's agent must be allowed to.
        const refused = agent && Object.hasOwn(agents, agent) ? automationRefusal(agent, `station "${id}"`, policyOf) : null;
        if (refused) error(where(agentEntry), refused);
        const permEntry = s.get("permission");
        const permission = permEntry ? text(permEntry, "a station's permission") : null;
        if (permission && !PERMISSIONS.includes(permission)) error(where(permEntry), `a station's permission should be one of ${quoteList(PERMISSIONS)}`);

        const found = workflow ? byName.get(workflow) : null;
        if (workflow && !found) {
          error(where(s.get("workflow")), `there is no workflow "${workflow}" in .sochen/workflows${byName.size ? `; there is ${quoteList([...byName.keys()])}` : ""}`);
        } else if (found && !found.workflow) {
          error(where(s.get("workflow")), `workflow "${workflow}" has mistakes of its own (${found.errors[0]?.message ?? "see its file"}); fix ${found.file} first`);
        } else if (found && id && STATION_ID.test(id) && !refused) {
          const run = parseWorkflow(found.text, { file: found.file, agents, defaults: { agent, permission }, policyOf });
          const inputs = run.workflow ? Object.entries(run.workflow.inputs) : [];
          const needed = inputs.filter(([, i]) => i.required);
          if (!run.workflow) error(where(agentEntry ?? permEntry ?? s.get("workflow")), `with this station's settings, workflow "${workflow}" does not hold: ${run.errors[0].message}`);
          else if (!inputs.length) error(where(s.get("workflow")), `workflow "${workflow}" takes no input, so the factory cannot hand it the work; add one, such as "task"`);
          else if (needed.length > 1) error(where(s.get("workflow")), `workflow "${workflow}" needs ${needed.length} inputs (${quoteList(needed.map(([k]) => k))}); a factory fills one, the work itself, so give the others a default`);
          else variants[id] = { workflow: run.workflow, file: found.file, node: where(s.get("workflow")) };
        }

        // A fallback: another maker's agent for this station's steps while
        // its own agents are at their usage limits (plan-limits.mjs).
        const fallbackEntry = s.get("fallback");
        const fallback = fallbackEntry ? text(fallbackEntry, "a station's fallback") : null;
        if (fallback && variants[id]) {
          const primaries = [...new Set(variants[id].workflow.steps.map((st) => st.agent).filter(Boolean))];
          const refusedFallback = !Object.hasOwn(agents, fallback)
            ? `station "${id}" names fallback "${fallback}", which Sochen Board does not know; use one of ${quoteList(Object.keys(agents))}`
            : fallbackRefusal(primaries, fallback, { policyOf });
          if (refusedFallback) {
            error(where(fallbackEntry), refusedFallback.startsWith("station") ? refusedFallback : `station "${id}"'s fallback: ${refusedFallback}`);
          } else {
            const alt = parseWorkflow(found.text, { file: found.file, agents, defaults: { agent: fallback, permission }, policyOf });
            if (!alt.workflow) error(where(fallbackEntry), `with fallback "${fallback}", workflow "${workflow}" does not hold: ${alt.errors[0].message}`);
            else if (!alt.workflow.steps.some((st) => st.agent === fallback)) error(where(fallbackEntry), `every agent step of workflow "${workflow}" names its own agent, so a fallback would change none of them`);
            else fallbacks[id] = alt.workflow;
          }
        }
        stations.push({ id, workflow, when, ...(agent ? { agent } : {}), ...(permission ? { permission } : {}), ...(fallback ? { fallback } : {}) });
      }
    }

    // Limits.
    // concurrent stays null unless the file sets it, so the default can follow the sign-in.
    const limits = { concurrent: null, daily: { ...FACTORY_DEFAULTS.daily }, quiet: null, retries: FACTORY_DEFAULTS.retries, stop: { ...FACTORY_DEFAULTS.stop } };
    if (map.has("limits") && !isEmpty(map.get("limits").node)) {
      const l = entries(map.get("limits").node, "limits");
      if (l) {
        onlyKeys(l, ["concurrent", "daily", "quiet", "retries", "stop"], "limits");
        limits.concurrent = whole(l.get("concurrent"), "concurrent", 1, 20, limits.concurrent);
        limits.retries = whole(l.get("retries"), "retries", 0, 5, limits.retries);
        if (l.has("daily") && !isEmpty(l.get("daily").node)) {
          const d = entries(l.get("daily").node, "daily");
          if (d) {
            onlyKeys(d, ["attempts", "time"], "daily");
            limits.daily.attempts = whole(d.get("attempts"), "daily attempts", 1, 1000, limits.daily.attempts);
            limits.daily.timeMs = duration(d.get("time"), "daily time", limits.daily.timeMs, 60_000);
          }
        }
        if (l.has("quiet")) {
          const q = text(l.get("quiet"), "quiet");
          if (q) {
            try {
              limits.quiet = parseQuiet(q).text;
            } catch (err) {
              error(where(l.get("quiet")), err.message);
            }
          }
        }
        if (l.has("stop")) {
          const entry = l.get("stop");
          if (isScalar(entry.node) && (entry.node.value === "off" || entry.node.value === false)) limits.stop = null;
          else {
            const st = entries(entry.node, "stop");
            if (st) {
              onlyKeys(st, ["reverts", "red", "last"], "stop");
              const reverts = percent(st.get("reverts"), "stop's reverts");
              const red = percent(st.get("red"), "stop's red");
              if (reverts !== undefined) limits.stop.reverts = reverts;
              if (red !== undefined) limits.stop.red = red;
              limits.stop.last = whole(st.get("last"), "stop's last", 3, 100, limits.stop.last);
              if (limits.stop.reverts === null && limits.stop.red === null) limits.stop = null;
            }
          }
        }
      }
    }

    // People: the steps that always wait for a person. Merging always does.
    let people = [...FACTORY_DEFAULTS.people];
    if (map.has("people")) {
      const entry = map.get("people");
      const list = words(entry, "people");
      for (const p of list) {
        const known = STEP_KINDS.includes(p.value) || Object.values(variants).some((v) => v.workflow.steps.some((s) => s.id === p.value));
        if (!known) error(p.node, `"${p.value}" is neither a kind of step (${quoteList(STEP_KINDS)}) nor a step in this factory's workflows`);
        if (p.value === "person") error(p.node, 'a person step already waits for a person; name the step that should wait for one, such as "merge"');
      }
      if (!list.some((p) => p.value === "merge")) error(where(entry), "a factory always asks a person before it merges; keep merge in people");
      people = [...new Set(["merge", ...list.map((p) => p.value)])];
    }
    for (const [id, v] of Object.entries(variants)) {
      const steps = new Map(v.workflow.steps.map((s) => [s.id, s]));
      const ancestors = (sid, seen = new Set()) => {
        for (const n of steps.get(sid)?.needs ?? []) if (!seen.has(n)) {
          seen.add(n);
          ancestors(n, seen);
        }
        return seen;
      };
      for (const step of v.workflow.steps) {
        if (!people.includes(step.kind) && !people.includes(step.id)) continue;
        const asked = [...ancestors(step.id)].some((a) => steps.get(a)?.kind === "person");
        if (!asked) {
          error(v.node, `station "${id}": workflow "${v.workflow.name}" runs "${step.id}" without asking a person first; add a person step that "${step.id}" needs`);
        }
      }
    }

    // Measure.
    const measure = { followupMs: FACTORY_DEFAULTS.followupMs, sentry: null, posthog: null };
    if (map.has("measure") && !isEmpty(map.get("measure").node)) {
      const m = entries(map.get("measure").node, "measure");
      if (m) {
        onlyKeys(m, ["followup", "sentry", "posthog"], "measure");
        measure.followupMs = duration(m.get("followup"), "followup", measure.followupMs, 3_600_000);
        if (m.has("sentry")) {
          const s = entries(m.get("sentry").node, "measure's sentry");
          if (s) {
            onlyKeys(s, ["project", "release"], "measure's sentry");
            const project = text(s.get("project"), "sentry's project");
            if (!s.has("project")) error(where(m.get("sentry")), 'measure\'s sentry needs "project"');
            const release = s.has("release") ? text(s.get("release"), "sentry's release") : "{tag}";
            if (release && !/\{(tag|sha|short)\}/.test(release)) error(where(s.get("release")), "sentry's release should use {tag}, {sha} or {short}, to find the release a merge went out in");
            measure.sentry = { project, release };
          }
        }
        if (m.has("posthog")) {
          const p = entries(m.get("posthog").node, "measure's posthog");
          if (p) {
            onlyKeys(p, ["insight", "after"], "measure's posthog");
            const insight = text(p.get("insight"), "posthog's insight");
            if (!p.has("insight")) error(where(m.get("posthog")), 'measure\'s posthog needs "insight": the number of a saved insight');
            else if (insight && !/^\d+$/.test(insight)) error(where(p.get("insight")), "posthog's insight is the number of a saved insight");
            measure.posthog = { insight, afterMs: duration(p.get("after"), "posthog's after", FACTORY_DEFAULTS.posthogAfterMs, 3_600_000) };
          }
        }
      }
    }

    if (errors.length === before && name) {
      const factory = { name, description, intake, stations, limits, people, measure };
      out.push({ factory, workflows: Object.fromEntries(Object.entries(variants).map(([id, v]) => [id, v.workflow])), fallbacks });
    }
  }
  errors.sort((a, b) => a.line - b.line || a.col - b.col);
  return { factories: errors.length ? [] : out, errors };
}

const parseCronSafe = (line) => {
  try {
    return parseCron(line).line;
  } catch {
    return null;
  }
};

/** The sha256 of a normalised factory: same definition, same digest. */
export function factoryDigest(factory) {
  return createHash("sha256").update(JSON.stringify(factory)).digest("hex");
}

/** Read a repo's `.sochen/factory.yaml` against its workflows. No file, no factories. */
export async function loadFactories(repo, { agents, policyOf } = {}) {
  const file = join(repo, FACTORY_FILE);
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return { factories: [], errors: [], file: null };
  }
  return { ...parseFactories(text, { file, agents, policyOf, workflows: await readWorkflowFiles(repo) }), file };
}

/** Which station takes an item: the first whose `when` it matches, else null. */
export function route(stations, item) {
  const labels = (item.labels ?? []).map((l) => String(l).toLowerCase());
  const title = String(item.title ?? "").toLowerCase();
  return stations.find((s) => {
    if (!s.when) return true;
    if (s.when.from.length && !s.when.from.includes(item.source)) return false;
    if (s.when.labels.length && !s.when.labels.some((l) => labels.includes(l))) return false;
    if (s.when.title && !title.includes(s.when.title)) return false;
    return true;
  }) ?? null;
}

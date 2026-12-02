/**
 * `.sochen/factory.yaml`: reading it, every mistake with its line, the
 * routing rules, schedules and quiet hours, and the "Start a factory"
 * writer, which never writes a file that would not read back.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inQuiet, lastOccurrence, nextOccurrence, parseCron, parseQuiet } from "../src/cron.mjs";
import { factoryEntry, withFactory, writeFactory } from "../src/factory-file.mjs";
import { factoryDigest, parseFactories, route } from "../src/factory-schema.mjs";
import { AGENTS, cleanupAll, tempRepo } from "./helpers.mjs";

after(cleanupAll);

const read = (name) => readFileSync(new URL(`../examples/${name}`, import.meta.url), "utf8");
const WORKFLOWS = [
  { file: "implement-review-merge.yaml", text: read("implement-review-merge.yaml") },
  { file: "fix-with-test.yaml", text: read("fix-with-test.yaml") },
];
const parse = (text, workflows = WORKFLOWS) => parseFactories(text, { file: "factory.yaml", agents: AGENTS, workflows });
const messages = (text, workflows) => parse(text, workflows).errors.map((e) => `${e.line}:${e.col} ${e.message}`);

const MINIMAL = `factories:
  - name: small
    stations:
      - workflow: implement-review-merge
`;

test("the example factory reads, with every default filled in", () => {
  const { factories, errors } = parse(read("factory.yaml"));
  assert.deepEqual(errors, []);
  const { factory, workflows } = factories[0];
  assert.equal(factory.name, "issues-to-merges");
  assert.deepEqual(factory.intake.map((i) => i.kind), ["github", "sentry", "schedule", "manual"]);
  assert.deepEqual(factory.intake[0], { kind: "github", params: { repo: "acme/web", label: "agent" }, everyMs: 600_000 });
  assert.equal(factory.intake[2].cron, "30 9 * * mon-fri");
  assert.deepEqual(factory.stations.map((s) => [s.id, s.workflow]), [["bugs", "fix-with-test"], ["errors", "fix-with-test"], ["features", "implement-review-merge"]]);
  assert.deepEqual(factory.limits, { concurrent: 2, daily: { attempts: 40, timeMs: 6 * 3_600_000 }, quiet: "22:00-07:00", retries: 1, stop: { reverts: 0.2, red: 0.5, last: 10 } });
  assert.deepEqual(factory.people, ["merge"]);
  assert.deepEqual(factory.measure, { followupMs: 7 * 86_400_000, sentry: { project: "web", release: "web@{tag}" }, posthog: { insight: "4821", afterMs: 2 * 86_400_000 } });
  assert.deepEqual(Object.keys(workflows), ["bugs", "errors", "features"]);
});

test("the smallest factory: one station, intake by hand, the defaults", () => {
  const { factories, errors } = parse(MINIMAL);
  assert.deepEqual(errors, []);
  const { factory } = factories[0];
  assert.deepEqual(factory.intake, [{ kind: "manual" }]);
  // concurrent unset: the factory decides from its agents' sign-in (factory.test.mjs).
  assert.deepEqual(factory.limits, { concurrent: null, daily: { attempts: 40, timeMs: 8 * 3_600_000 }, quiet: null, retries: 1, stop: { reverts: 0.2, red: 0.5, last: 10 } });
});

test("a station's agent and permission become its workflow's defaults; a step's own setting still wins", () => {
  const { factories } = parse(`factories:
  - name: f
    stations:
      - workflow: implement-review-merge
        agent: codex
        permission: read-only
`);
  const steps = Object.fromEntries(factories[0].workflows["implement-review-merge"].steps.map((s) => [s.id, s]));
  // The example's file says claude/edits by default, and codex/read-only on the review step itself.
  assert.deepEqual([steps.implement.agent, steps.implement.permission], ["codex", "read-only"]);
  assert.deepEqual([steps.review.agent, steps.review.permission], ["codex", "read-only"]);
});

test("the digest is the definition's: the same file twice is one, a change is another", () => {
  const a = parse(MINIMAL).factories[0].factory;
  const b = parse(MINIMAL).factories[0].factory;
  const c = parse(MINIMAL.replace("implement-review-merge", "fix-with-test")).factories[0].factory;
  assert.equal(factoryDigest(a), factoryDigest(b));
  assert.notEqual(factoryDigest(a), factoryDigest(c));
});

test("mistakes come back all at once, each on its line, in plain words", () => {
  const errors = messages(`factories:
  - name: Bad Name
    intake:
      - github: { repo: acme }
      - schedule: { cron: "61 * * * *", task: x }
      - jira: { project: X }
    stations:
      - workflow: nope
      - workflow: implement-review-merge
      - workflow: fix-with-test
        when: { label: bug }
    limits:
      quiet: "late"
      concurrent: 0
      stop: { reverts: lots }
    people: [review-ish]
`);
  assert.deepEqual(errors, [
    "2:11 name should be lowercase letters, digits and dashes, such as issues-to-merges",
    '4:17 a github intake needs "label": a factory takes only the issues you label for it, such as agent',
    "4:25 a GitHub repo looks like owner/repo",
    "5:27 the minute should be from 0 to 59, not 61",
    '6:9 an intake source needs one of "github", "linear", "sentry", "slack", "schedule", "manual"',
    '8:19 there is no workflow "nope" in .sochen/workflows; there is "implement-review-merge", "fix-with-test"',
    '9:9 station "implement-review-merge" comes after "nope", which takes everything, so no work would reach it',
    '10:9 station "fix-with-test" comes after "implement-review-merge", which takes everything, so no work would reach it',
    '13:14 quiet hours look like "22:00-07:00", in 24-hour local time',
    "14:19 concurrent should be a whole number from 1 to 20",
    "15:24 stop's reverts should be a share such as 20%, or off",
    "16:13 a factory always asks a person before it merges; keep merge in people",
    '16:14 "review-ish" is neither a kind of step ("agent", "gate", "person", "fanout", "join", "merge", "wait") nor a step in this factory\'s workflows',
  ]);
});

test("a station whose workflow merges without asking a person is refused", () => {
  const unattended = { file: "yolo.yaml", text: "name: yolo\ninputs:\n  task: {}\nsteps:\n  - id: build\n    prompt: \"{{inputs.task}}\"\n  - id: merge\n    needs: [build]\n    merge: {}\n" };
  assert.deepEqual(messages("factories:\n  - name: f\n    stations:\n      - workflow: yolo\n", [unattended]), [
    '4:19 station "yolo": workflow "yolo" runs "merge" without asking a person first; add a person step that "merge" needs',
  ]);
  // People can name more steps than merge: here the agent step too.
  assert.match(messages("factories:\n  - name: f\n    stations:\n      - workflow: implement-review-merge\n    people: [merge, implement]\n").join("\n"), /runs "implement" without asking a person first/);
});

test("a station's workflow must take the work in one input", () => {
  const two = { file: "two.yaml", text: "name: two\ninputs:\n  task: {}\n  area: {}\nsteps:\n  - id: a\n    prompt: \"{{inputs.task}} {{inputs.area}}\"\n" };
  const none = { file: "none.yaml", text: "name: none\nsteps:\n  - id: a\n    prompt: go\n" };
  assert.match(messages("factories:\n  - name: f\n    stations:\n      - workflow: two\n", [two])[0], /needs 2 inputs \("task", "area"\); a factory fills one/);
  assert.match(messages("factories:\n  - name: f\n    stations:\n      - workflow: none\n", [none])[0], /takes no input, so the factory cannot hand it the work/);
});

test("a station pointing at a broken workflow says to fix that file", () => {
  const broken = { file: "broken.yaml", text: "name: broken\nsteps:\n  - id: a\n    promt: x\n" };
  assert.match(messages("factories:\n  - name: f\n    stations:\n      - workflow: broken\n", [broken])[0], /workflow "broken" has mistakes of its own .*; fix broken.yaml first/);
});

test("routing: the first station whose rule matches takes the item", () => {
  const { stations } = parse(read("factory.yaml")).factories[0].factory;
  assert.equal(route(stations, { source: "github", labels: ["agent", "Bug"], title: "Crash" }).id, "bugs");
  assert.equal(route(stations, { source: "sentry", labels: [], title: "TypeError" }).id, "errors");
  assert.equal(route(stations, { source: "manual", labels: [], title: "Add dark mode" }).id, "features");
  const strict = parse(`factories:
  - name: f
    stations:
      - workflow: fix-with-test
        when: { label: [bug, regression], title: crash }
`).factories[0].factory.stations;
  assert.equal(route(strict, { source: "github", labels: ["regression"], title: "Crash on save" }).id, "fix-with-test");
  assert.equal(route(strict, { source: "github", labels: ["regression"], title: "Slow save" }), null, "every part of a rule must match");
  assert.equal(route(strict, { source: "github", labels: [], title: "Crash" }), null);
});

test("schedules are cron lines in local time, and only the latest missed time counts", () => {
  const weekdays = parseCron("30 9 * * mon-fri");
  const monday = new Date(2026, 10, 2, 9, 30).getTime(); // Mon 2 Nov 2026, 09:30 local
  assert.equal(lastOccurrence(weekdays, monday + 5 * 60_000), monday);
  // Off from Monday 10:00 to the next Monday 08:00: Friday's 09:30 is the one claimed, not five of them.
  const friday = new Date(2026, 10, 6, 9, 30).getTime();
  assert.equal(lastOccurrence(weekdays, new Date(2026, 10, 9, 8, 0).getTime(), monday), friday);
  assert.equal(lastOccurrence(weekdays, monday + 60_000, monday), null, "nothing after the bound");
  assert.equal(nextOccurrence(weekdays, friday), new Date(2026, 10, 9, 9, 30).getTime());
  assert.equal(lastOccurrence(parseCron("*/15 * * * *"), new Date(2026, 10, 2, 10, 7).getTime()), new Date(2026, 10, 2, 10, 0).getTime());
  assert.equal(lastOccurrence(parseCron("0 0 1 * 0"), new Date(2026, 10, 2, 1, 0).getTime()), new Date(2026, 10, 1, 0, 0).getTime(), "both day fields set: either one");
  assert.throws(() => parseCron("* * *"), /five fields/);
  assert.throws(() => parseCron("0 25 * * *"), /hour should be from 0 to 23/);
  assert.throws(() => parseCron("0 9 * * funday"), /"funday" is not a day of week/);
});

test("quiet hours can cross midnight", () => {
  const night = parseQuiet("22:00-07:00");
  assert.equal(inQuiet(night, new Date(2026, 10, 2, 23, 30).getTime()), true);
  assert.equal(inQuiet(night, new Date(2026, 10, 3, 6, 59).getTime()), true);
  assert.equal(inQuiet(night, new Date(2026, 10, 3, 7, 0).getTime()), false);
  assert.equal(inQuiet(parseQuiet("12:00-13:00"), new Date(2026, 10, 3, 12, 30).getTime()), true);
  assert.throws(() => parseQuiet("10-11"), /22:00-07:00/);
});

const FORM = {
  name: "bugs-in",
  intake: { github: { repo: "acme/web", label: "agent" }, sentry: { project: "web" }, schedule: { cron: "", task: "" } },
  routing: { bugs: { label: "bug", workflow: "fix-with-test" }, rest: "implement-review-merge" },
  limits: { concurrent: 1, attempts: 20, quiet: "22:00-07:00", retries: 2, reverts: 20, red: 50 },
};

test("Start a factory: the short form becomes a factory entry that reads back the same", () => {
  const entry = factoryEntry(FORM);
  assert.deepEqual(entry.intake, [{ github: { repo: "acme/web", label: "agent" } }, { sentry: { project: "web" } }, "manual"]);
  assert.deepEqual(entry.stations.map((s) => s.id), ["errors", "bugs", "everything-else"]);
  const text = withFactory(null, entry);
  const { factories, errors } = parse(text);
  assert.deepEqual(errors, []);
  assert.deepEqual(factories[0].factory.limits, { concurrent: 1, daily: { attempts: 20, timeMs: 8 * 3_600_000 }, quiet: "22:00-07:00", retries: 2, stop: { reverts: 0.2, red: 0.5, last: 10 } });
});

test("Start a factory adds to the file there, keeping its comments, and writes nothing it could not read back", async () => {
  const repo = await tempRepo();
  await mkdir(join(repo, ".sochen", "workflows"), { recursive: true });
  for (const wf of WORKFLOWS) await writeFile(join(repo, ".sochen", "workflows", wf.file), wf.text);
  const file = join(repo, ".sochen", "factory.yaml");
  await writeFile(file, `# ours, keep this\n${MINIMAL}`);
  await writeFactory(repo, FORM, { agents: AGENTS });
  const text = readFileSync(file, "utf8");
  assert.match(text, /^# ours, keep this/);
  assert.deepEqual(parse(text).factories.map((f) => f.factory.name), ["small", "bugs-in"]);

  await assert.rejects(writeFactory(repo, { ...FORM, name: "other", routing: { rest: "missing" } }, { agents: AGENTS }), /there is no workflow "missing"/);
  await assert.rejects(writeFactory(repo, { ...FORM, name: "small" }, { agents: AGENTS }), /factory "small" is defined twice/);
  assert.equal(readFileSync(file, "utf8"), text, "a refused form leaves the file as it was");

  const fresh = await tempRepo();
  await assert.rejects(writeFactory(fresh, FORM, { agents: AGENTS }), /there is no workflow/);
  assert.equal(existsSync(join(fresh, ".sochen", "factory.yaml")), false);
});

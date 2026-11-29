# Factories

A factory is an optional, mostly hands-off line: it takes work in (issues
labelled for it, new errors, scheduled jobs, work you add), runs each item
through one of your [workflows](workflows.md), asks you before every
merge, and pauses itself when too many of its merges get reverted or its
tests keep going red.

## Start one

- **From the app:** open **Factory** (`Ctrl 9`) and use **Start a
  factory**. It writes `.sochen/factory.yaml` in the repo from a short
  form. Merges always wait for you.
- **By hand:** write `.sochen/factory.yaml` yourself (below). The stations
  name workflows in `.sochen/workflows/`, so make those first.

The Factory page shows the line, the queue, its limits and what its
merges came to. **Pause** and **Resume** are there, **Add work** puts
your own item in the queue, **Check intake now** reads the sources at
once, and **Dismiss** drops an item for good.

## Example

```yaml
factories:
  - name: issues-to-merges
    description: Issues labelled agent, and new errors, through to merged fixes.
    intake:
      - github: { repo: acme/web, label: agent }
        every: 10m
      - sentry: { project: web }
      - schedule: { cron: "30 9 * * mon-fri", task: "Update one outdated dependency and its lockfile, if the tests still pass." }
      - manual
    stations:
      - id: bugs
        workflow: fix-with-test
        when: { label: bug }
      - id: errors
        workflow: fix-with-test
        when: { from: sentry }
      - id: features
        workflow: implement-review-merge
        permission: edits
    limits:
      concurrent: 2
      daily: { attempts: 40, time: 6h }
      quiet: "22:00-07:00"
      retries: 1
      stop: { reverts: 20%, red: 50%, last: 10 }
    people: [merge]
    measure:
      followup: 7d
      sentry: { project: web, release: "web@{tag}" }
      posthog: { insight: 4821, after: 2d }
```

This needs `.sochen/workflows/fix-with-test.yaml` and
`implement-review-merge.yaml`; both are in
[packages/orchestrator/examples](../../packages/orchestrator/examples).
GitHub, Sentry and PostHog must be connected in
[Integrations](integrations.md) for those lines to do anything.

## Reference

One file per repo, holding one or more factories under `factories:`.

| Key | What it is |
|---|---|
| `name` | Required. Lowercase letters, digits and dashes; unique in the file. |
| `description` | One line. |
| `intake` | Where work comes from. `github: { repo, label }`, `linear: { team, label }` (a label is required: a factory only takes issues you mark for it), `sentry: { project, release }` (unresolved errors); each read `every` 10 minutes unless it says otherwise. `schedule: { cron, task, title }`, five-field cron in your local time. `manual`: work you add on the Factory page. |
| `stations` | Required. Workflows, in order. An item goes to the first whose `when` matches: `label` (any of them), `from` (`github`, `linear`, `sentry`, `schedule`, `manual`), `title` (words it contains). A station without `when` takes everything else and must be last. `agent` and `permission` are defaults for its steps; an agent that runs only when you drive it is refused (see [Which agents can run on their own](agent-use.md)). `id` tells two stations of one workflow apart. |
| `limits` | `concurrent` runs (default 2; 1 when a station's agent runs on your personal plan, and the Factory page says so. Set it to run more at once, or sign the agent in with an API key). `daily`: `attempts` (40) and `time` (8h). `quiet`: hours when nothing new starts. `retries` for a failed item (1). `stop`: `reverts`, `red` and `last` (10), or `stop: off`. |
| `people` | Steps that always wait for you. Default `[merge]`, and `merge` cannot be left out: every station's workflow needs a `person` step before each such step, or the factory does not load. |
| `measure` | `followup` (7d): how long to watch for a person editing the same files. `sentry: { project, release }` with `{tag}`, `{sha}` or `{short}`. `posthog: { insight, after }`. |

## How it behaves

- Each item is claimed once and survives restarts. An item already open
  in another task is skipped; one you dismiss never starts again.
- Text from an issue or error reaches the agent as a report, not as
  instructions: inside one fenced block it cannot close, with that said
  before and after it, and comments only from the project's own people.
- **The stop rule:** over the last `last` finished items, when the share
  of merges later reverted reaches `reverts`, or the share of red or
  unclear test runs reaches `red`, the factory pauses itself and says why.
- Numbers (lead time, tests green the first time, attempts per merge,
  time waiting on you, reverts, follow-up edits) come from the local
  record and your repo's history. Below three items a number says "not
  enough data".

The full reference is in [packages/orchestrator](../../packages/orchestrator/README.md#factories).

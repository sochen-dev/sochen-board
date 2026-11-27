# @sochen/orchestrator

Workflows for Sochen Board: a chain of agent turns, test runs, questions
for you and merges, run in a worktree of its own. A run survives the app
closing, a crash or a reboot, and carries on when Sochen Board next
starts.

A workflow lives in your repo as `.sochen/workflows/<name>.yaml`. Sochen
Board reads every file there; a file with a mistake is reported with the
line and column to fix, and never stops the others from loading.

## An example

[`examples/implement-review-merge.yaml`](examples/implement-review-merge.yaml):
one agent implements, the repo's tests gate it, a second agent reviews,
you approve, and it merges.

```yaml
name: implement-review-merge
inputs:
  task:
    description: What to build or fix.
budget: { time: 4h, attempts: 12 }
defaults: { agent: claude, permission: edits, silence: 10m }
steps:
  - id: implement
    prompt: "{{inputs.task}}"
  - id: test
    needs: [implement]
    gate: { fix: implement }
  - id: review
    needs: [test]
    agent: codex
    permission: read-only
    prompt: "Review the changes in this worktree against: {{inputs.task}}"
  - id: approve
    needs: [review]
    person: "Merge it? The review said: {{steps.review.reply}}"
  - id: merge
    needs: [approve]
    merge: {}
```

## The file

| Key | | |
|---|---|---|
| `name` | required | Lowercase letters, digits and dashes. |
| `description` | | One line. |
| `inputs` | | Named values a run is started with. Each takes `description`, `required` (default true), `default`, and `from`: services an issue, error or ticket can fill it from (`github`, `linear`, `sentry`, `hubspot`). |
| `budget` | | `time`: the most a run may take, start to finish (default `8h`). `attempts`: the most tries across all steps, retries included (default 30). Either one spent stops the run. |
| `defaults` | | `agent` (default `claude`), `permission` (default `ask`) and `silence` for agent steps that do not say. |
| `steps` | required | The steps, in any order. A step runs once every step in its `needs` has succeeded, so a run is a graph; a circle is an error. |
| `notify` | | Posts when a run ends. See [Notifications](#notifications). |

Durations are a number and a unit: `30s`, `10m`, `4h`, `2d`.

### Steps

Every step has an `id` (a letter, then lowercase letters, digits and
dashes), optional `needs` (a list of step ids), and exactly one of these:

| Key | What the step does |
|---|---|
| `prompt` | An **agent** turn. `agent` names one from Sochen Board's agent list. `permission` is `read-only` (looks, changes nothing), `ask` (whatever the agent would ask comes to you) or `edits` (file edits in its worktree go ahead; anything else still asks). Agents that speak ACP run with `ask` only. `silence` overrides the default. |
| `gate` | The repo's **tests**, run by Sochen Board itself (the command from `.sochen.json`, else the one the repo implies). Green means exit code 0 and at least one test that ran; anything unclear is not green. Takes `command`, `timeout`, and `fix`: an agent step before it that gets the failures and tries again when the tests are red. |
| `person` | A **question for you**, shown in "needs you" until answered. Either the question as text, or `ask` plus `answer: approve` (the default: approve or reject) or `answer: text` (a written answer). Rejecting stops the run. |
| `fanout` | **Parallel children**, each an agent step in a worktree of its own, branched from the work so far. `each` lists 2 to 16 items; `prompt` uses `{{item}}` for each. Takes `agent`, `permission`, `silence`, and `require`: `all` (the default) or `any`. |
| `join` | Brings a fan-out's work together: names the `fanout` step and merges each child that succeeded into the run's worktree. A conflict stops the run. |
| `merge` | Merges the run's worktree onto the branch you have checked out, as one commit. Refuses while your checkout has uncommitted changes. Takes `message`. |
| `wait` | Waits `for` a duration, or `until` a time of day (`"02:30"`, your local time), on the `days` listed (default every day: `sun` to `sat`). |

### Placeholders

Prompts, questions and merge messages can use `{{inputs.<name>}}`, and
`{{steps.<id>.<field>}}` for a step the current one waits on: `reply`
(agent), `replies` (fanout, join), `verdict` and `reason` (gate), `answer`
(person) and `commit` (merge). In a fan-out's prompt, `{{item}}` is the
child's item.

### Notifications

A run can say how it ended, once, through the services connected in
Sochen Board's Integrations page. Each entry takes:

| Key | |
|---|---|
| `to` | `slack` (the connected channel), `github`, `linear`, `hubspot`, or `source`: the issue, error or ticket the run started from. |
| `on` | How the run ended: any of `succeeded`, `failed`, `canceled`. Default `[succeeded, failed]`. |
| `issue` | For `github` (`owner/repo#12`), `linear` (`ENG-123`) and `hubspot` (`ticket/123` or `deal/123`). |
| `state` | For Linear: the status to move the issue to, such as `Done`. |
| `fields` | What the post may say: `workflow`, `status`, `repo`, `reason`, `duration`, `source`, `branch`, `tests`, `task`, `reply`. Default: every field the person allows. |
| `note` | A line of your own, added as written. |

```yaml
name: fix-issue
inputs:
  task:
    description: The issue to fix.
    from: [github, linear, sentry]
notify:
  - to: source
    on: [succeeded]
  - to: slack
steps:
  - id: implement
    prompt: "{{inputs.task}}"
  - id: test
    needs: [implement]
    gate: { fix: implement }
```

A post carries only fields both the workflow names and the person ticked
for that service in the app, so a workflow file in a repo cannot send
more than the person allowed. The task text, the agent's reply and the
test command are not ticked until the person ticks them.

Each notification is an effect in the outbox, written in the same
transaction that ends the run, with one key per ending. A post cut short
by a crash is tried again with the same key, and the app checks whether
it already landed before posting (see `@sochen/integrations`). A run
retried and finished again posts again; one ending never posts twice. A
notification that cannot be sent is shown on the run and never changes
how the run ended.

Starting a run from an issue (the New task form's "From…") fills the
input with the issue's title, links, text and, for an error, its stack,
and keeps the issue on the run for `to: source`.

## How a run behaves

- **Its own worktree.** A run works on a branch `sochen/<run id>` in a
  worktree outside your checkout, and your branch changes only when a
  `merge` step runs.
- **Checkpoints.** After every agent turn, the worktree is saved as a hidden
  git ref, `refs/sochen/checkpoints/<run>/<step>/<n>`, with its tree hash.
  Nothing appears in your log. Rolling a step back puts its worktree back
  to a checkpoint, saving what it replaces first.
- **One test run per tree.** Gate results are kept by tree hash, so the
  same files are never tested twice. A green or red result is reused. An
  unclear one is not, because it says nothing about the files.
- **Restarts.** After a restart, an agent that was working is *unknown*,
  never assumed done or dead. Its run resumes exactly once, in the agent's
  own conversation where it can, with a prompt to check what is already
  done before repeating anything. Runs wake two at a time, five seconds
  apart.
- **A quiet agent.** An agent that has said nothing for `silence` (10
  minutes by default) is nudged. If it stays quiet, it is stopped and tried
  again from its last checkpoint. An agent waiting on your permission is
  not quiet.
- **Three strikes.** A step that fails three times, counting a try lost to
  a crash, stops for good, and restarts do not reset the count. Quitting
  the app is not a crash. Retrying the run from the app starts its
  stopped steps again with a fresh count and budget.
- **Limits.** By default at most 2 sessions of the same agent and 3 on the
  same account run at once. A step waiting for a slot does not count as
  failed.
- **Power.** With the setting on, no run starts or resumes on battery. While
  runs are working, the app keeps the computer from suspending.

Everything a run does is recorded in the local store's event log, next to
the board's tasks. The orchestrator itself sends nothing anywhere; the
agents it starts talk to their own services, as they do in your terminal,
and a workflow's `notify` posts go through the app's integrations, from
your computer to the services you connected.

# Workflows

A workflow is a chain of agent turns, test runs, questions for you and
merges, run in a worktree of its own. A run survives the app closing, a
crash or a reboot, and carries on when Sochen Board next starts.

## Make one

The quickest start: in **Workflows → Start a run…**, pick a repo that has
no workflows yet and click **Add fix-with-test.yaml to this repo**. It
shows the file first, then writes `.sochen/workflows/fix-with-test.yaml`
(write a failing test for a bug, fix it, run the tests, ask you, merge),
which you can change and commit. It never replaces a file that is there.

Or put a YAML file in your repo at `.sochen/workflows/<name>.yaml`. This one
implements, gates on the repo's tests, has a second agent review, asks you,
and merges:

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

Step kinds: `prompt` (an agent turn), `gate` (the repo's tests; `fix`
names the agent step that gets the failures), `person` (a question for
you), `fanout` and `join` (parallel agents), `merge`, and `wait`. The full
reference, with placeholders and notifications, is in
[packages/orchestrator](../../packages/orchestrator/README.md).

A step may name only an agent that may run on its own. One that runs only
when you drive it (Antigravity on a personal Google plan, say) is listed
as an error with the step, the agent and why; see
[Which agents can run on their own](agent-use.md).

On your personal plan, a `fanout` runs its children one at a time, so a
workflow does not spend a plan's limits in a burst; the run's log says so.
Set `parallel: 3` on the fanout to run more at once, or sign the agent in
with an API key.

## Run one

1. Open **Workflows** (`Ctrl 4`), or `Ctrl N` and choose **A workflow**.
2. Pick the repo and the workflow, and fill in its inputs. **From…** fills
   an input from a GitHub or Linear issue, a Sentry error or a HubSpot
   ticket, if you connected one in [Integrations](integrations.md).
3. Start it. Each step shows as it runs; agent steps appear on the
   timeline like any task, and `person` steps and merges wait in Needs you.

A file with a mistake is listed with the line and column to fix; the other
workflows still load.

## What to expect

- A run works on branch `sochen/<run id>` in its own worktree; your branch
  changes only at a `merge` step.
- After every agent turn the worktree is saved as a hidden ref under
  `refs/sochen/checkpoints/`. **Roll back to this** puts a step back to a
  checkpoint.
- An agent quiet for `silence` (10 minutes by default) is nudged, then
  restarted from its last checkpoint. A step that fails three times stops
  the run; **Retry** starts its stopped steps again.
- With **Hold workflow runs on battery** on (the default), runs start and
  resume only on mains power.

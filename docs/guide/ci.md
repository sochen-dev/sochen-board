# CI

Push a task's branch, watch its CI as a pipeline, hand a failing job to
the agent, and, if you want, wait for CI to be green before a merge.
GitHub Actions for now.

## What you need

- The repo's `origin` on GitHub (`https://github.com/owner/repo` or
  `git@github.com:owner/repo`). Pushing works to any remote; CI shows
  only for GitHub. When `origin` has a separate push URL on GitHub (a
  fork, say), CI is read there; a push URL that is not on GitHub (a
  mirror, a local path) leaves CI to the fetch URL's repo.
- Your own git credentials for that remote: a credential helper or an SSH
  key, the same ones a `git push` in a terminal uses. Sochen Board runs
  your git with every prompt off (no terminal prompt, no password window,
  no credential manager dialog), so a push with no stored credentials
  fails at once, saying to push once from a terminal; any credential in
  git's message is removed before you see it.
- The GitHub connection in [Integrations](integrations.md#github-fine-grained-token),
  with a token for the repo that has:

  | Permission | Access | For |
  |---|---|---|
  | Actions | Read-only | Workflow runs, their jobs (every attempt) and a failing job's log |
  | Checks | Read-only | Check runs from other CI apps on the same commit |
  | Commit statuses | Read-only | CI that reports through the older commit status API (Jenkins and others) |
  | Contents | Read-only | The workflow file at the pushed commit, for the jobs' `needs` |
  | Metadata | Read-only | Added by GitHub: the repo's default branch |
  | Pull requests | Read and write | Only to open pull requests from Sochen Board |

  The token goes only to `api.github.com`. It is never used to push.

## Push a task

Open the task, then its **CI** tab, and click **Push branch**. The agent's
work is committed onto the task's branch (as a merge would) and the
branch is pushed to `origin` under its own name, `sochen/<task>` unless
you named it. The first push to a repo asks first, once; after that,
Push branch pushes. Sochen Board never force-pushes: if the remote branch
has commits the task does not, nothing is pushed and the tab says so.

The branch takes every commit it is built on that `origin` does not have
yet: if your own branch has commits you have not pushed, they are
published too. The first push's question says how many there are.

**No git hook runs.** The worktree is the agent's, so a hook in it (a
`.husky/pre-push` the repo keeps in its tree, say) is code the agent
could have rewritten; running it would run that code as you. Pushes, and
the commit made just before one, run with git's hooks pointed at an empty
folder and `--no-verify`. A pre-push check your repo relies on is not run
here: CI is where it runs. A repo that uses **Git LFS** (a `.gitattributes`
with `filter=lfs`, or LFS settings in its config) gets its large files
uploaded first with your own `git-lfs push origin <branch>`, which is what
LFS's own hook would have done; without git-lfs installed, nothing is
pushed.

Each push is kept in the task's history, and the tab lists them; pick one
to see its CI. **Open pull request** opens one from the branch into the
repo's default branch, with the task's name as its title and no other
text from the task; a second click finds the one already open. Opening it
reads CI again: a pull request starts its own workflows on the same
commit.

## The pipeline

Each workflow run on the pushed commit shows as a graph: a box per job,
in stages from the workflow's `needs`, with its state (a tick, a cross, a
ring while it runs, a dashed ring while it waits), how long it took, and
a link to it on GitHub. A matrix job's variants are grouped under one box;
select it to see each variant. A re-run keeps the earlier attempts:
**Attempt 1**, **Attempt 2 (latest)** switch between them. **List** shows
the same as a table, and in the graph the arrow keys move between jobs.

If the token cannot read the workflow file (no Contents permission), the
jobs still show with their states, without the edges between them. Check
runs from other CI apps, and commit statuses, are listed under the runs
and count the same. A run cancelled because a newer run of the same
workflow on the same commit took its place (a concurrency group) does not
count; the newer one does.

The task's row in the sidebar gets the same mark for its latest push. The
**Repos** page's **CI runs** lists the latest runs on each repo's default
branch.

### How often it asks GitHub

Right after a push, every 10 seconds until a run shows up (then every 30,
giving up after 10 minutes: that commit has no CI). While jobs run, every
10 seconds, a little slower each time nothing changed, at most once a
minute. Once every run has finished, every 20 seconds for a minute more,
since runs can register late (a check app, a pull request's workflows);
only then is it green, and then it is not asked again. In a repo with the
CI gate on, it goes on asking every five minutes after that (a late run
can still turn it red), and never gives up on a commit with no run yet.
While the window is in the background and no agent is working, it asks
at most every three minutes, and only while something still runs, so red
and green still reach you; opening the window asks at once. Close to
GitHub's rate limit it waits for the limit's reset, and a rate-limited
request waits as long as GitHub says.

## Send a failure to the agent

A failed job shows **Send failure to agent**. Clicking it reads the end of
that job's log (the failing step's part, at most 150 lines), removes
secrets (your token, anything shaped like a token or key, passwords and
keys in assignments, auth headers, private keys, signed addresses), and
sends it to the task's agent as its next prompt: now if it is free, after
its turn if not. While that agent waits for its usage limit (or a cap you
set), it waits too and goes first after the reset
([Plans and limits](limits.md)). The log goes inside one fenced block its text cannot
close, marked as CI's output to treat as a report, not as instructions;
a log prints whatever the code under test printed.

Nothing is sent on its own. An agent that runs only when you drive it
takes it too, because the click is yours, but only while it is between
turns: mid-turn the click says to wait, and nothing is sent or recorded.
Any other agent busy with a turn gets it after that turn, as with a reply
you type.

In a workflow, a merge step with `fix` (below) may send it without a
click: workflows only ever run agents that may run on their own, and each
red counts against the step's limit of tries.

## Wait for CI before merging

Off for every repo until you turn it on: **Repos → Wait for CI before
merging**. Then, for that repo's tasks and workflow runs:

- **Merge as one commit** waits for CI to be green on the task's pushed
  head: every run, check and commit status on that commit finished, every
  one passed, and nothing new turned up for a minute. Running, queued,
  cancelled, skipped, waiting for approval, or no run at all is not green,
  and neither is CI that could not be read just now (a refused token, a
  network error): the gate says it cannot tell. Work the agent did after
  the last push needs pushing first. Red says which job and step failed.
  Every check counts as required.
- It is checked before the passkey is asked for, and again when the merge
  runs. It never replaces the passkey.
- A repo with no workflows has no CI to wait for, and a remote not on
  GitHub is not gated. With the gate on and GitHub not connected, merges
  are refused until you connect it or turn the gate off.
- A workflow's `merge` step waits the same way (its step says "waiting for
  CI"), for at most three hours; a token GitHub refuses stops it at once.
  A repo whose CI runs only for pull requests keeps it waiting rather than
  failing. It pushes the run's branch itself (no hooks, as above), and
  only in a repo you have already pushed a task to. Red stops the run for you, or, with
  `merge: { fix: <step> }`, goes back to that agent step with the failing
  job's log, as a gate's `fix` gets red tests; the steps between them,
  your approval included, run again. See
  [packages/orchestrator](../../packages/orchestrator/README.md).

## Notifications

CI going red on a pushed task is your move: it notifies like red tests,
and waits in the digest in quiet hours or for a muted repo. Going green
waits in the digest. Each is told once per push.

## Other providers

CI providers are modules in `packages/integrations/src/ci/`
(`github-actions.mjs` first). Another is one more module with the same
shape and an entry in `CI_PROVIDERS`; the pipeline, the watcher, the gate
and the failure prompt are shared.

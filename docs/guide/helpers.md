# Helpers

A helper is another coding agent that one of your tasks starts to do a
piece of its work. Say Claude Code is adding a feature and wants the docs
written meanwhile: it can start a Codex helper for that, in its own
thread, and read back what it did when it is done. You see the helper
like any other task, and you stay the one who answers it.

## What your agent can do

Each task's agent gets four tools on the same inbox server as
`send_message`:

- `list_helpers()`: which of your agents can be started as helpers (set
  up here, and allowed to run on their own: see
  [which agents can run on their own](agent-use.md)), and this task's
  helpers with their status.
- `start_helper({ agent, task, title, share_worktree })`: start one. The
  helper is told it is a helper for this task and should end with a clear
  summary.
- `helper_result({ helper, wait_seconds })`: its status (working, needs
  you, done, stopped or failed), its last message, the tests verdict
  Sochen Board got if it ran one, and its branch and the files it changed.
  `wait_seconds` (up to 120) waits for it to finish.
- `stop_helper({ helper })`: stop it.

Every call says `where: "here"`: for now a helper runs on this computer.

## Allowing it

Nothing starts until you say so. The first time a task's agent asks for a
helper, Needs you shows:

> Claude Code in "Add multiply" wants to start a Codex helper: Docs

with the work it wants done, and three buttons: **Allow** (this helper),
**Allow for this task** (this task may start helpers until it ends) and
**Deny**. Only your click in the app's window answers it: not the tray, a
notification, nor the agent. Until you answer, the agent's call waits a
little and then tells it that it is still waiting; if you deny, it is
told not to ask again.

## Where a helper works

By default a helper gets its **own worktree and branch**, started from the
latest commit of the task's branch, so it cannot touch the task's files.
Work the task has not committed yet is not in it. With `share_worktree`
a helper works in the task's own folder instead, **read-only**: only for
work that reads and reports (a review, a search). An agent with no
read-only mode cannot be started that way.

## How a helper's work comes back

Through `helper_result`: the helper's summary, and for a helper with its
own worktree its branch and which files changed. The helper is asked to
commit on its branch when it finishes. There is no merge tool. The task's
agent can bring the branch into its own with git (`git merge <branch>`:
it is the same repo), or tell you, and you can merge it yourself. Nothing
a helper did reaches your own branch on its own.

Once two or more helpers have finished, the task's thread puts them side
by side, and **Use this one** merges the one you pick into the task's
branch, behind your passkey like any merge: see
[cards, forms and app views](generative-ui.md#helpers-side-by-side).

## Approvals stay with you

A helper's permission prompts, the test command Sochen Board asks to run
for it and anything else that would wait for you come to your Needs you,
exactly as for any task, and only you answer them. The task that started
it cannot answer, approve or skip them: when a helper is waiting on you,
`helper_result` says so and nothing more, not what it asks. A helper
gets no browser of its own, and it runs in the permission mode you chose
for its agent. A helper counts like any task in Today's agent time, turns
and cost, once.

## Limits

- At most **4 open helpers** per task. A finished one frees its place
  when it is stopped.
- A helper **cannot start helpers** of its own.
- An agent that runs only when you drive it cannot be started as a helper.
- Stopping the task stops its helpers. Closing or merging it closes them
  (their branches stay), and discarding it discards their worktrees too,
  as discarding a task does.

## Where you see them

In the task that started them, a **Helpers** line lists each helper with
its status; click one to open its thread. In a helper's thread, a line
reads "Helper for <task> · started by <agent>" and links back. In the
sidebar a helper sits under its task, and in Threads it says whose helper
it is. The Today journal records helpers starting, stopping and being
read.

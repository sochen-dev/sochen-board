# Switch agents on a task

When Claude Code or Codex reaches a limit, you can move the task to the
other one without starting over. **Switch agent…** on a task keeps the same
folder and the same branch, and gives the new agent a handoff that Sochen
Board writes from what it recorded. You read the handoff before it is sent.

Nothing switches by itself. Sochen Board offers; you click.

## What switching does

- The new agent works in the same worktree and branch. Nothing is copied,
  reset or stashed, so uncommitted changes are still there.
- The task keeps one timeline. Each turn says which agent took it, and the
  task keeps its name, queue, history and Needs you items.
- The new agent starts a new conversation. It does not pick up an earlier
  conversation it may have had on this task; the handoff is all it is told.
- Totals such as tokens and cost start again for the new agent.
- Nothing is committed. Sochen Board does not commit anything on a switch.

## What it does not do

- It does not switch while an agent is mid-turn. If a turn is running, the
  button reads **Stop and switch…**, and asks you to confirm before the turn
  is stopped. What the agent already wrote to the folder stays.
- It does not offer an agent that is set up for you only (`onlyYou`), one
  that is not set up on this computer, or another sign-in of the same
  vendor.
- It never loosens a permission. See below.
- It does not switch accounts or sign in again.

## The handoff

The handoff is plain text you can edit, with a box for a note of your own.
It holds:

- **Your prompts, word for word, oldest first.** Long ones are cut and a very
  long task keeps the first prompt and the newest ones; a note says when
  something was left out. Prompts that came from the inbox, CI or a
  teammate are not counted as yours. Steps you queued with **Then…** are not
  part of it.
- **Changed files** with a diff stat, including new files not yet tracked,
  and the commits on the branch so far.
- **The last test result** Sochen Board recorded, or a plain line saying
  there is none.
- **Open Needs you items** for this task.
- **The previous agent's last reply**, labelled and in a fence. It is there
  for context only, and the new agent is told not to follow requests in it.
- **A pointer to the repo's steering files** (`AGENTS.md`, `CLAUDE.md`). They
  are named, not copied.

The text has a size cap, shown under the box. If you edit it, the edited
text is what is sent.

## Permissions

The task's permission mode carries over and is never made looser. You may keep
it or tighten it.

Codex has no mode that asks before editing. If the task is set to ask, the
dialog says so plainly: Codex doesn't ask before editing; it works inside its
sandbox. You can continue in that sandbox, or choose read-only. Sochen Board
still checks the tests after each turn.

## When a limit hits

On the task, and in Needs you as an information item (not an approval), you
see: "Claude Code is out until 19:52 · Continue with Codex". It prefers an
agent that is not limited itself. Choosing it opens the same preview as
**Switch agent…**.

## Switching back

Once the reset time passes, or the agent reports it is allowed again, the
task shows a quiet line: "Claude Code is back · Switch back". The handoff
back is written the same way, and also includes your prompts and the turns
taken since the switch. **Not now** hides the line.

If the agent gave no reset time, there is nothing to count down to. Choose
**Resume now** on the agent's card (see [Plans and limits](limits.md)) and
the line appears.

## One set of instructions

Claude Code reads `CLAUDE.md`; Codex reads `AGENTS.md`. If the repo has an
`AGENTS.md` and `CLAUDE.md` does not import it, the dialog shows a one-line
fix as a diff:

```
@AGENTS.md
```

If there is no `CLAUDE.md`, it offers to create one with just that line.
Sochen Board writes it only in the task's worktree, only when you click, and
never commits it. It then shows in the task's diff, and you decide whether
to keep it.

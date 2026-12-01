# Your first task

1. **Add a repo.** Open **Repos** (`Ctrl 5`), click **Add a folder…** and
   pick a Git repository.
2. **Start a task.** Press `Ctrl N`. Pick the **Repo**, describe the change
   in **What should it do?**, pick the **Agent** and **What it may do**:
   - *Ask before edits*: whatever the agent would ask comes to you.
   - *Edits in its worktree* (Claude Code) or *Edits in its sandbox*
     (Codex): file edits go ahead; anything else still asks.
   - *Read-only*: it reads and answers, and edits nothing.

   **Name** is optional. Without one, the task is named from your
   prompt's first sentence on this computer; if you share the repo with a
   team, they see only a name you typed, else "Untitled task".
3. Optionally add steps under **Then…**. Each is sent only after the
   repo's tests pass (see below).
4. Start it with `Ctrl Enter`.

The task gets its own Git worktree on a branch `sochen/<task id>`, outside
your checkout, and its own block of ten ports from 4100 up (`PORT` and
`SOCHEN_PORTS`). Several agents can work on one repo at once.

## While it works

- The **Timeline** (`Ctrl 1`) shows one row per task, each turn as it
  happens. Click a task for its workspace: the thread, the diff (comment on
  a line and the agent gets it), its dev server's output and a preview.
- When the agent asks something, it shows in **Needs you** (`Ctrl 2`), the
  tray, the pill and a notification. See [Approvals and passkeys](approvals.md).

## The test gate

After every turn Sochen Board runs the repo's own tests itself, outside
the agent's sandbox. The next step goes out only on green: exit code 0 and
at least one test that ran. Red or unclear holds the queue and says why.

It finds the test command in this order: `.sochen.json` with
`{ "test": "…" }`; the `package.json` test script, with the package
manager its lockfile names; `cargo test`, `go test ./...` or
`python3 -m pytest -q` (`python`, or `py` on Windows, when that is the
one on your `PATH`). `.sochen.json` can also name the dev server **Run**
starts: `{ "test": "pnpm test", "run": "pnpm dev --port $PORT" }`.

## Finishing

When the task is done and green, **Merge** brings it into the branch you
have checked out as one commit (it asks for a passkey, and refuses while
your checkout has uncommitted changes), and **Discard** throws the
worktree away.

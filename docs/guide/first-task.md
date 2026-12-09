# Your first task

To see it all first, open the tour: **Watch the 90-second tour** on the
first setup step, or **Watch the tour** in Settings, next to Version. It
plays from the app's own files, on demo data, with no sound.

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

## Steering a running turn

While the agent works, the reply box offers what its agent supports, with
a one-line hint under it:

| Button | Keys | What it does | Offered for |
| --- | --- | --- | --- |
| **Send after this turn** | `Ctrl Enter` | Lines it up under **Then…**, as before: it goes when the turn ends green. | every agent |
| **Send now** | `Alt Enter` | Into the turn under way: the agent reads it after the step it is on (a tool call, say) and goes on with it in the same turn. | Claude Code |
| **Stop and send** | `Ctrl Shift Enter` | Ends the turn, keeps the conversation, and sends your message as the next prompt. | Claude Code, Codex, ACP agents |

`Enter` alone still starts a new line. **Stop** on its own still stops the
task for good.

- *Claude Code* takes a message mid-turn in its own stream-json input, and
  stops a turn with its interrupt request; the session goes on. A
  message sent with **Send now** shows as sent once the agent has taken
  it. If the turn is stopped before the agent took it, it was not sent:
  the thread marks it "not sent" and it goes back into your message box.
  If Claude Code kept it queued instead (some builds do), after **Stop
  and send** it runs first, in a turn of its own, and your new message's
  turn ends only when that message's own turn does; after a plain stop
  it is withdrawn and comes back to your box.
- *Codex* (`codex exec`) reads one prompt per run, so there is no Send
  now. Stop and send ends the run and continues the same conversation
  (`codex exec resume`).
- *ACP agents*: the protocol has no message mid-turn, only
  `session/cancel`. Stop and send cancels the turn, then sends the prompt.

The thread marks each such message ("sent mid-turn", "sent after stopping
the turn before"), and the task's history keeps it. The test gate keeps
its rules: a stopped turn is never green and sends nothing queued under
**Then…**; the turn your message starts is checked like any other.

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

**It runs only a command you approved.** An agent can edit `.sochen.json`
or the `package.json` test script in its worktree, and your tests run
outside any sandbox, as you. So the first time Sochen Board finds a test
command for a repo, and again whenever it changes (the line, the script
behind `pnpm test`, or the folder it runs in), it does not run it. It
adds an item to **Needs you** with the exact command: **Run it** (`A`) or
**Don't run** (`D`). Until you answer, the turn reads "tests not run: the
test command needs your OK", which is neither green nor red, and the next
queued prompt waits. Your answer is kept per repo in Sochen Board's own
data folder, never in the repo, and is asked in the window only. After an
update from a version that ran tests without asking, each repo asks once.

## Finishing

When the task is done and green, **Merge** brings it into the branch you
have checked out as one commit (it asks for a passkey, and refuses while
your checkout has uncommitted changes), and **Discard** throws the
worktree away.

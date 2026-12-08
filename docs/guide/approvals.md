# Approvals and passkeys

## Answering an agent

When an agent asks to edit a file, run a command or answer a question, the
ask shows in **Needs you** (`Ctrl 2`), the tray, the pill above the
taskbar and a notification. Answer it from any of them: **Approve**,
**Deny**, or type a reply.

In Needs you, the keys are `J` and `K` to move, `A` approve, `D` deny and
`R` reply.

One exception: an ask raised by a turn that carries a Slack message
(delivered from an @mention, see [@Sochen in Slack](slack-mentions.md)) is
answered in the main window only. The tray, the pill and the notification
show it but offer no Approve or Deny.

Only "your move" interrupts: a permission, a question, a held step, red
tests, a stopped agent, a workflow asking. Finished work waits in the
tray's digest. Settings has **Quiet hours** (even your move waits) and
per-project mute (from **Repos**).

## Risky actions need a passkey

Anything that changes more than the agent's own worktree asks you to
confirm: **Merge**, and approving a workflow step that leads to a merge.
These are never one-click buttons on a notification, the tray or the
pill; they open the window. You can merge a task whose last test run was
red or unclear, or that no test run checked, but the confirmation says so
first, before the key or the typed name.

### Code that runs when you merge or test

An agent's change can include code that runs on your computer later, as
you: a git hook (in `.husky/`, `.githooks/`, or the folder your repo's
`core.hooksPath` names), a changed `package.json` script, the repo's test
and run commands in `.sochen.json`, a `Makefile`, test-runner config, a
CI workflow, or instructions and settings that steer agents. **Merge as
one commit** runs your own git hooks, as the merge leaves them, and your
tests and builds run the repo's scripts. Your hooks keep running: they
are your checks, and the test gate runs the repo's commands anyway.

So the merge confirmation (and the approval of a workflow step that
merges) lists every such file the change touches, with why, before you
use your key or type the name. Read them first; if one looks wrong,
cancel and look at the diff. Pushing a task never runs any hook (see
[CI](ci.md#push-a-task)).

- **Windows:** Windows Hello (face, fingerprint or PIN), or a security key.
- **Linux:** a security key (FIDO2/WebAuthn, such as a YubiKey).

The first confirmation registers your passkey; after that, only it is
accepted. Sochen Board checks the signature itself before anything
happens, and keeps only the key's public half (Settings shows how many
are registered).

**Adding another key** (a spare security key, say): Settings, Approvals
and passkeys, **Add a passkey**. You confirm with a key that is already
registered; Sochen Board then asks in its own window, "Add a new passkey
to Sochen Board?" (Cancel is the default), and only after **Add** do you
use the new one. The page cannot answer that question for you, so a
touch you meant for a merge never becomes a new key. A key that is
already registered is not added twice. Once a key is registered, a new
registration never confirms a merge or an approval by itself, and never
adds a key without that first confirmation.

**No authenticator at all** (common on Linux): until a key is registered,
Sochen Board asks you to type the task's name instead. That stops a stray
click, not someone at your keyboard. Once a key is registered, typing is
no longer accepted.

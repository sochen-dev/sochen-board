# Context help

Optional. In long agent sessions, a local compaction server keeps the file
views, command output and errors the next steps need when the agent's
history is compacted, and passes them to a fresh agent that takes over a
workflow step. Without it, nothing changes: agents compact the way they
always do.

## Get the server

Sochen Board never downloads it. Install the `pagefault-server` binary
from wherever you get it, then either put it on your `PATH` (`pagefault`
is looked for too; `.exe` on Windows) or enter its full path in
**Agents and settings → Settings → Context help**. A path set there that
does not exist counts as not found; `PATH` is not searched instead.

Check that it runs and which version you have:

```sh
pagefault-server --version
```

## In the app

Settings → **Context help** shows *Not found*, *Off until a task needs
it* (found, not started yet), *Running* with the command and the version
it reported for `--version`, or why it is off.

- It starts with the first task that needs it, on `127.0.0.1` with a fresh
  random port and token, and keeps one SQLite file:
  `context/context.db` in the app's data folder.
- It gets each task's finished tool calls: commands with their output and
  exit code, file reads, edits, searches and errors.
- **Claude Code:** after Claude Code compacts, the server's summary is added
  right after Claude Code's own.
- **Codex and ACP agents:** only at a handoff, when a fresh agent takes
  over a workflow step, its first prompt starts with what the last one left.
- It stops when Sochen Board quits, or within seconds if the app is killed.
  If it crashes it is started again once; a second crash leaves it off
  until the app restarts.

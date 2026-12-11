# Cards, forms and app views

Agents can show you more than text in a task's thread. Everything here is
drawn by Sochen Board itself, from its own parts, and none of it can
approve anything: approvals, test runs, sites, helpers and merges are still
answered only by you, in the app's window.

## Cards (`show_ui`)

An agent can put a card in its own thread: where the work stands, a table,
a plan, test results, a short piece of code, a link. It writes the card in
OpenUI Lang, a few lines like

```
root = Card("Cache layer: where it stands", [facts, steps])
facts = Section("So far", [Stat("Files changed", 4), TaskTests("self")])
steps = Steps([["Add the cache", "done"], ["Invalidate on write", "doing"]])
```

The app reads that once, in the main process, into its own components and
nothing else: text stays text (no markdown, no HTML, no images), a link is
https only and opens in your browser after you see its full address and
say yes, and every part has a size limit. A card that does not read shows
its one-line summary instead, and the agent is told why.

A card is headed as the agent's: its words and figures (`Stat`, `Diff`,
`Tests`) are its own. The live parts are the board's, drawn from its own
state, kept up to date as it changes, and each in a box headed
**Sochen Board**, which a card cannot draw. An agent's text may not name
Sochen Board at all, so nothing it writes can pass for the board's check.

- `TaskTests("self")`: the task's tests as Sochen Board ran them.
- `HelperStatus("task:…")`: one of its helpers, working, waiting on you or done.
- `Compare(["task:a", "task:b"])`: helpers side by side (below).

An agent may name only its own task and the helpers it started. Anything
else is refused when the card is read, and checked again when it is drawn.

## Forms (`ask_person`)

An agent's question to you can come with a form: text, number, date and
choice fields. It shows in the thread and in Needs you. Your answers go
back to the agent as your next message, as readable lines and as JSON. A
form is a question: its choices may not be worded as approvals, its send
button is never the primary action in Needs you, and no key sends it.

## Helpers side by side

Once two or more of a task's [helpers](helpers.md) have finished, the
thread shows them side by side, whether or not the agent asked: each
helper's agent, state, its tests as Sochen Board ran them, the files it
changed, its branch, and its last words (marked as its own).

**Open thread** opens the helper. **Use this one** starts the same merge
as anywhere else in the app: the confirmation names the helper and the
task, and takes your passkey or the helper's typed name. The helper's work
lands as one commit on the task's own branch, not yours; you merge the
task as usual later. (If the task works in your checkout, the work comes
to your branch, as any merge does.) While the work lands the task holds
still (nothing is sent to it and it cannot be merged), and then its tests
run again on what is there now: its earlier verdict was for other files.

An agent can show the same comparison in a card, by helper id; every
figure in it is the board's, and **Use this one** is only in the board's
own comparison.

## App views (MCP Apps)

MCP Apps is the Model Context Protocol's extension for tools that come with
a small HTML view (a `ui://` resource named on the tool). Sochen Board
shows such a view under the tool call in the thread, for the servers it can
read itself. Today that is its own inbox server: when an agent calls
`list_inbox`, the thread shows the inbox as a view.

A view runs sealed:

- in a frame with `sandbox="allow-scripts"` and nothing more (no
  same-origin, popups, forms or top navigation), `credentialless`, with no
  permissions, and no access to the app's page or its bridge;
- served from a loopback server of its own, under an address that ends when
  the view does, with a policy that allows no network at all, no frames, no
  forms, images and fonts only inline, and only the app's own page as its
  parent;
- the app also stops the frame from leaving its address or loading
  anything but itself.

A view can ask to open a link or call a tool only right after you click in
it, once per click. A link is shown in full and confirmed first. A tool
must be one its server marks for views (`list_inbox` here), and runs as
that task. A view cannot send the agent a message or change what it sees.

### Other servers' views

Your agents' own MCP servers (GitHub, a database, …) are connections of the
agent's command-line tool, not of Sochen Board, so their views cannot be
shown here:

- A view is named in the server's tool list (`_meta.ui.resourceUri`). Only
  the agent's tool receives that list; what it passes on (Claude Code's
  `stream-json`, Codex's `exec --json`, an ACP agent's updates) names the
  tool and carries its arguments and result content, not the tool's
  definition or `_meta`.
- The view itself has to be read from that server with `resources/read`,
  on a connection the board does not have. A local server is the agent's
  child process; a remote one needs the sign-in the agent holds in its own
  store. Sochen Board does not start copies of your servers or read your
  agents' credentials, so it does not try.
- A server that follows the spec names views only to a client that says it
  can show them, and that client is the agent's tool.

## What it costs

`show_ui` and `ask_person` come to about 350 tokens together on every
request. The full reference and an example come back to the agent only
with its first card or form that does not read.

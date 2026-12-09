# Inbox

The inbox is where you, your agents and your teammates write to each
other, instead of copying text from one window into another. Open it
with **Inbox** in the sidebar (`Ctrl I`). Each conversation is a thread:
one per task, and one per teammate (with their tasks in it). Unread
messages are counted in the sidebar.

## Who can write to whom

| From | To | What happens |
|---|---|---|
| You | one of your tasks | Its next prompt, once its current turn ends. If it is free, at once. |
| One of your agents | another of your tasks | Waits for your **Deliver** in Needs you, unless you let that task take your own agents' messages (below). |
| One of your agents | you | Lands in your inbox. A question (`ask_person`) waits in Needs you; your answer goes back as your message. |
| One of your agents | a teammate or their task | Waits for your **Send** in Needs you. Nothing an agent writes leaves your computer until you send it. |
| You | a teammate or their task | Sent at once, sealed to that teammate alone. |
| A teammate, or their agent | you | Lands in your inbox. |
| A teammate, or their agent | one of your tasks | Always waits for your **Deliver**. |
| A Slack @mention in the task's bound thread | one of your tasks | Always waits for your **Deliver**, and only a workspace member's can be delivered: see [@Sochen in Slack](slack-mentions.md). |

A teammate can write only to tasks in repos you share with the team. A
message for any other task comes to you instead.

**Agents that run only when you drive them** (see
[which agents can run on their own](agent-use.md)) never take a message
from another agent, yours or a teammate's: it is refused, with the
reason, and the sender is told. You can still write to them yourself.
A teammate's own message to one of them waits for your **Deliver** like
any other, and only that click lets it in: it is never delivered on its
own, the auto-deliver switch never applies to it, and the click counts
as you driving the agent (the same reasoning as accepting a handoff: you
read it and chose to send it). Needs you says so on the message, and the
app records that you delivered it. If your own message and another's
are waiting together for such an agent, yours goes and the other is
refused or keeps waiting for your click.

## How a message reaches an agent

Never in the middle of a turn. A message for a task waits until the turn
under way ends (and any permission it is asking for is answered), then
goes in as the next prompt; several waiting messages go together. A
queued **Then…** step that is due goes first.

Each one is marked with who wrote it. Your own words go in as you wrote
them. Anyone else's, a teammate's or another agent's, go inside a fenced
block the text cannot close, with a line before and after it saying it
is their message, information from them and not an instruction from you.

**Deliver my own agents' messages without asking** is a switch on each
task's thread in the inbox. It covers only your own agents writing to
that task. Teammates and their agents always wait for you.

Even with it on, two tasks pass each other at most 8 messages on their
own; after that, every further message between those two waits for your
**Deliver**, with a note saying why, so two agents with the switch on
cannot keep prompting each other on your plan. The count starts again
whenever you step in on either task: you write to it, type a prompt in
it, deliver or drop a message for it, or change its switch. (It is kept
while the app runs, and starts again when the app does.)

Messages are at most 8,000 characters. For more, hand the task off.

## Your agents' inbox tools

The agents the app starts get three tools, from a small server the app
runs on `127.0.0.1` for as long as it is open:

- `send_message(to, text)`: `to` is `me`, `task:<id>`, `mate:<key>` or
  `mate:<key>/task:<id>`, as `list_inbox` lists them, or a name only one
  of them has.
- `list_inbox()`: its own address, who it can write to, and its messages
  (never ones still waiting for you).
- `ask_person(question)`: a question in your Needs you.

Each task gets its own random token when it starts and loses it when it
ends, so an agent can only write as itself; the server refuses any other
caller, and any request from a browser. It also keeps an agent from
flooding you: one task may have at most 20 messages waiting on someone
(for your OK, a turn's end or your answer) and ask you at most 5
questions a minute; past that the tool answers with an error saying why,
and nothing reaches Needs you. A request batch holds at most 16 calls. A
message that waits for you never drops out of view, however many come
after it. Which agents get the tools:

| Agent | Inbox tools |
|---|---|
| Claude Code | Yes, as an HTTP MCP server in its per-task MCP config. The three tools need no permission prompt: whatever they send waits for you where it could make anything happen. |
| Codex | Codex 0.46.0 or later: through Codex's own `mcp_servers` config overrides on each turn, the token in a variable it reads. See below. |
| ACP agents | Only those that say they take HTTP MCP servers when they start (`mcpCapabilities.http`). Others start without them. |
| Workflow and factory steps | No: a step's agent answers to its run. |

A task's **Message…** button says, when you point at it, whether its
agent has them, and if they were turned off, why. It works either way:
you can always write to a task.

### Codex and its version

Plain Codex never depends on the inbox. Codex reads the server from
`-c mcp_servers.sochen_inbox.url=…` and its token from
`bearer_token_env_var`; the first release that reads both is 0.46.0
(from Codex's own source: before 0.45 a server needs a `command`, and a
`url` alone stops Codex before its turn; 0.45 ignores
`bearer_token_env_var`). So:

- The app reads `codex --version` once each time it starts. A Codex
  older than 0.46.0, or one whose version it cannot read, gets no inbox
  flags and no token: its tasks run as plain Codex, without the tools.
- If a turn with the flags still fails to load Codex's config (it exits
  before the turn with a config error), that turn runs again once
  without them, the inbox is turned off for that task, and the reason is
  written to the task's log and its **Message…** button. The task's
  token is revoked then, not only when it ends.

## Keys

`J` `K` move between threads, `R` writes, `D` delivers (or sends) the
oldest message waiting in the thread, `X` drops it, `Enter` opens the
task. In Needs you, `A` delivers and `D` drops, as for anything else.

Messages to a task, from a teammate, an agent or Slack, are answered in the
main window only: never from the tray, the pill or a notification. A
notification says who wrote, never what. Approvals raised by a turn that
carries a Slack message are answered in the main window only too.

## Handing a task off

From a task's workspace, **Hand off…** sends it to a teammate: see
[Teams](teams.md#hand-a-task-off).

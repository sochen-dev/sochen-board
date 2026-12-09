# @Sochen in Slack

Mention your Slack app in a thread and it shows up in **Needs you** on your
board. From there you start a task from the thread, or, in a thread that
already has a task, the message waits in that task's inbox for your
**Deliver**. Nothing starts, and nothing reaches an agent, without your
click.

It builds on [Slack threads in tasks](slack-threads.md): the same preview,
the same fence around other people's words, the same fixed-field posts. Read
that page first for the bot token and its scopes.

## What you need

- Slack connected with a **bot token** (`xoxb-…`), as for threads. A user
  token (`xoxp-…`) is never used.
- An **app-level token** (`xapp-…`) with the `connections:write` scope. It
  is kept in your system keyring beside the bot token, and it is used for one
  thing: asking Slack for a Socket Mode address.
- **Socket Mode**, so the board connects out to Slack and needs no public
  address.
- The board **open**. Nothing listens when it is closed, and Slack events from
  that time are **not replayed**: a mention made while the board was closed is
  never seen. Mentions waiting in Needs you are kept only while the board
  runs; closing it drops them.

## One board per Slack app

Slack hands each event to one of the sockets open to an app, so two boards on
one app would each get a random share, and starts and messages would go to the
wrong board or be lost. Each person should make their own app (use the
manifest below), or only one board should listen.

When Slack's `hello` says another connection is open, the board
disconnects, stays off, and says in Settings:

> Another board is connected to this Slack app; each person should make their
> own app, or only one board should listen.

It does not retry on its own. Turn **Listen for @mentions** off and on once
the other board has stopped.

## Set it up

1. Open [Your Apps](https://api.slack.com/apps) → **Create New App → From a
   manifest**, pick the workspace, and paste:

   ```json
   {
     "display_information": { "name": "Sochen" },
     "features": { "bot_user": { "display_name": "Sochen", "always_online": false } },
     "oauth_config": {
       "scopes": {
         "bot": [
           "app_mentions:read",
           "chat:write",
           "channels:history",
           "groups:history",
           "users:read",
           "im:write",
           "channels:read",
           "groups:read"
         ]
       }
     },
     "settings": {
       "event_subscriptions": { "bot_events": ["app_mention"] },
       "socket_mode_enabled": true,
       "org_deploy_enabled": false,
       "token_rotation_enabled": false
     }
   }
   ```

   `channels:read` and `groups:read` are optional: without them the preview
   cannot show a channel's name or whether another organisation shares it,
   and a status message is never kept there. Delete them from the list if you
   do not want that.
2. **Install to Workspace.** Copy the **Bot User OAuth Token** (`xoxb-…`) into
   the Slack card on the Integrations page, **Post with: A bot token**.
3. **Basic Information → App-Level Tokens → Generate Token and Scopes**, add
   `connections:write`, and copy the token (`xapp-…`).
4. In the Slack card, under **@Sochen in Slack**, paste it, **Save**, and tick
   **Listen for @mentions**. It says *connected* when Slack's `hello` arrives.
5. `/invite` the app to the channels where you want it.

### Rotate the app-level token

1. In Slack: **Basic Information → App-Level Tokens → Generate Token and
   Scopes**, with `connections:write`.
2. In the board: paste the new token and **Replace**. The board closes its
   socket and opens a new one with it.
3. In Slack, open the old token and **Revoke** it.

Do this if the token may have leaked. Someone holding it can open a socket to
your app and receive a share of its events (reading and dropping mentions); it
cannot post as the app, forge an event or start a task on your board. **Remove**
in the board deletes it from the keyring and closes the socket.

## A mention in a thread with no task

Nothing runs on its own. Needs you shows **Start a task from Slack?** with:

- the thread, as the preview in [Slack threads](slack-threads.md#attach-a-thread)
  shows it: each message with its author and kind (workspace member, guest,
  external, bot or app), and a tick that starts on only for members;
- a note when **another organisation shares the channel**, or that sharing was
  not checked;
- a repo picker, an agent picker and a mode, and a prompt you write yourself.
  The Slack words are not copied into it.

Only your click on **Start** (in the main window; not the tray, the pill or a
notification) starts the task. It is bound to that thread the way an attached
thread is, so results can be posted back to it.

A start from Slack is held to **asking before it edits** for Claude Code,
which can be switched to asking for the one turn that carries the thread.
Other agents cannot be, so for them the only mode offered is **read-only**
(and an agent with no read-only mode is not offered). Whatever the page asks
for, the main process applies the same rule.

## A mention in a thread with a task

The message lands in the task's inbox and waits in Needs you for your
**Deliver**, always. There is no switch to deliver on its own.

- **Who wrote it** comes only from the event's own `user` and `team` ids,
  through the same classification as threads. The name or anything written in
  the message is never read for identity.
- A **workspace member**'s message can be delivered. A **guest**, an
  **external** author (another organisation, as in Slack Connect), a **bot or
  app**, or an **unknown** author is shown in the inbox and never delivered.
- The text you see is the text that was delivered. If the message is edited in
  Slack afterwards, Needs you says **edited since**; the original is still what
  goes. The board looks once at the message in Slack when you open it in Needs
  you, and notes any `message_changed` event it is sent, but never delivers the
  edit.
- It reaches the agent between turns, in the same fenced block as an attached
  thread, with its author and kind, as information and not as an instruction.
  That turn is held to asking for Claude Code. For another agent the fence and
  its own sandbox are the only guards, and Needs you says so on the message.
- An agent that runs only when you drive it is not given Slack messages at all.
- **Approvals raised by that turn are answered in the main window only.** The
  tray, the pill and notifications show the task but offer no Approve or Deny
  for it.

## A status message in the thread

Off by default; each task has its own switch (**Keep one status message in the
thread**, on the task page). The board posts one message in the thread and then
edits it in place, at most once every few seconds. It is built from fixed
fields only:

```
Sochen Board: waiting on <@U0123ABCD> for an approval. Steps: 4. Tests: 12 passed, 0 failed. https://github.com/acme/app/pull/7
```

- The state is one of working, waiting, done, failed or stopped; the step count
  and test counts are the board's own; the link is a pull request the board
  made. Never a task's name, a tool's arguments or anything the agent wrote.
- What it waits for comes from a short fixed list: an approval, a merge or a
  question.
- `<`, `>` and `&` are escaped, and links do not unfurl, so it cannot mention
  or link anyone. The one mention is of your own linked Slack user id, below.
- **There is no automatic status in a channel shared with another
  organisation, or where sharing could not be checked.** The switch is not
  offered there.

### Link your Slack user id

So the status can say who it waits on, link your own id: in the Slack card,
open **Your Slack user id**, enter it (Slack: your profile, **⋮**, **Copy member
ID**) and **Send me a code**. The bot sends a one-time code to that id by direct
message (needs `im:write`); type it into the board. The code works once, for 10
minutes, and five wrong tries cancel it. The id is stored in the board's
settings, used only for "waiting on" in a status message, and **Unlink** clears
it. Linking teammates is not built: only you can be mentioned.

## What goes where

| What | To where | When |
|---|---|---|
| A socket address request (the app-level token) and the socket itself | `slack.com`, then a `wss://….slack.com` address Slack names | While **Listen for @mentions** is on |
| The thread of a mention, and its authors | `slack.com` | When a mention arrives |
| The messages you tick | Your agent's vendor, as part of its prompt | When you click Start or Deliver |
| The one status message | `slack.com`, into that thread | Only for a task whose switch you turned on |
| A link code | `slack.com`, a direct message to the id you named | When you ask for one |

See [Privacy](privacy.md) and the board's [security policy](../../SECURITY.md).

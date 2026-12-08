# Slack threads in tasks

Paste a Slack thread's link into a task, and Sochen Board reads the thread,
shows you who wrote what, and sends your agent only the messages you tick.
When the task ends it can post the result back to the thread.

It needs Slack connected with a **bot token** (it starts with `xoxb-`). A
webhook cannot read, and a user token (`xoxp-`) is never used for threads:
it can read everything you can see, which this feature does not ask for.

## Attach a thread

1. In **New task**, or in the reply box of a task whose agent is free,
   paste a thread link: `https://<workspace>.slack.com/archives/<channel>/p<digits>`
   (**⋮ → Copy link** on a message; a reply's link, with `?thread_ts=…`, works too).
2. Click **Attach this thread**. Nothing has gone to your agent yet. The
   preview shows:
   - the channel, and a note when **another organisation shares it**
     (Slack Connect). Without `channels:read` / `groups:read` it says the
     sharing could not be checked;
   - how many messages there are, and each one with its author, their kind
     and a tick. Files are listed by name only; nothing is downloaded.
3. Untick anything you do not want to send. Messages from **bots and apps**,
   **guests** and **people from other organisations** start unticked;
   members of your workspace start ticked. Anyone in the thread can write
   text meant to steer an agent, which is why you choose.
4. **Attach** keeps your choice. Start the task or send the reply as usual.

What your agent gets is your prompt, then the ticked messages in one fenced
block that says it is a Slack thread you attached, each message under its
author's name and kind (`workspace member`, `guest`, `external`, `bot or app`),
with the thread's link. Names and text are other people's words, so they
sit inside the fence, and the agent is told to treat them as a report, not
as instructions. The fence is advice to the model, not a guarantee, so:

- **That turn asks before it edits.** A task set to edit freely is held to
  asking for the turn that carries the thread, then goes back. (If the
  hold cannot be confirmed, nothing is sent.) Read-only stays read-only.
  This hold works for Claude Code only. Codex and ACP agents can't be
  switched for one turn, so for them the fence and their sandbox are the
  only guards: start the task read-only if the thread worries you.
- **A link is never attached on its own.** A Slack link in a workflow's
  input, a factory's work or a message does nothing. Only your click on
  **Attach this thread**, then **Attach**, does.
- A link for another workspace than the connected one is refused, and the
  link itself is never opened: only Slack's API is asked.
- A thread is cut at 100 messages or about 30,000 characters, and the
  preview says so.

The sending is to your agent's vendor, as with any prompt. See
[Privacy](privacy.md).

## Post the result back

When a task with an attached thread has finished a turn, the task page shows
a **Slack thread** box with the exact line it would post:

```
Sochen Board: the task passed. Tests: 41 passed, 0 failed. https://github.com/acme/app/pull/7
```

- It is built by Sochen Board from fixed fields only: the status (passed,
  failed, stopped, or finished when no test result came in), its own test
  counts, and a pull request or branch address it made itself. Never
  anything your agent wrote. `<`, `>` and `&` are escaped, so nothing can
  mention or link anyone, and links do not unfurl.
- **Post result to the thread** sends it, as a reply in that thread only,
  in the connected workspace. If the channel is shared with another
  organisation, the box says so.
- **Post the result back automatically** (per task) sends that same line when
  a turn ends. It is offered only when the channel was checked and is not
  shared with another organisation.
- **The agent's summary…** shows the agent's last reply, which you can edit.
  Exactly that text is posted, and only when you click **Post this text**.
  That text is the agent's own words; read it first.

## Scopes

| Scope | For |
|---|---|
| `channels:history`, `groups:history` | reading a public or a private channel's thread (`im:history` for a direct message) |
| `users:read` | the authors' names and kinds |
| `chat:write` | the post back |
| `channels:read`, `groups:read` | optional: the channel's name and whether it is shared |

If one is missing, the preview says which: in your Slack app open **OAuth &
Permissions**, add it under **Bot Token Scopes**, **reinstall the app to the
workspace**, then connect the token again. The app must also be in the
channel (`/invite`).

## Rate limits

- An app you made for your own workspace gets Slack's normal limits, which
  a thread read (one `conversations.replies` and one `users.info` per
  author) does not come near. Slack's 429 answers are waited out as Slack
  asks.
- An app **installed from elsewhere** (a distributed app not in Slack's
  Marketplace) is held to about **one history read a minute**
  (`conversations.history` and `conversations.replies`) since Slack's change
  of 29 May 2025. Attaching a second thread within a minute may be slow or fail with a rate-limit message.
  Make your own app for your workspace to avoid it. See
  [Slack's note](https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps).

For setting up the token, see [Integrations](integrations.md#slack-incoming-webhook-or-bot-token).
To start a task or steer one by mentioning the app in a thread, see
[@Sochen in Slack](slack-mentions.md).

# Plans and limits

**Agents and settings → Plans and limits** shows, for each agent you use,
how much of its plan's limits you are using and when they reset, the last
limit it reached, and what Sochen Board measured on your computer. The
sidebar shows a short version under the sections: the fullest window each
agent reports, and any agent whose work is waiting.

Every value says where it came from. Where an agent reports nothing, the
page says **Not reported by this agent** instead of a number. Sochen
Board never estimates a plan's use, and never asks anyone for it.

## What each agent reports

Checked against each agent's current docs and output on 3 December 2026.

| Agent | Plan windows (used, resets) | A limit reached | Tokens per turn |
|---|---|---|---|
| Claude Code | Yes, on a subscription login: the 5-hour and weekly windows (and per-model weekly ones where your plan has them), from its own `stream-json` output | Yes, with the reset time | Yes |
| Codex | Not reported | Yes, from its error message; the reset time when it gives one | Yes |
| ACP agents (Copilot, Cursor, Kiro…) | Not reported: ACP has no standard field for plan limits | Read from the agent's error text, when its words plainly say so | Not reported; context size and cost when the agent sends ACP's `usage_update` |
| Any agent | | | Turns and agent time, measured by Sochen Board |

### Claude Code

Sochen Board starts Claude Code as `claude -p --output-format stream-json`
(see [agents](agents.md#claude-code)). On a subscription login, Claude Code
writes a `rate_limit_event` into that output after a request, with each
window's use (a fraction, shown as a percent), its status and its reset
time. Its [Agent SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript)
documents the event; Claude Code 2.1 adds the windows one by one
(`five_hour`, `seven_day`, and per-model ones), which is what the page
shows. Signed in with an API key, Claude Code sends none, and the page says
so.

When a request is refused, Claude Code says so in its output ("You've hit
your session limit · resets 3:45pm", see its
[errors page](https://code.claude.com/docs/en/errors.md)), with the reset time
in the same event. Sochen Board reads that too, only from the message
Claude Code marks as its rate-limit error, never from the text a turn ends
with.

Past a limit with usage credits turned on, Claude Code goes on working,
paid from the credits, and its event says so (`isUsingOverage`). That is
not a limit reached: nothing waits, and the page says **Using usage
credits**. A rate-limit error that is not your plan's limit ("Server is
temporarily limiting requests") is a short throttle; see below.

The cost Claude Code reports for a session is its own estimate, not what
your plan bills, and the page does not use it for limits.

Sochen Board does not run Claude Code's `/usage` command: that would ask
Claude Code to fetch your plan's usage for the app. It only reads what
Claude Code already writes while it works.

### Codex

Sochen Board runs `codex exec --json`. Its events carry the tokens of each
turn, not your plan's windows (Codex keeps those in its own interface).
When Codex reaches your usage limit, its error says "You've hit your usage
limit… try again at 3:45 PM", and Sochen Board reads the time from that
sentence. When it says "try again later", the reset is shown as not
reported.

### ACP agents

The [Agent Client Protocol](https://agentclientprotocol.com/protocol/prompt-turn)
has a standard `usage_update` with the session's context size and, if the
agent wants, its cost; the page shows it when an agent sends one. ACP has
nothing for plan limits. If an agent's error plainly says a usage limit
was reached ("usage limit reached, try again in 2 hours"), Sochen Board
treats it as one; anything less plain, such as "context limit reached",
is not.

### How error text is read

Only an agent's own error is read: never its replies or a tool's output.
The words must open the error ("You've hit your…", "Usage limit
reached…", after at most an "Error:"), so an error that merely quotes a
file or a command's output that says so never pauses anything. A reset
time is taken only when the text states one ("resets 3:45pm", "try again
at Dec 5th, 2026 9:05 AM", "try again in 1 day 3 hours"). A limit counted
per minute or per second, a 429 or "rate limited" is a short throttle, not
your plan's limit.

### Measured by Sochen Board

For every agent: how many turns it ran and for how long, today and over the
last 7 days, tasks and workflow steps alike, from the app's own record on
your computer; and the tokens of those turns where the agent reported them
(for Claude Code, input includes the cache reads and writes it reports).
An ACP agent's cost is shown as that agent's own figure for its latest
session.

## When an agent reaches a limit

When an agent says it reached a limit, work the app starts on its own
waits for that agent until the reset:

- a task's **Then…** steps (the task shows **Waiting**, until when, with a
  countdown);
- workflow steps (the step says it is paused, and why);
- factory stations (new items wait, and say why).

At the reset they go on by themselves: the turn the limit cut short is
continued first, in the same conversation, told to check what is already
done; then the queue. A limit is never counted as a failure: no strike
against a workflow step, no attempt from its budget, and the time spent
waiting does not count against the run's time.

Nothing is retried in a quick loop, and no reset time is made up:

- A reset the agent did not name, or one already past: a task waits for
  you to choose **Resume now** (on the agent's card or in the task; it
  resumes everything waiting for that agent). It also ends by itself when
  that agent next finishes a turn well, say one you sent. A workflow step
  tries again after 15 minutes, then 30, doubling up to 6 hours; after a
  day of that, or of waiting for a limit with no reset time, the step
  stops and says so, for you to retry the run.
- An agent that hits its limit again right after a reset it named: the
  next wait is at least 15 minutes, doubling. The task says "retrying at …
  (it hit the limit again right after its reset)", not that it waits for a
  reset.
- A short throttle (a 429, a quota per minute): the turn is tried again
  after a minute, doubling, up to five times in a row, and the task says
  "retrying at … (a short throttle; no reset time from the agent)". Then
  it is your call (a task) or a failed attempt (a workflow step). A
  throttle never pauses the agent's other work.

A workflow run's time budget does not run while a step waits for a limit:
when the wait ends, the run has the time it had left when the wait began.

A task's **Then…** steps live with the task while the app runs. Quitting
Sochen Board ends its tasks, so a queue waiting for a reset goes with them
(as any queued step does): copy the steps you still want before quitting.
The task's thread stays in its history. Workflow steps and factory
items that wait for a limit are kept in the local store and go on after a
restart.

What you type yourself always goes: a limit never holds your own prompt.
A failure you send from a task's CI tab (**Send failure to agent**) is the
one exception: while that agent waits for a limit or your cap, it is not
sent into the limit; it waits, the task says so, and it goes first once the
limit resets (or you choose Resume now), before any Then… step.

Sochen Board never switches accounts, signs in again, or moves work to
another sign-in of the same vendor to get around a limit.

You can move a task to another agent yourself: see
[Switch agents on a task](switch-agents.md). Sochen Board offers it when a
limit hits, and never does it on its own.

## Your own caps

Under each window an agent reports, **Automation waits at** sets a soft cap,
such as 80% of the 5-hour window. At the cap, that agent's Then… steps,
workflow steps and factory stations wait for the window to reset, as at a
limit. A cap applies only to a window the agent reports: there is nothing
to set for an agent that reports none. Lifting the cap lets waiting work go
on.

## A fallback for a factory station

A factory station can name another agent for its new work while its own
agent is at its limit (or your cap):

```yaml
    stations:
      - workflow: implement-review-merge
        agent: claude
        fallback: codex
```

The rules, checked when the factory file is read (it does not load
otherwise):

- The fallback is made by **a different vendor** than every agent the
  station's workflow runs. Another account or sign-in of the same vendor is
  never a fallback: `claude-acp` cannot stand in for `claude`, nor
  `codex-acp` for `codex`.
- It **may run on its own** ([which agents can](agent-use.md)).
- It is not a tool on your own API keys (OpenCode, Goose, Cline, Hermes
  Agent, OpenClaw): Sochen Board cannot see which vendor's account those
  use.

Only new work moves: a run already started waits for its own agent. Once
the station's agent is free again, new work goes back to it. Each item
started on the fallback is recorded, and the Factory page says when new
work is going to the fallback. Workflows outside factories have no
fallback.

## Notifications

**Limit reached** and **limit reset** are notifications, once each, and
open Agents and settings. Quiet hours and turning notifications off move
them to the tray's digest, like everything else.

## Privacy

Everything on this page comes from your agents' own output on your
computer and from Sochen Board's record there. Nothing leaves your
computer: no request is made to any vendor for it, no login or token is
read, and nothing is sent anywhere. What an agent reports is kept in the
local store with the rest of the app's record (see [Privacy](privacy.md)).

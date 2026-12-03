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
in the same event. Sochen Board reads that too.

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
treats it as one; anything less plain, such as a passing rate-limit retry
or "context limit reached", is not.

### Measured by Sochen Board

For every agent: how many turns it ran and for how long, today and over the
last 7 days, tasks and workflow steps alike, from the app's own record on
your computer; and the tokens of those turns where the agent reported them.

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

Nothing is retried in a quick loop. A reset the agent did not name, or one
already past, is not waited on by a timer: a task waits for you to choose
**Resume now** on the agent's card (or in the task), and a workflow step
tries again after 15 minutes, then 30, doubling up to 6 hours. If an agent
hits its limit again right after a reset, the next wait grows the same way.

What you send yourself always goes: a limit never holds your own prompt.

Sochen Board never switches accounts, signs in again, or moves work to
another sign-in of the same vendor to get around a limit.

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

# Which agents can run on their own

Some agents, on a personal plan, may only be used by you, at the keyboard:
not inside automated loops, not on a schedule, and not with another AI
handing them work. The same agent signed in with an API key (pay per use)
usually may. Sochen Board follows each agent's rule, and shows it next to
the agent in **New task**, **Agents and settings** and the first-run setup.

An agent is one of two kinds:

- **May run on its own.** Workflows, factories (scheduled ones too),
  **Then…** steps, second-agent reviews, handoffs, teammates' requests
  and messages from other agents ([the inbox](inbox.md)) may start or
  prompt it.
- **Only when you drive it.** You start it yourself from **New task**, and
  every prompt it gets is one you typed. Sochen Board refuses anything
  else, in the app itself and not just on the page: a workflow or factory
  file naming it lists an error with the step, the agent and why; a
  **Then…** step, a review, a handoff or a teammate's request is refused;
  a message from another agent, yours or a teammate's, is refused with
  the reason (your own messages from the inbox reach it); a teammate's
  own message (not their agent's) reaches it only when you click
  **Deliver** on it in Needs you or the inbox, never on its own and
  never through the auto-deliver switch, and that click counts as you
  driving the agent, as accepting a handoff does; the app records that
  you delivered it; it is never
  retried, restarted or resumed on its own (after a restart, **Threads**
  offers **Continue** instead). The repo's tests still run after every
  turn and show their result; they just never send the next prompt.
  Accepting a teammate's handoff ([Teams](teams.md#hand-a-task-off)) is
  your own start: you pick the agent and read, and may change, the
  prompt it starts with, so any of your agents can take it.

## The rules

<!-- agents:policy-table:start (written by `pnpm docs:agents` from packages/engine/src/agents/registry.mjs) -->

| Agent | Your own plan login | Signed in with an API key | Billed to | Terms read |
|---|---|---|---|---|
| Claude Code | May run on its own | n/a: its API keys are removed | Your subscription | [2026-11-29](https://code.claude.com/docs/en/legal-and-compliance) |
| Codex | May run on its own | n/a: its API keys are removed | Your subscription | [2026-11-29](https://learn.chatgpt.com/docs/auth) |
| Claude Code (API key) | n/a: API keys only | May run on its own | API key, pay per use | [2026-11-29](https://code.claude.com/docs/en/legal-and-compliance) |
| Codex (API key) | n/a: API keys only | May run on its own | API key, pay per use | [2026-11-29](https://learn.chatgpt.com/docs/auth) |
| OpenCode | n/a: use your own API keys | May run on its own | Your own API keys | [2026-11-29](https://opencode.ai/docs/cli) |
| Goose | n/a: use your own API keys | May run on its own | Your own API keys | [2026-11-29](https://goose-docs.ai/docs/guides/acp-providers) |
| Qwen Code | Only when you drive it | May run on its own (you say so) | Your Qwen plan, or an API key, pay per use | [2026-11-29](https://qwen.ai/termsservice) |
| Kimi Code | Only when you drive it | May run on its own (you say so) | Your Kimi plan, or an API key, pay per use | [2026-11-29](https://www.kimi.com/user/agreement/en/modelUse?version=v2) |
| GitHub Copilot CLI | May run on its own | n/a: its sign-in is the plan | Your Copilot plan | [2026-11-29](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli) |
| Kiro | May run on its own | n/a: its sign-in is the plan | Your Kiro plan | [2026-11-29](https://kiro.dev/docs/cli/headless) |
| Cursor CLI | May run on its own | n/a: its sign-in is the plan | Your Cursor plan | [2026-11-29](https://cursor.com/docs/cli/headless) |
| Cline | n/a: use your own API keys | May run on its own | Your own API keys | [2026-11-29](https://docs.cline.bot/cline-cli) |
| Mistral Vibe | Only when you drive it | May run on its own (you say so) | Your Mistral plan, or an API key, pay per use | [2026-11-29](https://legal.mistral.ai/terms/row-consumer-terms) |
| Hermes Agent | n/a: use your own API keys | May run on its own | Your own API keys | [2026-11-29](https://hermes-agent.nousresearch.com/docs/user-guide/features/acp) |
| OpenClaw | n/a: use your own API keys | May run on its own | Your own API keys | [2026-11-29](https://docs.openclaw.ai/cli/acp) |
| Antigravity | Only when you drive it | May run on its own (read from its settings); an enterprise account too | Your Google plan, or Gemini API key, pay per use | [2026-11-29](https://antigravity.google/terms) |
| Devin CLI | May run on its own | n/a: its sign-in is the plan | Your Devin account | [2026-12-01](https://cognition.com/legal/acceptable-use-policy) |
| Grok Build | Only when you drive it | May run on its own (you say so) | Your xAI account, or an API key, pay per use | [2026-12-01](https://docs.grok.com/build/overview) |
| Auggie | May run on its own | n/a: its sign-in is the plan | Your Augment plan | [2026-12-01](https://docs.augmentcode.com/cli/automation) |
| Qoder CLI | May run on its own | n/a: its sign-in is the plan | Your Qoder plan | [2026-12-01](https://docs.qoder.com/cli/run-in-scripts) |
| A command you named yourself | May run on its own; its terms are your responsibility | | Whatever it signs in with | |

<!-- agents:policy-table:end -->

Claude Code and Codex on your own login may run on their own. Both makers
document scripted use on a plan, but recommend an API key for heavy
automation, so the app says "For heavy automation, an API key is safer."
See Anthropic's [legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance)
and OpenAI's [Codex authentication](https://learn.chatgpt.com/docs/auth).

Never point OpenCode, Goose, Hermes Agent or OpenClaw at another app's
subscription login: give them your own API keys.

## Antigravity

Sochen Board starts Google's own ACP server, `agy acp`, from the
Antigravity CLI 1.5.0 or later ([Antigravity and ACP](https://antigravity.google/docs/ide/extensions/acp/)).
Nothing replaces it: there is no override for this one. Install the CLI
from [antigravity.google](https://antigravity.google/docs/getting-started),
then run `agy` once in a terminal to sign in (`agy acp --login` on a
computer without a browser).

On a personal Google plan (Free, AI Pro, AI Ultra), Google's
[FAQ](https://antigravity.google/docs/faq/) says running it inside another
app, with another agent handing it work, or unattended is not supported,
and its [terms](https://antigravity.google/terms) allow suspending accounts
that do. So with your Google sign-in it runs only when you drive it.

It may run on its own when Sochen Board finds one of these:

- **API-key mode:** `"modelProvider": "gemini"` in
  `~/.gemini/antigravity-cli/settings.json` **and** `GEMINI_API_KEY` set
  in the environment Sochen Board starts with. Only then is
  `GEMINI_API_KEY` passed to Antigravity; no other agent ever gets it.
- **An enterprise account:** `AGY_ADC_AUTH=true`, after
  `gcloud auth application-default login`.

The app only checks whether the key is set, never reads its value, and
reads the settings file again before each launch. Anything it cannot read
counts as your personal plan. **Agents and settings** shows what it found.

## Qwen Code, Kimi Code and Mistral Vibe

Their plan terms say nothing clear about automated use, so on a plan login
they run only when you drive them. If you sign in with an API key instead,
tick **I sign in to this agent with an API key (pay per use)** on its card
in **Agents and settings**, and it may run on its own. Only then do
their own key variables reach them (`DASHSCOPE_API_KEY` or
`QWENCLOUD_API_KEY` for Qwen Code, `MISTRAL_API_KEY` for Mistral Vibe;
Kimi Code keeps its key in its own settings). See
[Kimi Code membership](https://kimi.com/code/docs/en/kimi-code/membership.html)
and [Mistral Vibe in other editors](https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides).

## Grok Build

Grok Build signs in with your xAI account through the browser, or with an
`XAI_API_KEY` from the xAI console, billed per use. xAI's terms pages could
not be checked, and its docs pair "CI and scripts" with the API key
([Grok Build](https://docs.grok.com/build/overview)), so signed in through
the browser it runs only when you drive it. If you sign in with an API key, tick
**I sign in to this agent with an API key (pay per use)** on its card and
it may run on its own; only then does `XAI_API_KEY` reach it. The app
cannot tell by itself: a stored browser sign-in wins over the key. Its ACP
server is `grok agent stdio`, started with `--no-auto-update` as its
[headless and ACP](https://docs.grok.com/build/cli/headless-scripting)
docs advise for automated use.

## Copilot, Cursor, Kiro, Devin CLI, Auggie and Qoder

Each documents running its CLI in scripts and CI on your own plan:
[Cursor headless](https://cursor.com/docs/cli/headless),
[Kiro headless](https://kiro.dev/docs/cli/headless),
[Devin CLI commands](https://docs.devin.ai/cli/reference/commands) (`-p`,
its non-interactive mode, with `--respect-workspace-trust false` "to skip
the check in scripts and CI"),
[Auggie automation](https://docs.augmentcode.com/cli/automation) and
[Qoder in scripts](https://docs.qoder.com/cli/run-in-scripts). Their ACP
servers are `copilot --acp`, `agent acp` ([Cursor and ACP](https://cursor.com/docs/cli/acp)),
`kiro-cli acp`, `devin acp`, `auggie --acp` and `qoder --acp`.

Each runs on your own account with that maker, including through its
token variable: `AUGMENT_SESSION_AUTH` is Auggie's session, and
`QODER_PERSONAL_ACCESS_TOKEN` signs Qoder in to your account. Devin CLI's
docs only say its ACP server "reads credentials from `WINDSURF_API_KEY`
if set"; the app treats it as your Devin account's credential, which
spends that account's usage. Each reaches only its own agent. Their terms add a condition each, shown on the card:

- **Devin CLI:** keep to your plan's usage limits
  ([acceptable use policy](https://cognition.com/legal/acceptable-use-policy)).
- **Auggie:** on an enterprise agreement, non-interactive mode may be
  turned off ([Auggie automation](https://docs.augmentcode.com/cli/automation)).
- **Qoder:** the account is for your own individual use
  ([terms](https://qoder.com/product-service?lang=en)).

## Automation on a personal plan

An agent that may run on its own on your personal plan (Claude Code,
Codex, Copilot, Cursor, Kiro, Devin CLI, Auggie, Qoder) still runs on that
plan's limits, and its
makers expect ordinary, individual use. So on a plan login a factory runs
one item at a time, and a workflow's `fanout` one child at a time, unless
the file says otherwise (`limits.concurrent`, or `parallel` on the
fanout). The Factory page and the run say so. Sign the agent in with an
API key to run more at once.

These rules change. Each agent's are one entry in the agent registry
(`packages/engine/src/agents/registry.mjs`), with the terms pages they
were read from and when; `pnpm agents:check` lists the ones not read in
the last 90 days, and `pnpm docs:agents` writes the table above from it.

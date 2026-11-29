# Which agents can run on their own

Some agents, on a personal plan, may only be used by you, at the keyboard:
not inside automated loops, not on a schedule, and not with another AI
handing them work. The same agent signed in with an API key (pay per use)
usually may. Sochen Board follows each agent's rule, and shows it next to
the agent in **New task**, **Agents and settings** and the first-run setup.

An agent is one of two kinds:

- **May run on its own.** Workflows, factories (scheduled ones too),
  **Then…** steps, second-agent reviews, handoffs and teammates' requests
  may start it.
- **Only when you drive it.** You start it yourself from **New task**, and
  every prompt it gets is one you typed. Sochen Board refuses anything
  else, in the app itself and not just on the page: a workflow or factory
  file naming it lists an error with the step, the agent and why; a
  **Then…** step, a review, a handoff or a teammate's request is refused;
  it is never retried, restarted or resumed on its own (after a restart,
  **Threads** offers **Continue** instead). The repo's tests still run
  after every turn and show their result; they just never send the next
  prompt.

## The rules

| Agent | Your own plan login | Signed in with an API key | Billed to |
|---|---|---|---|
| Claude Code | May run on its own | May run on its own | Your subscription |
| Codex | May run on its own | May run on its own | Your subscription |
| Claude Code (API key), Codex (API key) | n/a | May run on its own | API key, pay per use |
| Antigravity | Only when you drive it | May run on its own (read from its settings) | Your Google plan, or a Gemini API key |
| GitHub Copilot CLI, Cursor CLI, Kiro | May run on its own | May run on its own | Your plan with them |
| Qwen Code, Kimi CLI, Mistral Vibe | Only when you drive it | May run on its own (you say so) | Your plan, or an API key |
| OpenCode, Goose, Cline, Hermes Agent, OpenClaw | n/a: use your own API keys | May run on its own | Your own API keys |
| A command you named yourself | May run on its own; its terms are your responsibility | | Whatever it signs in with |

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

## Qwen Code, Kimi CLI and Mistral Vibe

Their plan terms say nothing clear about automated use, so on a plan login
they run only when you drive them. If you sign in with an API key instead,
tick **I sign in to this agent with an API key (pay per use)** on its card
in **Agents and settings**, and it may run on its own. See
[Kimi Code membership](https://kimi.com/code/docs/en/kimi-code/membership.html)
and [Mistral Vibe in other editors](https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides).

## Copilot, Cursor and Kiro

Each documents running its CLI in scripts and CI on your own plan:
[Cursor headless](https://cursor.com/docs/cli/headless),
[Kiro headless](https://kiro.dev/docs/cli/headless). Their ACP servers are
`copilot --acp`, `agent acp` ([Cursor and ACP](https://cursor.com/docs/cli/acp))
and `kiro-cli acp`.

These rules change. They are one table in the app
(`packages/engine/src/agent-policy.mjs`), and this page changes with it.

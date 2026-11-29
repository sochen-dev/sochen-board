# Sign in to your agents

Sochen Board runs each agent's own CLI, unmodified, on the login you made
in that CLI. It never asks for, reads or stores those logins. Install a
CLI with its own instructions, sign in once in a terminal, then open
**Agents and settings** (`Ctrl 7`) and click **Refresh**: each agent shows
its path, version and, where the CLI can say, whether it is signed in.

API key variables (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
`OPENAI_API_KEY`, `CODEX_API_KEY`) are removed before an agent starts, so
it uses your subscription and not pay-per-token billing.

## Claude Code

Install: [Claude Code setup](https://code.claude.com/docs/en/setup).

```sh
claude
```

The first run signs you in through your browser; inside Claude Code,
`/login` signs in again or switches account. Claude Code has no command that reports its
sign-in, so the app shows "Sign-in: not reported"; if a task stops asking
you to log in, run `claude` in a terminal and sign in there.

**Use my Claude Code settings and CLAUDE.md** (Settings) is on by default.
Turn it off to start Claude Code with only the repo's own settings.

## Codex

Install: [Codex CLI](https://developers.openai.com/codex/cli); sign-in: [Codex authentication](https://developers.openai.com/codex/auth).

```sh
codex login
codex login status    # what Sochen Board reads to show "signed in"
```

On a computer without a browser, `codex login --device-auth` signs in
with a one-time code instead (it must be allowed in your ChatGPT security
settings).

## ACP agents

Any agent that speaks [ACP](https://agentclientprotocol.com) works. These
are found on `PATH` by name; sign in with their own commands:

| Agent | Command found | Sign in |
|---|---|---|
| Gemini CLI | `gemini` | run `gemini` and choose **Login with Google** |
| OpenCode | `opencode` | `opencode auth login` |
| Goose | `goose` | `goose configure` |
| Qwen Code | `qwen` | run `qwen`, then `/auth` |
| Kimi CLI | `kimi` | run `kimi`, then `/login` |
| GitHub Copilot CLI | `copilot` | run `copilot`, then `/login` |

An ACP agent asks before every edit or command, and you answer in Sochen
Board. If a CLI is installed somewhere unusual, set its launch command in
an environment variable before starting the app, such as
`SOCHEN_ACP_OPENCODE="/opt/opencode/bin/opencode acp"`.

The **Claude Code (API key)** and **Codex (API key)** entries are the
ACP adapters, fetched with `npx` the first time you pick them. They are
for API keys only: the SDKs they use do not cover routing a personal
subscription through another app. Use the plain Claude Code and Codex
entries for your subscription.

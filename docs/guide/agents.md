# Sign in to your agents

Sochen Board runs each agent's own CLI, unmodified, on the login you made
in that CLI. It never asks for, reads or stores those logins. Install a
CLI with its own instructions, sign in once in a terminal, then open
**Agents and settings** (`Ctrl 7`) and click **Refresh**: each agent shows
its path, version and, where the CLI can say, whether it is signed in.

Not installed yet? Each agent's card, and the first-run setup, shows its
maker's install command for your system with a **Copy** button and a link
to its install docs. Sochen Board installs nothing itself.

Each agent gets only its own key variables; every other vendor's API key
(`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`,
`CODEX_API_KEY`, `GEMINI_API_KEY`, `MISTRAL_API_KEY` and the rest) is
removed before it starts. Claude Code and Codex get none, so they use
your subscription and not pay-per-token billing. Among agents with a plan
sign-in, `GEMINI_API_KEY` reaches only Antigravity, and only in API-key
mode. Tools that run on your own keys (OpenCode, Goose, Cline, Hermes,
OpenClaw) get your pay-per-use API keys, never another agent's sign-in
token. Each card says which of its
own variables reach it, and which are set (by name, never the value).

Some agents may only be used by you, not by workflows, queues or other
agents. Each card says how it is billed and, for those, **Only when you
drive it**. See [Which agents can run on their own](agent-use.md).

How much of each plan's limits you are using, and when they reset, is under
**Plans and limits** on the same page, only as each agent reports it: see
[Plans and limits](limits.md).

## Claude Code

Install: [Claude Code setup](https://code.claude.com/docs/en/setup).

```sh
claude
```

The first run signs you in through your browser; inside Claude Code,
`/login` signs in again or switches account. The app shows whether you
are signed in as `claude auth status` reports it (only the yes or no and
the kind of sign-in are read). A version too old to have that command
shows "Sign-in: not reported"; if a task asks you to log in, run `claude`
in a terminal and sign in there.

**Use my Claude Code settings and CLAUDE.md** (Settings) is on by default.
Turn it off to start Claude Code with only the repo's own settings.

On a subscription login, Claude Code reports its plan's 5-hour and weekly
windows in its own output; **Plans and limits** shows them, and its work
waits when it reaches a limit ([Plans and limits](limits.md#claude-code)).

## Codex

Install: [Codex CLI](https://developers.openai.com/codex/cli); sign-in: [Codex authentication](https://developers.openai.com/codex/auth).

```sh
codex login
codex login status    # what Sochen Board reads to show "signed in"
```

On a computer without a browser, `codex login --device-auth` signs in
with a one-time code instead (it must be allowed in your ChatGPT security
settings).

`codex exec` reports tokens per turn but not your plan's windows; when Codex
reaches its usage limit, the time in its error is when its work goes on
([Plans and limits](limits.md#codex)).

## ACP agents

Any agent that speaks [ACP](https://agentclientprotocol.com) works. These
are found on `PATH` by name; sign in with their own commands:

| Agent | Command found | Sign in |
|---|---|---|
| OpenCode | `opencode` | run `opencode`, then `/connect`, with your own API keys |
| Goose | `goose` | `goose configure`, with your own API keys |
| Qwen Code | `qwen` | run `qwen`, then `/auth` |
| Kimi Code | `kimi` | `kimi login` |
| GitHub Copilot CLI | `copilot` | run `copilot`, then `/login` |
| Kiro | `kiro-cli` | `kiro-cli login` |
| Cursor CLI | `agent` | run `agent`, then `/login` |
| Cline | `cline` | `cline auth`, with your own API keys |
| Mistral Vibe | `vibe-acp` | run `vibe` and sign in, or `vibe --setup` for an API key |
| Hermes Agent | `hermes` | `hermes model`, with your own API keys |
| OpenClaw | `openclaw` | `openclaw onboard`, with your own API keys |
| Devin CLI | `devin` | `devin auth login` |
| Grok Build | `grok` | run `grok` and sign in, or set `XAI_API_KEY` for an API key |
| Auggie | `auggie` | `auggie auth login` |
| Qoder CLI | `qoder` | `qoder login` |

OpenCode, Goose, Cline, Hermes Agent and OpenClaw run on your own provider
keys: set them up in each one's own settings, as above. Vendor API keys in
the app's environment are not passed to them.

ACP has no standard way for an agent to report its plan's limits, so
**Plans and limits** shows "not reported" for these agents' windows; it
shows their context and cost when they send ACP's `usage_update`, and a
limit when their error plainly says one was reached
([Plans and limits](limits.md#acp-agents)).

Devin CLI, Auggie and Qoder CLI can also sign in from a token variable for
headless use: `WINDSURF_API_KEY`, `AUGMENT_SESSION_AUTH` (printed by
`auggie token print`) and `QODER_PERSONAL_ACCESS_TOKEN`. Each is your own
account's credential and spends that account's usage, so it reaches only
its own agent.
Grok Build gets `XAI_API_KEY` only once you tick **I sign in to this agent
with an API key (pay per use)** on its card. `devin auth status` and
`auggie auth status` tell you whether you are signed in.

Each launch is its maker's own: the command in the official
[ACP registry](https://agentclientprotocol.com), or, where the maker's
docs say otherwise, what those docs say. Options that copy another CLI's
login (such as `--from-codex`) and community adapters around a vendor's
agent are refused, in the presets, in overrides (`SOCHEN_CLAUDE` and
`SOCHEN_CODEX` included) and in commands you name, whatever the case of
the name, whether npx is given the package with `--package=`/`-p`, or a
script is run from the adapter's folder. These rules are about what the
app offers, not a sandbox: a command you name is still yours to run. A
command in `SOCHEN_CLAUDE`, `SOCHEN_CODEX` or a `SOCHEN_ACP_` variable is
not given the agent's login token (its API key, where it has one, still
reaches it).

An ACP agent asks before every edit or command, and you answer in Sochen
Board, with one exception below. The Claude Code and Codex adapters start
a session in a mode that acts without asking (Auto, Auto review), so
Sochen Board keeps each in one mode, Manual and Read-only, whatever the
adapter, your settings or the repo's chose: it switches the session
before the first prompt, switches it back if it leaves that mode later
(an option you pick when it asks may do that), and stops it if it cannot.
One that does not offer that mode does not start. The task's log says
each switch. The exception: in Read-only, the Codex adapter asks before
every edit, but runs commands in its read-only sandbox without asking,
and asks before a command writes or reaches the network.

If a CLI is installed somewhere unusual, set its launch command in
an environment variable before starting the app, such as
`SOCHEN_ACP_OPENCODE="/opt/opencode/bin/opencode acp"`. Put a path with
spaces in double quotes inside the value, as in
`SOCHEN_CODEX="\"C:\Program Files\Codex\codex.exe\""` or, in PowerShell,
`$env:SOCHEN_ACP_OPENCODE = '"C:\Program Files\opencode\opencode.exe" acp'`.

## Antigravity

Install the Antigravity CLI from [antigravity.google](https://antigravity.google/docs/getting-started)
(1.5.0 or later), then sign in once:

```sh
agy                 # opens Google sign-in in your browser
agy acp --login     # the same, on a computer without a browser
```

Sochen Board starts Google's own ACP server, `agy acp`, and nothing else.
On a personal Google plan it runs only when you drive it; with a Gemini
API key or an enterprise account it may run in workflows too. See
[Which agents can run on their own](agent-use.md#antigravity).

## API-key adapters

The **Claude Code (API key)** and **Codex (API key)** entries are the
ACP adapters, fetched with `npx` the first time you pick them. They are
for API keys only: the SDKs they use do not cover routing a personal
subscription through another app. They get only Anthropic's
(`ANTHROPIC_API_KEY`) or OpenAI's (`OPENAI_API_KEY`, `CODEX_API_KEY`) key,
never `CLAUDE_CODE_OAUTH_TOKEN`. Use the plain Claude Code and Codex
entries for your subscription.

The Codex adapter asks to be signed in before its first session. With
`OPENAI_API_KEY` or `CODEX_API_KEY` set, Sochen Board answers with the
adapter's own API-key sign-in, once; Codex then saves that key in the
adapter's own Codex folder, `~/.sochen/codex-acp` (readable by you only),
and never in `~/.codex`, so your own Codex CLI keeps its ChatGPT sign-in
and the adapter never uses it. That saved sign-in is removed before every
launch, so each start signs in from the key set then, and none is used
once you remove the key. Your `~/.codex` settings do not apply to the
adapter. Without a key, it stops and says how to sign in.

The Codex adapter marks the folder it works in as trusted, so a repo's own
`.codex` settings would apply without asking, commands they start (such
as MCP servers) included. So it does not start in a folder that has a
`.codex` folder, or under one in the same repo (followed through
symlinks to the real folder): use the plain Codex entry there, or remove
the folder. Your own `~/.codex` counts too when the task works in your
home folder itself, or your home folder is in the repo.

The Claude Code adapter would load the repo's `.claude/settings.json` and
`.claude/settings.local.json` as well, allow rules and hooks included, so
Sochen Board starts it with your own Claude Code settings only
(`~/.claude`). That also leaves out the repo's `CLAUDE.md` for this entry;
the plain Claude Code entry still reads it. The adapters' own variables for a starting
mode or sign-in (`INITIAL_AGENT_MODE`, `DEFAULT_AUTH_REQUEST`,
`CODEX_CONFIG`; `IS_SANDBOX` for Claude Code's) are removed before they
start.

The app signs an ACP agent in itself only like that: with the agent's own
API key, set in the environment it starts with, through the sign-in its
entry names. It never picks a browser sign-in or another program's login
for you. Grok Build, signed in with an API key, is signed in with
`XAI_API_KEY` the way its [docs](https://docs.grok.com/build/cli/headless-scripting)
show. Any other agent that asks to be signed in stops with its own
sign-in command.

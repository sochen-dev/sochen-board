<div align="center">

<img src="apps/desktop/assets/icon.png" width="96" alt="Sochen Board logo">

# Sochen Board

**Your agents, your plans, your logins. Sochen Board gives them one desk.**

An open-source desktop app for Windows and Linux. It is not an agent: it
runs the official agent CLIs you already installed, unmodified. Run Claude
Code, Codex and 16 more at once, approve what they ask from one place, and
move on only when your repo's own tests pass.

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Platforms: Windows and Linux](https://img.shields.io/badge/platforms-Windows%20%7C%20Linux-informational)
![No telemetry](https://img.shields.io/badge/telemetry-none-brightgreen)
[![GitHub stars](https://img.shields.io/github/stars/sochen-dev/sochen-board?style=social)](https://github.com/sochen-dev/sochen-board/stargazers)

[**Download**](https://github.com/sochen-dev/sochen-board/releases) ·
[**Guide**](docs/guide/README.md) ·
[**Agents**](docs/guide/agents.md) ·
[**Privacy**](docs/guide/privacy.md) ·
[**Contributing**](CONTRIBUTING.md)

<img src="docs/assets/demo.gif" width="860" alt="A task on Claude Code streams its reply, then Sochen Board runs the repo's tests and shows 3 of 3 green next to the diff">

<sub>Shown with the built-in demo: invented repos and stand-in agents.</sub>

</div>

> [!NOTE]
> Early days: this is the first public release, so expect rough edges.
> If Sochen Board is useful to you, **please ⭐ star the repo**. It helps
> other people find it and keeps the project going.

## Why Sochen Board?

Sochen Board is not an agent and not a harness. It runs the official agent
CLIs you already installed and pay for, unmodified, on your own plan and
with your own logins, and gives them one desk. It never reads, stores or
forwards their sign-ins. Coding agents are good at a task at a time.
Running five of them at once is where it gets messy: terminals
everywhere, prompts waiting for an answer you never saw, and "done" that
only means the agent said so.

Sochen Board is one window for all of it:

- **Every agent on one timeline.** Each task gets its own git worktree, so
  several agents can work on one repo without stepping on each other.
- **Every question in one place.** When an agent wants to edit a file or
  run a command, it shows up in **Needs you**. Answer with one key, from
  the tray, or from a notification.
- **Green means green.** After every turn Sochen Board runs your repo's
  tests itself, outside the agent, and only then sends your next prompt.
  It doesn't take the agent's word for it.
- **Your logins stay yours.** It starts the agent CLIs you already
  installed and signed in to, unmodified, on your own plan. It never
  reads, stores or forwards your tokens.
- **Nothing phones home.** No telemetry, no analytics, no account. It
  only connects to the services you connect yourself.

## Features

| | |
|---|---|
| **Timeline** | Today's work, one row per task under its agent, with what needs you pinned on top. `Ctrl K` jumps to any task and tells you where you left off. |
| **Workspace** | The thread, the diff of the task's worktree (comment on a line and the agent gets it), a terminal for its dev server, and a preview. |
| **Test gate** | Queue the next steps for a task. Each prompt goes out only after a test run that exits 0 and actually ran at least one test. Red or unclear holds the queue and says why. |
| **Steer a running turn** | Write to an agent while it works. **Send now** goes into the turn under way, after the step it is on (Claude Code only). **Stop and send** ends the turn, keeps the conversation and sends your message next (Claude Code, Codex, ACP agents). A stopped turn is never green and runs nothing queued; a Send now message the agent had not taken when you stopped is not sent, and comes back to your message box. |
| **Approvals** | Allow or deny from Needs you (`J` `K` `A` `D` `R`), the tray, the floating pill or a notification. Quiet hours and per-project mute. |
| **Passkey for risky steps** | Merging asks for Windows Hello or a security key, checked by the app itself before anything happens. |
| **Merge as one commit** | When a task is green, bring its worktree in as one commit, or throw it away. |
| **Workflows** | `.sochen/workflows/*.yaml`: implement, test, have a second agent review, ask you, merge. Runs survive restarts and crashes and checkpoint every agent turn. |
| **Plans and limits** | For each agent, how much of its plan's limits you are using and when they reset, only as the agent itself reports it (Claude Code reports its 5-hour and weekly windows on a subscription; Codex and ACP agents report none, and the page says so), plus the turns, agent time and tokens Sochen Board measured. When an agent reaches a limit, or a cap you set, its Then… steps, workflow steps and factory stations wait for the reset, then go on; a factory station can fall back to another vendor's agent you name. Read from the agents' own output; nothing is fetched or sent. |
| **Factories** | Optional. Turn labelled issues, new errors, work posted in a Slack channel or a schedule into merged fixes. Limits, quiet hours, a person approves every merge, and it pauses itself when too many merges are reverted. |
| **Integrations** | Optional. GitHub, Linear, Sentry, PostHog, HubSpot and Slack: start a task from an issue or an error, post when a run ends. |
| **Slack intake** | Optional. A factory can take work from a Slack channel: a message that starts with its keyword (`sochen:`), from someone its file lists by Slack user id, and nobody else. It reaches the agent as a report, not instructions, and the factory replies in the message's thread when the work starts and ends. Needs a bot token with history access; the app polls, with no public address. |
| **Teams** | Optional. See teammates' tasks, get warned when two tasks touch the same files, ask for a review. End-to-end encrypted through a small relay you run yourself, with hybrid post-quantum (ML-KEM-768 + X25519, ML-DSA-65 + Ed25519) for team encryption. |
| **Hand off a task** | Send a task to a teammate: you tick what goes (a summary, the diff, the base commit, a note). They read all of it before they accept, the whole diff included, with files that steer agents or run code called out; if they accept, their own agent carries on in a worktree at that commit with the diff applied. |
| **Inbox** | You, your agents and teammates write to each other instead of copying text between windows. Agents get `send_message`, `list_inbox` and `ask_person` (Claude Code, Codex 0.46.0 or later, ACP agents that take HTTP MCP servers). A message reaches an agent only between turns, and one that would make it act, from another agent or a teammate, waits for your OK. |
| **Browser** | A small built-in browser beside your task (`Ctrl B`): read the docs, a Slack thread or a video without leaving the board. Logins are forgotten when you quit; your own tabs and logins are never given to an agent. An agent can browse on its own, in tabs of its own with no logins that you can watch and stop (see [the browser](docs/guide/browser.md#agents-browsing-on-their-own)). On Linux you can hand one site to one task, signed in again in a tab of its own, with every action asking you (see [Tab handover](docs/guide/browser.md#tab-handover)). |
| **Context help** | Off until you turn it on. Long sessions keep the file views, output and errors they still need when their history is compacted, through [pagefault](docs/guide/context-help.md), a local server that ships with the app. |

## Screenshots

<table>
  <tr>
    <td><img src="docs/assets/timeline.png" alt="The Timeline: today's tasks per agent, with what needs you pinned on top"></td>
    <td><img src="docs/assets/workspace.png" alt="A task's workspace: the thread, the plan, 3 of 3 tests checked by Sochen Board, and the diff"></td>
  </tr>
  <tr>
    <td align="center"><b>Timeline</b>: every agent's work today</td>
    <td align="center"><b>Workspace</b>: thread, tests, diff</td>
  </tr>
  <tr>
    <td><img src="docs/assets/needs.png" alt="Needs you: Claude Code asks to run npm ci, with Allow once and Deny"></td>
    <td><img src="docs/assets/switcher.png" alt="The Ctrl K switcher, showing where you left off in a task"></td>
  </tr>
  <tr>
    <td align="center"><b>Needs you</b>: agents ask, you answer</td>
    <td align="center"><b>Ctrl K</b>: jump to any task</td>
  </tr>
  <tr>
    <td><img src="docs/assets/factory.png" alt="A factory: intake, stations, a merge waiting for you, and merged fixes"></td>
    <td><img src="docs/assets/agents.png" alt="Agents and settings: each agent's sign-in, billing and what it may do"></td>
  </tr>
  <tr>
    <td align="center"><b>Factory</b>: issues in, merged fixes out</td>
    <td align="center"><b>Agents</b>: sign-in, billing, rules</td>
  </tr>
</table>

## Supported agents

Claude Code and Codex run natively through their own CLIs. Every other
agent speaks the [Agent Client Protocol (ACP)](https://agentclientprotocol.com)
and is started with its maker's official command.

| Agent | Maker | Runs on its own in workflows and factories |
|---|---|---|
| Claude Code | Anthropic | ✅ |
| Codex | OpenAI | ✅ |
| GitHub Copilot CLI | GitHub | ✅ |
| Cursor CLI | Anysphere | ✅ |
| Kiro | AWS | ✅ (Linux) |
| Devin CLI | Cognition | ✅ |
| Auggie | Augment Code | ✅ |
| Qoder CLI | Qoder | ✅ |
| Antigravity | Google | With an API key or enterprise account; otherwise only when you drive it |
| Grok Build | xAI | With an API key; otherwise only when you drive it |
| Qwen Code | Alibaba | With an API key; otherwise only when you drive it |
| Kimi Code | Moonshot AI | With an API key; otherwise only when you drive it |
| Mistral Vibe | Mistral AI | With an API key; otherwise only when you drive it |
| OpenCode, Goose, Cline, Hermes Agent, OpenClaw | Open source | ✅ on your own API keys |
| Claude Code (API key), Codex (API key) | ACP adapters | ✅ API keys only |

Each agent's maker decides what its plan allows, so Sochen Board follows
their terms: some agents may only run while you drive them. Each agent's
card in the app says how it is billed and what it may do. See
[Which agents can run on their own](docs/guide/agent-use.md), and
[Sign in to your agents](docs/guide/agents.md) for each one's sign-in
command.

## Quick start

1. **Install Sochen Board.** Download the Windows installer (or portable
   zip), or the Linux AppImage, `.deb` or `.rpm` (x64 and arm64), from the
   [releases page](https://github.com/sochen-dev/sochen-board/releases).
   See [Install](docs/guide/install.md) for checksums and unsigned-build
   warnings. You need [Git](https://git-scm.com/downloads) too: every
   task runs in its own git worktree, branched from a repo with at least
   one commit.
2. **Install and sign in to at least one agent** in a terminal, for
   example `claude` or `codex login`. Sochen Board uses that login as it is.
3. **Open Sochen Board.** The first-run setup finds your agents, adds a
   repo and starts your first task.
4. **Press `Ctrl N`**, say what to change, pick an agent, and watch it
   work. Answer its questions in **Needs you** and merge when it's green.

Then read [Your first task](docs/guide/first-task.md) and
[Approvals and passkeys](docs/guide/approvals.md).

### Telling it how to test your repo

The test gate finds your test command on its own: the `package.json`
test script (with npm, pnpm, yarn or bun, from your lockfile), then
`cargo test`, `go test ./...` or `python3 -m pytest -q` (`python` or
`py` when that is the one on your `PATH`). To choose it
yourself, and the dev server **Run** starts, add a `.sochen.json`:

```json
{ "test": "pnpm test", "run": "pnpm dev --port $PORT" }
```

## Build from source

You need Node.js 22.13 or later and Git. pnpm comes through Corepack.
Context help's server is Rust: build it with `cargo build --release`
([rustup](https://rustup.rs)) and `pnpm dev` picks it up; without it the
app runs with context help unavailable.

```bash
git clone https://github.com/sochen-dev/sochen-board.git
cd sochen-board
corepack enable
pnpm install
pnpm dev
```

```bash
pnpm test                              # every package's tests (no network, no keys, no real agents)
cargo test                             # pagefault-server's tests
node apps/desktop/scripts/pagefault.mjs   # stage that build for the installers (docs/guide/context-help.md)
pnpm --filter desktop dist:linux       # AppImage, .deb, .rpm into apps/desktop/release (dist:win on Windows)
node apps/desktop/scripts/demo.mjs     # try the app on invented repos with stand-in agents
```

On GNOME, tray icons need the AppIndicator extension. `Ctrl Shift Space`
opens the popup from anywhere.

## Privacy

Sochen Board collects **no telemetry, no analytics and no usage IDs**,
has no crash reporter, and has no account to sign in to.

- **What it sends:** requests to services you connected (with your
  token, when you use them); encrypted updates to your team's relay, if
  you join a team; and the update check, which is on by default (once
  a day, a request to GitHub for this project's releases, no ID) and
  which you can turn off in Settings.
- **What it listens on:** only `127.0.0.1`, each listener with its own
  per-run secret.
- **Your keys:** each agent gets only its own sign-in and key variables;
  every other vendor's key is removed before it starts. Claude Code and
  Codex get no API key, so a key left in your shell can't quietly move you
  to pay-per-token billing.
- **Where your data lives:** settings, the local store and task worktrees
  stay on your computer. Integration tokens and team keys are encrypted
  with your system keyring ([Teams](docs/guide/teams.md) covers Linux
  without one).

[The privacy page](docs/guide/privacy.md) lists everything that leaves
your computer, and when.

## How it fits together

```
apps/desktop      Electron tray app: main process + React pages
apps/sync         the team relay (ciphertext only), for teams to run themselves
packages/engine   agent drivers, the test gate, worktrees, ports, the agent registry
packages/store    the local store: an append-only event log on Node's SQLite
packages/orchestrator   durable workflow runs and factories
packages/integrations   GitHub, Linear, Sentry, PostHog, HubSpot, Slack
packages/context  context help: runs the local pagefault server, fails open
crates/pagefault  pagefault-server, the local compaction server (Rust)
```

[AGENTS.md](AGENTS.md) has the conventions and the rules that keep it
trustworthy.

## Documentation

- [Install](docs/guide/install.md) · [Sign in to your agents](docs/guide/agents.md) · [Which agents can run on their own](docs/guide/agent-use.md)
- [Your first task](docs/guide/first-task.md) · [Approvals and passkeys](docs/guide/approvals.md)
- [Workflows](docs/guide/workflows.md) · [Factories](docs/guide/factories.md) · [Integrations](docs/guide/integrations.md)
- [Teams](docs/guide/teams.md) ([threat model](docs/teams.md)) · [Context help](docs/guide/context-help.md) · [Browser](docs/guide/browser.md)
- [Privacy](docs/guide/privacy.md) · [Troubleshooting](docs/guide/troubleshooting.md)

## Contributing

Contributions are welcome: bug reports, new agents, docs and code. Start
with [CONTRIBUTING.md](CONTRIBUTING.md). Adding an agent is one registry
entry, a guide section and a test.

## Support the project

If Sochen Board saves you time:

- ⭐ **[Star the repo](https://github.com/sochen-dev/sochen-board)**. It
  is the simplest way to help others find it.
- 🐛 [Open an issue](https://github.com/sochen-dev/sochen-board/issues)
  for a bug or an agent you want supported.
- 📣 Share it with someone who runs more than one coding agent.

[![Star History Chart](https://api.star-history.com/svg?repos=sochen-dev/sochen-board&type=Date)](https://star-history.com/#sochen-dev/sochen-board&Date)

## License

[Apache-2.0](LICENSE). See [NOTICE](NOTICE).

The installed app carries `LICENSE`, `NOTICE` and `THIRD-PARTY-NOTICES.txt`
(the licences of the packages and fonts it includes, written by
`apps/desktop/scripts/notices.mjs` at every build) next to its program;
**Settings → Version → Open source licences** opens the last one.

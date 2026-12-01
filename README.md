# Sochen Board

An agent development environment for Windows and Linux. Run many coding
agents at once on your own subscriptions, approve what they ask from one
place, and let the next prompt go out only when the repo's own tests pass.
It lives in your tray.

> Early days: this is the first public cut. Expect rough edges.

**[The guide](docs/guide/README.md)** covers installing, signing in to
your agents, a first task, approvals, workflows, factories,
integrations, teams, privacy and troubleshooting.

## What it does

- **A timeline of your agents.** The window opens on today: one row per
  live task under its agent, each turn drawn from the local store's
  events, what needs you pinned on top, and nothing after "now" except
  the steps you queued. Click a task for its workspace: the thread, the
  diff of its worktree (comment on a line and the agent gets it), its dev
  server's output and a preview. `Ctrl K` switches tasks and says where
  you left off; `Ctrl Tab` goes back to the last one.
- **Many agents, one board.** Claude Code and Codex run natively, through
  the CLIs you already have. Any agent that speaks
  [ACP](https://agentclientprotocol.com) (OpenCode, Goose,
  Qwen Code, Kimi Code, GitHub Copilot CLI, Kiro, Devin CLI, Grok Build,
  Auggie, Qoder CLI, and others) works too.
- **Approvals in one place.** When an agent asks to edit a file or run a
  command, answer from Needs you (J, K, A, D, R), the tray, the pill or
  the notification: Approve, Deny, or type a reply. Only "your move"
  interrupts; finished work waits in the tray's digest, with quiet hours
  and per-project mute in settings.
- **A passkey for risky actions.** Merging (and approving a workflow step
  that merges) asks for Windows Hello or a security key. The app checks
  the signature itself before anything happens, and keeps only the key's
  public half. Where there is no authenticator at all, it asks you to
  type the task's name instead, and says plainly that this only stops a
  stray click.
- **A test gate.** Give a task its next steps. After every turn, Sochen
  Board runs the repo's own tests itself, outside the agent's sandbox, and
  sends the next prompt only on green: exit code 0 and at least one test
  that actually ran. Red or unclear holds the queue and says why.
- **A worktree per task.** Several agents can work on one repo at once.
  When a task is done and green, Merge brings it in as one commit, or
  Discard throws it away.
- **Ports per task.** Every task gets its own block of ten ports from
  4100 up (`PORT` and `SOCHEN_PORTS`), and Run starts its dev server.
- **Workflows that outlast the app.** Put a workflow in
  `.sochen/workflows/` (implement, test, have a second agent review, ask
  you, merge) and start it from the panel. A run survives the app
  closing, a crash or a reboot, and carries on when Sochen Board next
  starts. It checkpoints every agent turn, nudges an agent that goes
  quiet, and does not redo a finished step. See
  [packages/orchestrator](packages/orchestrator/README.md).
- **Factories (optional).** A factory is a line of your workflows that
  takes issues labelled for it, new errors, scheduled jobs or work you
  add, runs each through the right workflow, asks you before every merge,
  and stops itself when too many of its merges get reverted or its tests
  keep going red. The Factory page (`Ctrl 9`) shows the line, the queue,
  its limits and what its merges came to. See Factories below.
- **Your issues in, word back out (optional).** Connect GitHub, Linear,
  Sentry, PostHog, HubSpot or Slack in Integrations. Start a task from an
  issue, an error (with its stack) or a ticket; let a workflow comment on
  the issue it fixed or post to Slack when it ends; get a Slack line when
  something needs you. See Integrations below.
- **Teams (optional).** See teammates' tasks next to yours, get warned
  when two live tasks touch the same files, and ask a teammate (or another
  agent here) for a review. Updates go through a small relay you run
  yourself, encrypted on your computer; each person's agents run only on
  their own computer and plan. See Teams below.
- **Context help for long sessions (optional).** If you have the local
  compaction server installed (`pagefault-server` or `pagefault` on
  `PATH`, or a path in Settings), see Context help below.

## Context help

An optional local server keeps the file views, command output and errors
a long agent session still needs when its history is compacted. Sochen
Board never downloads it; without it, nothing changes.

- **When it runs.** It starts with the first task that needs it, binds
  `127.0.0.1` with a fresh random port and token, and keeps one SQLite
  file under the app's data folder (`context/context.db`). Settings shows
  whether it is off, not found or running, and its version when the
  binary reports one.
- **What it gets.** Each task's finished tool calls: commands with their
  output and exit, file reads, edits, searches and errors.
- **Claude Code** compacts its own history as always. Its per-task
  settings file adds a `SessionStart` hook for source `compact`; the
  hook asks the app, and the server's summary is added as context right
  after Claude Code's own summary. No summary, no change.
- **Codex** (`codex exec --json`) and **ACP agents** have no supported way
  for another program to add to their compaction, so they get context
  help only at a handoff: when a fresh agent, of whatever kind, takes
  over a workflow step (a retry, or a resume with no earlier conversation
  to continue), its first prompt starts with what the last one left. An
  agent that continues its own conversation keeps the same context.
- **It does not outlive the app.** It runs under a small watchdog
  (`apps/desktop/main/context-watchdog.mjs`) whose stdin is a pipe from
  the app. Quitting stops it; if the app is killed, the pipe closes and
  the watchdog stops it. If it crashes, it is started again once after
  two seconds; a second crash leaves it off until the app restarts.
  The app also passes its own process id as `PAGEFAULT_PARENT_PID`, so
  a current server stops by itself within a couple of seconds of the app
  going; the watchdog covers older servers that ignore it. Settings shows
  the version a server reports for `--version`.

## Integrations

Integrations (under Agents and settings) connects the services you use,
each with a token you make there. The app talks to each one directly from
your computer; there is no server of ours in between.

- **Tokens** are encrypted with your system's keyring (DPAPI on Windows,
  GNOME Keyring or KWallet on Linux) in one file in the app's data folder,
  and used only by the app's main process. They are never written to
  settings or the local store, never shown to a window again after you
  paste them, and never logged. Where Linux has no keyring running,
  nothing is saved until you start one.
- **Hosts.** Each connection reaches only its own hosts, over https,
  without following redirects. Sentry and PostHog can point at your own
  server; changing that removes the token, so it is never sent somewhere
  it was not checked against.
- **What it sends** is on each card. Posts carry only the fields you
  tick; your prompts, agents' replies and test commands are off until you
  tick them, and a workflow file can ask for fewer fields, never more.
- **Never twice.** Every post has a key. If the app stops mid-post, it
  asks the service before trying again; a Slack webhook cannot be asked,
  so such a post is skipped and shown as maybe sent.

Workflows can be started from an issue (`from:` on an input) and post
when they end (`notify:`); see [packages/orchestrator](packages/orchestrator/README.md).
The connectors and the endpoints they use are in
[packages/integrations](packages/integrations/README.md).

## Factories

Put a `.sochen/factory.yaml` in a repo, or use Start a factory on the
Factory page, which writes one from a short form. The schema and an
example are in [packages/orchestrator](packages/orchestrator/README.md#factories).

- **Work in.** GitHub or Linear issues with a label you choose, Sentry's
  unresolved errors (through Integrations), a schedule in your local time,
  or work you add. Each item is claimed once and survives restarts; one
  already open in another task is skipped, and one you dismiss is never
  started again. Text from an issue or error reaches the agent as a
  report, not as instructions, fenced so it cannot break out, with
  comments only from the project's own people.
- **Stations.** Each item goes to the first workflow whose rule it
  matches (a label, where it came from, words in its title), with that
  station's agent and permission.
- **Limits.** Runs at once, attempts and time per day, quiet hours, and
  retries per item. Pause and resume on the Factory page.
- **A person merges.** Every station's workflow must ask you before it
  merges; the merge waits in Needs you with a passkey.
- **Judged by what happened.** Lead time, tests green the first time,
  attempts per merge, time waiting on you, merges later reverted, and
  files a person edited again soon after, from the local record and your
  repo's history; with Sentry and PostHog connected, new errors in the
  release and an insight before and after. Below three items a number
  says "not enough data". Nothing leaves your computer except those reads
  of your own services.
- **The stop rule.** When the share of reverted merges or red test runs
  over the last items reaches its limit, the factory pauses itself and
  says why.

## Teams

Make a team on the Team page with a relay's address, invite people with a
one-time code, and choose in Settings which repos teammates see (each is
off until you turn it on; the preview shows exactly what is sent).

- **What is shared:** for each task in a shared repo, its title, agent,
  status, your name, the files it touched, the test gate's result and its
  branch. Never prompts, replies, transcripts or code, unless you send one
  diff for a review or one prompt for a teammate to run.
- **The conflict radar** marks two live tasks, yours or a teammate's, that
  touched the same files, on both rows and in the workspace.
- **Reviews and runs** you ask of a teammate land in their Needs you and
  run on their computer, with their own agent and plan, only after they
  accept. What comes back is what they choose to send.
- **The relay** (`apps/sync`) stores and forwards ciphertext only. Run it
  anywhere your team can reach: `node apps/sync/src/main.mjs`, or its
  Dockerfile. See [apps/sync](apps/sync/README.md).

[docs/teams.md](docs/teams.md) has the details and the threat model: the
relay sees the team id, members' public keys, message sizes and timing;
it never sees a team key, a name, a task or a file.

## Install

Installers for Windows (setup or portable zip) and Linux (AppImage, .deb,
.rpm; x64 and arm64) are on the
[releases page](https://github.com/sochen-dev/sochen-board/releases),
with a `SHA256SUMS` file. See [Install](docs/guide/install.md) for each
format, unsigned-build warnings, updates and uninstalling.

## Install from source

You need Node.js 22.13 or later and Git. pnpm comes through Corepack.

```sh
git clone https://github.com/sochen-dev/sochen-board.git
cd sochen-board
corepack enable
pnpm install
pnpm dev                              # the tray app, from source
pnpm test                             # every package's tests
pnpm --filter desktop dist:win        # or dist:linux: installers into apps/desktop/release/
node apps/desktop/scripts/demo.mjs    # the app on invented work, with stand-in agents
```

Sochen Board runs the agents you already have, so install and sign in to
at least one of them first (for example `claude` or `codex`).

On GNOME, tray icons need the AppIndicator extension. `Ctrl+Shift+Space`
opens the panel everywhere.

### Configuring a repo

The test gate finds a repo's test command in this order:

1. `.sochen.json` with `{ "test": "…" }`;
2. else the `package.json` test script, run by the package manager its
   lockfile names (npm, pnpm, yarn or bun);
3. else `cargo test`, `go test ./...` or `python -m pytest -q`.

`.sochen.json` can also name the dev server Run starts:
`{ "test": "pnpm test", "run": "pnpm dev --port $PORT" }`.

## Your login stays yours

Sochen Board starts the agent CLIs you installed and signed in to,
unmodified, on your own account. It never reads, stores or forwards your
tokens.

Each agent it launches gets only its own key variables, as its entry in
the agent registry (`packages/engine/src/agents/registry.mjs`) names them;
every other vendor's key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
`GEMINI_API_KEY`, `MISTRAL_API_KEY` and the rest) is removed first. Claude
Code and Codex get none, so a key left in your shell cannot quietly move
you from your subscription to pay-per-token billing. Tools that run on your own keys (OpenCode, Goose, Cline, Hermes, OpenClaw) get your pay-per-use API keys, never another agent's sign-in token. The Claude Code and
Codex ACP adapters authenticate through SDKs whose terms do not cover
routing a personal subscription through another app, so they are listed
for API keys only and get only Anthropic's or OpenAI's key. The Codex
adapter keeps its own Codex folder (`~/.sochen/codex-acp`), where Codex
saves the key it signs in with until its next launch, so your own Codex
CLI keeps its ChatGPT sign-in. Both adapters are kept in the mode that
asks before edits (in Codex's read-only mode, commands that only read run
without asking). An agent with
a plan and an API-key mode (Antigravity, Qwen Code, Mistral Vibe, Grok
Build) gets its key only once it is signed in with it. An account
credential (Devin CLI's `WINDSURF_API_KEY`, Auggie's
`AUGMENT_SESSION_AUTH`, Qoder's `QODER_PERSONAL_ACCESS_TOKEN`) signs in
to your own account and spends its usage, so it reaches only its own
agent.

By default Claude Code starts with your own settings and `CLAUDE.md`. Turn
off **Use my Claude Code settings** to start it with only the repo's.

## No telemetry

Sochen Board collects no telemetry, no analytics and no usage IDs, and has
no account to sign in to.

- The app itself makes no outbound network connections, except to the
  services you connect in Integrations, from its main process, with your
  token, when you use them; if you make or join a team, to the relay
  whose address you gave, which gets only encrypted updates (see Teams);
  and, only if you turn it on, the update check below.
  The agents you launch talk to their own services, exactly as they do in
  your terminal.
  Picking an agent that runs through `npx` (such as the Claude Code and
  Codex ACP adapters) downloads that adapter from npm.
- It listens only on `127.0.0.1`: a permission relay on a random port that
  refuses any request without a per-run secret; the window's own pages, on
  another random port, served only to requests carrying a second per-run
  secret (passkeys need a `localhost` page, which a file is not); and,
  only if you turn on terminal sessions, a hook listener on another
  random port, found by Claude Code's hook command through an owner-only
  file in `~/.sochen` and answering only requests signed with a per-start
  secret. Context help, when installed, adds its server
  on another random port with its own per-start token. The windows themselves may load nothing but
  those pages and a task's own local dev server, for its preview.
- **The update check is yours to turn on.** The last step of the
  first-run setup asks whether to check for updates. Nothing is sent
  before you answer, and closing the question counts as no. Off, the
  updater is not even loaded. On (Settings, Check for updates), at most
  once a day it asks github.com for this project's release feed
  (`releases.atom`) and the newest release's `latest.yml` (Windows) or
  `latest-linux.yml`, with no ID, no cookies and a fixed user agent,
  `Sochen-Board-Updater`; GitHub sees your IP address, as with any
  download. Any other host is refused. A newer version downloads in the
  background from that release, is checked against the SHA-512 in that
  file (and, for a signed Windows build, against the publisher's
  signature), and installs when you quit or click Restart to update. Only
  the Windows installer and the AppImage update themselves; a .deb, .rpm
  or the portable zip is updated the way you installed it.
- Fonts and everything else the window shows ship inside the app; its
  pages may only load files from the app itself. The spellchecker is off,
  because Chromium would download its dictionaries.
- What it keeps stays on your computer: settings and the local store
  (`board.db`, SQLite: task names, prompts, replies and test outcomes, for
  the board and its search; where you were in each task; the public key
  of a passkey you registered) in the app's data folder, recordings of the
  sessions it ran under `~/.sochen/acp`, and task worktrees under your
  local data folder. Workflow runs also keep a checkpoint of each agent
  turn in your repo, as hidden refs under `refs/sochen/checkpoints/`
  that no branch or log shows. Integration tokens are in
  `integrations.secrets.json` in the app's data folder, encrypted. A
  downloaded update waits in `sochen-board-updater` under your cache
  folder (`~/.cache` on Linux, `%LOCALAPPDATA%` on Windows) until it is
  installed.

## Repository layout

- `packages/engine`: the session core. Agent drivers, the test gate,
  worktrees, ports, the journal.
- `packages/store`: the local store, an append-only event log on Node's
  built-in SQLite, with tasks, "needs you" and full-text search derived
  from it.
- `packages/orchestrator`: durable workflow runs on the store, with
  their YAML schema.
- `packages/integrations`: connectors for GitHub, Linear, Sentry,
  PostHog, HubSpot and Slack, and posts that are never sent twice.
- `packages/context`: optional context help. Runs a local compaction
  server you install yourself on `127.0.0.1`, and falls back to the
  agent's own compaction whenever it is missing or fails.
- `apps/desktop`: the Electron tray app and its React pages.
- `apps/sync`: the team relay, for teams to run themselves.

See [AGENTS.md](AGENTS.md) for how to work on it.

## License

[Apache-2.0](LICENSE). See [NOTICE](NOTICE).

# Sochen Board

An agent development environment for Windows and Linux. Run many coding
agents at once on your own subscriptions, approve what they ask from one
place, and let the next prompt go out only when the repo's own tests pass.
It lives in your tray.

> Early days: this is the first public cut. Expect rough edges.

## What it does

- **Many agents, one board.** Claude Code and Codex run natively, through
  the CLIs you already have. Any agent that speaks
  [ACP](https://agentclientprotocol.com) (OpenCode, Goose,
  Qwen Code, Kimi CLI, GitHub Copilot CLI, Kiro, and others) works too.
- **Approvals in one place.** When an agent asks to edit a file or run a
  command, answer from the tray panel or the notification: Approve, Deny,
  or type a reply.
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

It removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`
and `CODEX_API_KEY` from the environment of every agent it launches, so a
key left in your shell cannot quietly move you from your subscription to
pay-per-token billing (see `packages/engine/src/agent-bin.mjs`). The Claude
Code and Codex ACP adapters authenticate through SDKs whose terms do not
cover routing a personal subscription through another app, so they are
listed for API keys only.

By default Claude Code starts with your own settings and `CLAUDE.md`. Turn
off **Use my Claude Code settings** to start it with only the repo's.

## No telemetry

Sochen Board collects no telemetry, no analytics and no usage IDs, and has
no account to sign in to.

- The app itself makes no outbound network connections. The agents you
  launch talk to their own services, exactly as they do in your terminal.
  Picking an agent that runs through `npx` (such as the Claude Code and
  Codex ACP adapters) downloads that adapter from npm.
- It listens only on `127.0.0.1`: a permission relay on a random port that
  refuses any request without a per-run secret, and, only if you turn on
  terminal sessions, a hook listener on port 47821 that needs its own token.
- Fonts and everything else the window shows ship inside the app; its
  pages may only load files from the app itself. The spellchecker is off,
  because Chromium would download its dictionaries.
- What it keeps stays on your computer: settings and the local store
  (`board.db`, SQLite: task names, prompts, replies and test outcomes, for
  the board and its search) in the app's data folder, recordings of the
  sessions it ran under `~/.sochen/acp`, and task worktrees under your
  local data folder. Workflow runs also keep a checkpoint of each agent
  turn in your repo, as hidden refs under `refs/sochen/checkpoints/`
  that no branch or log shows.

## Repository layout

- `packages/engine`: the session core. Agent drivers, the test gate,
  worktrees, ports, the journal.
- `packages/store`: the local store, an append-only event log on Node's
  built-in SQLite, with tasks, "needs you" and full-text search derived
  from it.
- `packages/orchestrator`: durable workflow runs on the store, with
  their YAML schema.
- `packages/context`: optional context help. Runs a local compaction
  server you install yourself on `127.0.0.1`, and falls back to the
  agent's own compaction whenever it is missing or fails.
- `apps/desktop`: the Electron tray app and its React pages.

See [AGENTS.md](AGENTS.md) for how to work on it.

## License

[Apache-2.0](LICENSE). See [NOTICE](NOTICE).

# Working on Sochen Board

These are the conventions for anyone changing this repo, person or coding
agent. Read them before your first change.

## Layout

- `packages/engine` (`@sochen/engine`): the session core, plain Node ESM
  (`.mjs`) with hand-written `.d.mts` types next to the modules that need
  them. Drivers live in `src/drivers/`, one per transport. Every agent
  the app offers is one entry in `src/agents/registry.mjs`.
- `packages/store` (`@sochen/store`): the local store on `node:sqlite`.
  Schema changes are new files in `migrations/` (`NNNN_name.sql`); never
  edit a migration that has shipped.
- `packages/orchestrator` (`@sochen/orchestrator`): durable workflow runs
  on the store. Every state change and the side effects it implies are
  written in one transaction (the `outbox`); time comes from an injectable
  clock. Its README is the public schema of `.sochen/workflows/*.yaml`
  and `.sochen/factory.yaml`. Factories (`factory.mjs`, read by
  `factory-schema.mjs`) claim intake in the store and start runs with a
  request id per item and try; `measure.mjs` judges merges from the record
  and git history, never from an agent's reply.
- `packages/integrations` (`@sochen/integrations`): one connector per
  service (`src/connectors/`), all through `src/http.mjs` (allowlisted
  hosts, timeouts, rate-limit waits, token redaction) on Node's own
  `fetch`, no vendor SDKs. CI providers live in `src/ci/` (one module
  each, `github-actions.mjs` first, behind `CI_PROVIDERS`), with the
  provider-neutral states, pipelines, watcher and failure logs beside
  them. Posts go through `Deliveries` so a retry never
  posts twice. Each connector cites the API docs it follows; tests use the
  fake server in `test/fake-service.mjs`, never a real service.
- `packages/context` (`@sochen/context`): runs the local compaction
  server as a child process (`127.0.0.1`, random port and token, SQLite
  under the app's data folder) and fails open: every call resolves to
  `{ available: false, reason }` when it cannot help, and never throws.
  It never downloads the binary: the app ships its own (`crates/pagefault`),
  found by `findBinary` in `src/binary.mjs`. The session core feeds it through
  `packages/engine/src/context-link.mjs` (duck-typed, so the engine does
  not depend on it); the desktop starts it lazily in
  `apps/desktop/main/context-help.mjs`, under `context-watchdog.mjs`.
- `apps/desktop` (`@sochen/desktop`): the Electron main process
  (`main/`), the preload bridge (`preload.cjs`) and the React pages
  (`renderer/`, built with Vite). Logic lives in `main/` as small modules
  with tests (`needs.mjs`, `timeline.mjs`, `left-off.mjs`, `ui-state.mjs`,
  `notify-policy.mjs`, `passkey.mjs`, `serve.mjs`, `agents-info.mjs`,
  `context-help.mjs`, `integrations.mjs`, `secrets.mjs`, `factories.mjs`,
  `ci.mjs` (a task's pushes, their CI through `@sochen/integrations`'s
  `src/ci/`, the CI gate before merges, and a failing log to the agent
  on the person's click),
  `me.mjs`, `updates.mjs`, `autostart.mjs` (start at login: an XDG
  autostart entry on Linux), `effects.mjs` (Slack, the tray and the team
  list on their own change signal, never on the windows' push),
  `throttle.mjs`, `slices.mjs` (the state in versioned slices: each
  window subscribes to the slices it draws and is sent only those that
  changed), `thread-feed.mjs` (a task's thread as an append-only log
  with sequence numbers; the page applies it with `shared/thread-ops.mjs`
  and reads the thread whole again on a gap));
  `index.mjs` wires them to Electron, and the pages only render what it
  sends. Teams live in `team.mjs` (membership, the mailbox loop,
  requests), `team-crypto.mjs` (node:crypto only; v2 is hybrid
  post-quantum, ML-KEM-768 + X25519 and ML-DSA-65 + Ed25519, see the
  Post-quantum section of `docs/teams.md`), `team-vault.mjs`
  (safeStorage), `team-share.mjs` (what a teammate sees), `conflicts.mjs`
  (the radar), `team-board.mjs` (Needs you, notifications, prompts) and
  `handoff.mjs` (what a handoff carries, and the prompt it starts with).
  The inbox is `inbox.mjs` (who may make an agent act, delivery between
  turns, events in the store) and `inbox-mcp.mjs` (its tools for launched
  agents: MCP over HTTP on 127.0.0.1, a token per task). Slack @mentions are
  `slack-socket.mjs` (the Socket Mode listener, one per Slack app),
  `slack-mentions.mjs` (offers to start a task, the owner's link) and
  `slack-status.mjs` (one edited status line per bound task, fixed fields);
  a mention reaches a task only through `inbox.mjs` `receiveSlack`. The icon is drawn from `main/mark.mjs`; `pnpm --filter desktop
  icons` writes every icon file from it.

- `crates/pagefault` (Rust, the root `Cargo.toml` workspace with a
  committed `Cargo.lock`): `pagefault-server`, the context server the app
  ships. Loopback only, a bearer token on every `/v1` call, one SQLite
  file, no outbound connections. Its HTTP API is what
  `packages/context/src/client.mjs` calls; change both together, and
  `packages/context/test/real-server.test.mjs` runs the two against each
  other. Releases build it per installer arch and stage it with
  `apps/desktop/scripts/pagefault.mjs` (binary plus
  `THIRD-PARTY-NOTICES.txt`, from `scripts/pagefault-notices.mjs`).

- `apps/sync` (`@sochen/sync`): the team relay (node:http, node:sqlite),
  run by teams themselves. It stores and forwards ciphertext only;
  `src/protocol.mjs` is the request signature both sides share. See
  `docs/teams.md` for the threat model.

## Commands

```sh
pnpm install
pnpm test                       # every package: node --test, no network, no keys, no real agents
pnpm --filter engine test
pnpm --filter store test
pnpm --filter orchestrator test
pnpm --filter context test
pnpm --filter integrations test
pnpm --filter sync test
cargo test                      # crates/pagefault (cargo clippy --all-targets -- -D warnings too)
cargo build --release           # target/release/pagefault-server, which the context tests and pnpm dev use
pnpm --filter desktop build     # the renderer into apps/desktop/dist/renderer, with THIRD-PARTY-NOTICES.txt
pnpm --filter desktop typecheck
pnpm dev                        # the tray app from source
pnpm --filter desktop dist:linux     # AppImage, .deb, .rpm into apps/desktop/release (dist:win on Windows); stage pagefault first (scripts/pagefault.mjs)
node apps/desktop/scripts/demo.mjs   # the app on invented repos, with stand-in agents
pnpm agents:check               # agents whose terms are due a re-read; presets against the ACP registry
pnpm docs:agents                # the guide's policy table, from the agent registry
pnpm agents:refresh             # refresh the ACP registry snapshot (fetches it; contributors only)
```

Node 22.13 or later; the desktop's tests need Node 24.7 or later
(ML-KEM and ML-DSA in node:crypto; the app itself runs on Electron's
Node). Use the pnpm version pinned in `package.json`
(`corepack enable` picks it up).

## Rules that keep it trustworthy

- **No telemetry.** No analytics, usage IDs or crash reporters. The app
  makes no outbound connections of its own; anything that would add one
  needs an issue and an explicit decision first. There are two
  exceptions. Integrations: the main process calls the services the
  person connected, with their token, through `@sochen/integrations`;
  integration tokens are kept with `safeStorage` in `secrets.mjs`, never
  in settings, the store, a window or a log. And the update check
  (`main/updates.mjs`): on by default, off for anyone who said no, and
  only after the first-run notice has been shown; at most once a day,
  only to GitHub Releases, with no ID; electron-updater is not even
  loaded while it is off, and its session drops every header but a few
  plain ones and refuses every other host.
- **Never touch anyone's login.** Agents run as the user's own,
  unmodified CLIs. Never read, store or forward their tokens. A launched
  agent gets only its own key variables (`apiKeyEnv` in API-key mode,
  `loginEnv` always, from its registry entry); every other known vendor
  key is removed (`launchEnv` in `packages/engine/src/agent-bin.mjs`), and
  Claude Code and Codex get no API key at all. Every new spawn of an agent
  goes through it. Launches that copy another CLI's login, and community
  adapters, are refused (`launchRefusal` in `agents/official.mjs`).
- **Show what runs before a merge.** An agent's change can include code
  that runs later as the person: git hooks, package.json scripts, the
  repo's test commands (`.sochen.json`), Makefiles, CI workflows. The
  person's own hooks still run on Merge, and the test gate runs the
  repo's commands, so the merge confirmation lists every such file
  (`mergeFlags` in `main/handoff.mjs`, from the worktree's whole diff)
  before the passkey. A new kind of file that runs code goes in
  `pathReasons` there, with a test.
- **The test command is a trust boundary.** `verify.mjs` runs the repo's
  test command after every turn, outside any sandbox, and an agent can
  edit where it comes from (`.sochen.json`, the package.json scripts). It
  runs only a command the person approved for that repo
  (`test-trust.mjs` in the engine; the answer is kept by
  `main/test-trust.mjs` in the app's data folder, keyed by the repo's own
  path, never by the worktree), and asks again when the resolved command,
  the script behind it or its folder changes. Until then the verdict is
  `unapproved`: not green, not red, and the queue holds. Anything new that
  runs the repo's test command passes `repo` and `trust` to `verifyRepo`.
- **Never run a repo's hooks from an agent's worktree on the person's
  behalf.** A worktree is the agent's, and a hook in it (`.husky/`, any
  `core.hooksPath` in the tree) is code it could have rewritten. Git
  commands the app runs there for the person (the commit before a push,
  the push) use `noHooks()` in `packages/engine/src/worktree.mjs` and
  `--no-verify`; what a hook did that must still happen (Git LFS uploads)
  is done by the person's own program, never a script from the repo.
- **Respect each agent's rules on automation.** `agent-policy.mjs` in the
  engine, from each registry entry's `policy`, says which agents may run on their own and which only when the
  person drives them; every launch says who starts it (`by`), and the
  fleet, the orchestrator and the workflow and factory readers refuse an
  interactive agent for anything but the person.
- **Local by default.** Pages talk to the main process over IPC. Any
  listener binds to `127.0.0.1` and refuses requests without its token.
- **Green means green.** The queue moves only on a test run with exit code
  0 and at least one test that ran. Unclear is never green. A change to
  `test-run.mjs`, `outcome.mjs` or `verify.mjs` comes with a test for the
  false positive it guards against.
- **Read-only against other tools' files.** Sochen Board never writes into
  another tool's directories, with one exception the user approves first:
  the Claude Code hooks, backed up before any change, written atomically
  with the file's own mode. Those hooks are commands
  (`main/sochen-claude-hook.mjs`, shipped unpacked) that find the app
  through an owner-only file in `~/.sochen` and stay silent when it is
  not running; never a fixed port or a secret in another tool's settings.
  Its own state lives in the app's data folder and `~/.sochen`.
- **Synthetic fixtures only.** Transcripts hold private material. Tests,
  screenshots and demos use invented sessions, never real ones
  (`apps/desktop/scripts/demo/` has stand-in agents for that).
- **Risky means a passkey.** Anything that changes more than an agent's
  own worktree (a merge, a workflow approval that merges) goes through
  `riskyPurpose` and `passkeys.confirm` in `main/index.mjs`, checked in
  the main process. Never offer it as a one-click button on a
  notification, the tray or the pill. Which proofs count follows the
  state in the main process, never the page: with a key registered, only
  an assertion from it; adding another key takes an assertion first
  (`beginAdd`/`add`).
- **Teams share only what `team-share.mjs` builds.** It copies named
  fields, never a filtered session; a change to what is shared updates
  the preview, `docs/teams.md` and `test/team-share.test.mjs` together.
  A teammate's request never runs anything until its person accepts it in
  Needs you, and never from a notification, the tray or a timeline row.
  Anything meant for one teammate goes through `send(body, { to })`, which
  seals it to their own key; the team key carries only broadcasts. A
  task's title is shared only when the person named it.
  Team secrets go only in the safeStorage vault, never the store.
  A post-quantum team (`version: 2`) sends and takes only v2: never add
  a path that sends or accepts `m1`/`w1`/`d1` there, and
  `test/team-versions.test.mjs` runs the released v0.1.0 team code
  (`test/v0.1.0/`) against today's for anything that changes the wire.
  A handoff carries only the parts the person ticked in its preview
  (`buildHandoff` in `handoff.mjs`), and starts nothing until its person
  accepts it in Needs you with a repo, an agent and the first prompt in
  view; that start is the person's (`by: "person"`).
- **Messages never make an agent act on someone else's say.** `inbox.mjs`
  decides, never the sender: a message to a task from another agent or
  a teammate waits for the person's Deliver (the person may let their own
  agents through, per task; never a teammate's), an agent that runs only
  when the person drives it takes no message from any agent (a
  teammate's own message reaches it only by the person's Deliver click,
  recorded on the message, which counts as the person driving it,
  `by: "person"`), and nothing
  an agent writes leaves the computer until the person chooses Send. A
  message reaches an agent only between turns, as its next prompt, and
  anyone's words but the person's are fenced as theirs. These are
  answered in the main window only (`act` checks which window asks).
  An agent writes only as itself: the inbox's MCP token is per task.
- **The event log is append-only.** Write state as events through the
  store; derive views from them.

## Adding an agent

Adding an agent = one registry entry + snapshot match + guide section +
test. The entry goes in `packages/engine/src/agents/registry.mjs`: its
maker's launch, install and sign-in commands with their docs, its policy
on a plan and with an API key, its own key variables, how its sign-in is
detected, and the terms pages read, with the date. Its launch must match
its entry in the official ACP registry snapshot
(`agents/acp-registry.snapshot.json`, refreshed with
`pnpm agents:refresh`), or go in `OFFICIAL_ALLOWLIST` in
`agents/official.mjs` with the reason and the maker's page. Then add its
section to `docs/guide/agents.md`, run `pnpm docs:agents` for the policy
table, and extend the tests. `pnpm agents:check` lists terms not read in
the last 90 days.

## Tests

- `node --test`, with fakes (`packages/engine/test/fake-*.mjs`) standing in
  for agents. Tests make temp directories with `mkdtemp` and never depend
  on the network, API keys or an installed agent.
- Every behaviour change comes with a test. Keep tests passing on both
  Linux and Windows: no shell-specific quoting, no hard-coded `/`.

## Style

- Match what's around you. Comments say why, not what. Names are plain
  words. Functions are small enough to test.
- Spawn processes with an argument array and no shell, unless the line is
  the repo's own command (tests, dev server).
- Commits are conventional-ish (`feat:`, `fix:`, `docs:`, `test:`,
  `chore:`) with a body that says what changed and why.
- Docs change in the same PR as the behaviour they describe.

## License

Apache-2.0. By contributing you agree your contribution is licensed the
same way.

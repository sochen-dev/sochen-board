# Context help

Off until you turn it on. In long agent sessions, a local compaction
server keeps the file views, command output and errors the next steps
need when the agent's history is compacted, and passes them to a fresh
agent that takes over a workflow step. With it off, nothing changes:
agents compact the way they always do.

## Turn it on

**Agents and settings → Settings → Context help**, tick the box. The
server is `pagefault-server`, and it ships with Sochen Board: the
installers for Windows and Linux carry it next to the app, so there is
nothing else to install or download.

The row shows *Off*, *On; starts when a task needs it*, *Running* with
the version it reported for `--version` (and *built in* for the app's own
copy), or why it is off. A copy found anywhere else shows its full path.

Upgrading from a version without the switch: if you had named a server
path in settings, context help starts out on; otherwise it starts off.

## How it works

- It starts with the first task that needs it, never before, on
  `127.0.0.1` with a fresh random port and token for each start. It
  refuses any request without that token, refuses to listen on anything
  but a loopback address, and makes no outbound connections.
- It gets each task's finished tool calls: commands with their output and
  exit code, file reads, edits, searches and errors. When the history is
  compacted, it keeps the steps the next ones most likely need, within a
  token budget, and writes a summary that names what it left out.
- It learns per repo: from every session that ends, which files, commands
  and errors tend to be needed together, and what the agent had to fetch
  again after a compaction. All of it is one SQLite file,
  `context/context.db` in the app's data folder, and stays there.
- **Claude Code:** after Claude Code compacts, the server's summary is added
  right after Claude Code's own.
- **Codex and ACP agents:** only at a handoff, when a fresh agent takes
  over a workflow step, its first prompt starts with what the last one left.
  That summary can hold what the earlier agent read (a web page, a log), so
  it is fenced as a record, not instructions, and your own prompt follows it.
- It stops when Sochen Board quits, or within seconds if the app is killed.
  If it crashes it is started again once; a second crash leaves it off
  until the app restarts. Turning context help off stops it at once.

Every call to it fails open: if it is off, missing, slow or gone, the
agent compacts on its own and the turn goes on.

## Another build

The path field in the same row runs a different `pagefault-server`
instead, for example one you built yourself. A path set there is used as
given: if it does not exist, context help says *not found* rather than
falling back to another copy. With the field empty the app uses its own
copy; only without one (running from source before a build) does it look
for `pagefault-server`, then `pagefault`, on your `PATH` (`.exe` on
Windows).

Check which version a binary is:

```sh
pagefault-server --version
```

## Build it from source

The server is the Rust crate in [`crates/pagefault`](../../crates/pagefault)
(Apache-2.0, like the rest of the repo). With a Rust toolchain
([rustup](https://rustup.rs)):

```sh
cargo test                 # its tests
cargo build --release      # target/release/pagefault-server
```

Running the app from source (`pnpm dev`) picks up
`target/release/pagefault-server`, or the debug build, by itself. To put
a build into installers you make locally, stage it before
electron-builder runs:

```sh
node apps/desktop/scripts/pagefault.mjs --os linux --arch x64
```

That copies the binary to `apps/desktop/dist/pagefault/linux-x64/` with
its `THIRD-PARTY-NOTICES.txt` (the licences of the Rust crates it is
built from), and the packaged app carries both in
`resources/pagefault/`. A packaged build without them stops with an
error. The release workflow builds one per installer: Linux x64 and
arm64 against glibc 2.28, and Windows x64.

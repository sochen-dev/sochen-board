# @sochen/context

Context help for long agent sessions. When an agent's history fills its
window, a local compaction server, `pagefault-server`, keeps the exact
file views, command output and errors the next steps are likely to need.
When it is off or not there, nothing changes: the agent compacts the way
it always does. The server is the Rust crate in
[`crates/pagefault`](../../crates/pagefault) and ships inside the app.

## Using it

```js
import { startContext } from "@sochen/context";

const ctx = await startContext({ binary: settings.contextServerPath, dataDir: app.getPath("userData") });
const s = await ctx.startSession({ repo: "acme/widgets", root: worktree });
if (s.available) await ctx.addEvents(s.sessionId, [{ tool: "bash", args: { command: "npm test" }, output, isError: true }]);
const c = s.available ? await ctx.compact(s.sessionId, { keepRecentTokens: 20000, budgetTokens: 6000 }) : s;
const summary = c.available ? c.summary : await agentsOwnCompaction();
// …recall(id, query), check(id, command), endSession(id, { resolved })
await ctx.close();
```

Every call resolves to `{ available: true, … }` or
`{ available: false, reason }`. None of them throws.

## How it runs

- **Never downloaded.** `findBinary` takes, in order: the path in
  settings, used as given (one that does not exist means "not available";
  nothing else is searched instead); the app's own copy,
  `<resources>/pagefault/pagefault-server` in the packaged app; from
  source, cargo's `target/release/` then `target/debug/` build in this
  checkout; then `pagefault-server` (then `pagefault`) on `PATH`. `.exe`
  on Windows.
- **Local only.** The server binds `127.0.0.1` on a free port picked at
  start, and refuses any request without a token made fresh from
  `node:crypto` for each start. The token goes in its environment, never
  on its command line. The server itself refuses to start without a token
  or on an address that is not loopback.
- **One file.** Its memory is SQLite at `<data folder>/context/context.db`.
  The server makes no outbound connections, and it gets only the
  environment it needs to run: no keys or tokens from the app's.
- **Fails open.** A missing binary, a crash at start, no `/healthz` within
  15 s, an error or a timeout on a call, or a server that exits later: each
  turns into `{ available: false, reason }`. A start that exits early (a
  lost race for its port) is retried on a new port, up to 3 times.
- `close()` stops the server, and an app exit takes it down too; it is
  also told the app's process id and stops by itself once that is gone.

## Tests

```sh
pnpm --filter context test
```

Most tests run against a fake server (`test/fake-server.mjs`, a real child
process) and need no Rust toolchain. `test/real-server.test.mjs` runs a
whole compaction round trip, and a restart, against the real
`pagefault-server` when there is a build in `target/` (`cargo build
--release` at the repo root); without one it is skipped. CI builds it
first.

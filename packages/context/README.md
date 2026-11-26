# @sochen/context

Optional context help for long agent sessions. When an agent's history
fills its window, a local compaction server keeps the exact file views,
command output and errors the next steps are likely to need, and pages
the rest back in on request. When the server is not there, nothing
changes: the agent compacts the way it always does.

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

- **Never downloaded.** The binary is the path in settings, or
  `pagefault-server` (then `pagefault`) on `PATH`; `.exe` on Windows. A
  path set in settings that does not exist means "not available"; PATH is
  not searched instead.
- **Local only.** The server binds `127.0.0.1` on a free port picked at
  start, and refuses any request without a token made fresh from
  `node:crypto` for each start. The token goes in its environment, never
  on its command line.
- **One file.** Its memory is SQLite at `<data folder>/context/context.db`.
  In this mode the server makes no outbound connections, and it gets only
  the environment it needs to run: no keys or tokens from the app's.
- **Fails open.** A missing binary, a crash at start, no `/healthz` within
  15 s, an error or a timeout on a call, or a server that exits later: each
  turns into `{ available: false, reason }`. A start that exits early (a
  lost race for its port) is retried on a new port, up to 3 times.
- `close()` stops the server, and an app exit takes it down too.

## Tests

```sh
pnpm --filter context test
```

The tests run against a fake server (`test/fake-server.mjs`, a real child
process) and need no Rust toolchain or real binary.

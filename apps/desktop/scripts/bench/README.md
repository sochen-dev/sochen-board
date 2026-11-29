# Benchmarks

How heavy and how quick Sochen Board is, measured the same way every time,
so a change can show what it bought. Everything runs on this computer against
invented data: no network, no real agent, nothing of yours.

```sh
pnpm --filter desktop bench                            # everything (about 10 minutes)
pnpm --filter desktop bench -- --profile old-laptop    # 2 cores, page CPU 4x slower
pnpm --filter desktop bench -- --only stream,idle0 --quick
pnpm --filter desktop bench -- --package               # also the installed size
```

Results go to `apps/desktop/bench-results/<time>-<profile>/` as `results.json`
and `results.md`. Linux only for now (memory and CPU come from `/proc`);
without a display it runs itself under `xvfb-run`. Run nothing else heavy
at the same time, and compare runs from the same machine.

## Scenarios

| name | what it does | what it reports |
| --- | --- | --- |
| `startup` | a new profile, then a start with the page cache dropped (when run as root), then four warm starts | time from the process starting to the timeline on screen, and to the main process's "ready" |
| `idle0` | the main window on the timeline, no tasks, left alone for 60 s | PSS and RSS summed over every app process, CPU % of one core, main event-loop delay, state pushes per second |
| `idle50x5` | 45 past tasks and 5 live ones whose agent has finished its turn | the same |
| `busy5` | 5 live tasks, each making a tool call every 2 s | the same |
| `stream` | one agent sending 200 messages a second for 60 s, its workspace open, a key typed into the reply box every 250 ms | dropped frames, long tasks, key-to-next-frame, state pushes (rate, gaps, size), main event-loop delay, CPU, peak memory |
| `history` | 2,000 past tasks in the store | start time, Ctrl K open and search, the Threads page, round trips of `state()`, `timeline()` and search |
| `workspace` | a task with a 20,000-line reply and a 5,000-line diff | time to show the thread (its last line on the page) and the diff (its rows laid out), DOM size, heap, frames while scrolling each |
| `store` | 20,000 events into a fresh store on the app's own runtime | appends per second (single, batched, renaming), read times, journal load |
| `size` | the built renderer | JS, CSS and fonts, raw and gzip; with `--package`, the unpacked app |

Memory counts every process under the Electron main process (renderers, GPU,
utility processes, zygotes, and helpers the app starts) and leaves out the
agent CLIs. PSS shares each shared page between the processes that map it, so
its sum is what the app costs the machine; the RSS sum counts shared pages
once per process and overstates it.

The agent is `fake-agent.mjs`, which speaks the same stream-json as the real
CLI; the data folder is made by `launch.mjs` the way `scripts/demo.mjs` makes
the demo's. Under xvfb there is no GPU, so drawing is in software; compare
numbers from the same setup.

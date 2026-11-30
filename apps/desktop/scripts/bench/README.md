# Benchmarks

How heavy and how quick Sochen Board is, measured the same way every time,
so a change can show what it bought. Everything runs on this computer against
invented data: no network, no real agent, nothing of yours.

```sh
pnpm --filter desktop bench                            # everything (about 10 minutes)
pnpm --filter desktop bench -- --profile old-laptop    # 2 cores, page CPU 4x slower
pnpm --filter desktop bench -- --only stream,idle0 --quick
pnpm --filter desktop bench -- --package               # also the installed size
pnpm --filter desktop bench -- --repeat 10 --runs 10   # figures to publish: median and range of 10 rounds
pnpm --filter desktop bench -- --only soak             # two hours of ordinary work: does memory keep growing?
```

The old-laptop profile is two cores and page CPU four times slower, plus,
when run as root: a memory ceiling of 1.5 GB for the app (a control
group; page cache counts, as on a 4 GB laptop), a 2 GB swap file when the
machine has no swap, and reads from the app's disk held to 60 MB/s and
150 a second, about an old laptop's hard disk (`limits.mjs`; `--memory`,
`--swap`, `--io`, `--iops`, `--no-limits`). What could not be set is
listed at the top of the results. Without root, or on another OS, run on
the slow machine itself.

Results go to `apps/desktop/bench-results/<time>-<profile>/` as `results.json`
and `results.md`. Linux only for now (memory and CPU come from `/proc`);
without a display it runs itself under `xvfb-run`. Run nothing else heavy
at the same time, and compare runs from the same machine.

## Scenarios

| name | what it does | what it reports |
| --- | --- | --- |
| `startup` | a new profile, then a start with the page cache dropped (when run as root), then four warm starts (`--runs N`) | from the process starting: first contentful paint, the first key the window takes (Ctrl K opens the switcher), the timeline drawn (secondary: "settled"), the main process's "ready"; median and range of the warm starts; the window's size |
| `idle0` | the main window on the timeline, no tasks, left alone for 60 s | PSS and RSS summed over every app process, CPU % of one core, main event-loop delay, state pushes per second |
| `idle50x5` | 45 past tasks and 5 live ones whose agent has finished its turn | the same |
| `busy5` | 5 live tasks, each making a tool call every 2 s | the same |
| `stream` | one agent sending 200 messages a second for 60 s, its workspace open, a key typed into the reply box every 250 ms | main-thread frames missed, the page's main-thread time (script, layout), how often the thread was drawn, long tasks, key-to-next-frame, state pushes (rate, gaps, size), main event-loop delay, CPU, peak memory |
| `history` | 2,000 past tasks in the store | start time, Ctrl K open and search, the Threads page, round trips of `state()`, `timeline()` and search |
| `workspace` | a task with a 20,000-line reply and a 5,000-line diff | time to show the thread (its last line on the page) and the diff (its rows laid out), DOM size, heap; frames while each is scrolled 200 px a frame from script (a stress test), and blank samples while the diff is scrolled by a mouse wheel gesture at 3,000 and 8,000 px/s |
| `store` | 20,000 events into a fresh store on the app's own runtime | appends per second (single, batched, renaming), read times, journal load |
| `size` | the built renderer | JS, CSS and fonts, raw and gzip, and the JS each page loads before it runs; with `--package`, the unpacked app |
| `soak` | only with `--only soak`: one agent streaming slowly into its open workspace, a turn every three minutes, two more making a tool call every 2 s, for `--soak-minutes` (120) | PSS every 30 s; after two minutes' warm-up, the slope of PSS (and per process kind) and of the main heap, in MB per hour |

"Frames missed" counts gaps between `requestAnimationFrame` callbacks: how
often the page's main thread got to a frame, not frames shown on screen.
Wheel scrolling and parts of drawing run off the main thread, so for
scrolling, the wheel test's blank samples (no row where the view is) are
the figure a person would see; for streaming, read it with key-to-frame
and long tasks. A frame with nothing to do costs little, so a page that
draws less often but on time misses few.

Memory counts every process under the Electron main process (renderers, GPU,
utility processes, zygotes, and helpers the app starts) and leaves out the
agent CLIs. PSS shares each shared page between the processes that map it, so
its sum is what the app costs the machine; the RSS sum counts shared pages
once per process and overstates it.

The agent is `fake-agent.mjs`, which speaks the same stream-json as the real
CLI; the data folder is made by `launch.mjs` the way `scripts/demo.mjs` makes
the demo's. Under xvfb there is no GPU, so drawing is in software; compare
numbers from the same setup. The window is 1440 × 900 on a 1920 × 1080
virtual screen (`--screen WxH` changes the screen); `--settings JSON`
gives the app settings for the run, e.g. `'{"hardwareAcceleration":false}'`.

`--repeat N` runs every chosen scenario N times, starting each round one
scenario later, and reports each figure's median with a list of ranges:
one run of a scenario is a sample, not a result.

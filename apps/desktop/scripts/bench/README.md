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
and `results.md`, labelled with the OS, the machine (the CI runner's name when
there is one) and the commit. It runs on Linux and on Windows; without a
display, Linux runs itself under `xvfb-run` and Windows needs no display
server. Run nothing else heavy at the same time, and compare runs from the
same machine.

## Windows

The same command, `pnpm --filter desktop bench`, from PowerShell or a shell.
Memory and CPU of the app's process tree come from one `powershell.exe` run
per sample (`Get-CimInstance` on `Win32_Process` and
`Win32_PerfRawData_PerfProc_Process`, in `procs-windows.mjs`). It needs no
package and no compiled helper, because every Windows has PowerShell 5.1; it
costs about a second of another process per sample, and nothing inside the
app. CPU is user plus kernel time in 100 ns units, as a percentage of one core.

**Windows has no PSS.** The memory columns are the **private working set**
(physical memory only that process uses; shared pages are left out
altogether, where PSS divides them) and the **working set** (shared pages
counted in every process, like RSS). They are named so in `results.json`
(`privateWorkingSetMB`, `workingSetMB`) and in every table, and a Windows
figure must never be called PSS or set against a Linux PSS number: compare a
Windows run with a Windows run.

Not on Windows, and said so in the results: the old-laptop limits
(`limits.mjs`: CPU pinning, memory ceiling, swap file, disk reads; the
renderer CPU throttle still applies, so run on a slow Windows machine
itself), the cold start with the page cache dropped (it is reported as "NOT
dropped"), and the installed size (`--package`).

The Windows reader is unit-tested on PowerShell output written by hand to
the documented shape (`test/bench-procs.test.mjs`), and nothing here has been
run on a Windows machine by its author: the first run on one is the test of
the PowerShell part.

## Before and after: `--compare`

```sh
pnpm --filter desktop bench -- --repeat 5 --runs 5 --out ../../before   # on the old build
pnpm --filter desktop bench -- --repeat 5 --runs 5 --out ../../after    # on the new one
pnpm --filter desktop bench -- --compare ../../before ../../after --out ../../compare
```

`--compare <dirA> <dirB>` (A before, B after; each a results folder) writes
`compare.md` and `compare.json`: for each metric the median and the range
(min to max, and how many values) of A and of B, the change in percent, and
whether the two ranges overlap. The values are those of every round, and the
warm starts of all rounds pooled, so five rounds of five starts give 25
values for a start-up figure.

- **Ranges overlap: "within noise".** The change is not reported as a gain and
  is never eligible for the release card, however big the difference of
  medians looks.
- Fewer than two rounds on a side: "too few rounds". One run is a sample, not
  a result. (Sizes, which a run does not change, are the exception.)
- Beyond noise in the wrong direction is "worse", and is counted on the card.
- The two runs must be from the same OS, and it warns when the CPU, the
  runner, the profile, the settings or the run length differ, or when there
  are fewer than 5 rounds.

Both runs must be made by the same harness. To measure an older tag, copy this
folder over the tag's own `apps/desktop/scripts/bench` (the workflow does);
a scenario that older app cannot run is reported as not finished and left out.

## The release card

```sh
pnpm --filter desktop release-card -- --linux linux/compare.json --windows windows/compare.json --version 0.2.0 --out card
```

Writes `card-dark` and `card-light`, each as `.html` (self-contained: the
app's own colours from `renderer/src/styles.css` and its Geist fonts are
embedded) and `.png`, and `card.json` with what is on it. Four to six tiles,
from the metrics that **improved beyond noise** in `compare.json` (never "within
noise", never one with fewer than two rounds, never a change under
`--min-change`, 5 % by default): those that did on both OSes first, then the
strongest on one OS, labelled with that OS and with what the other OS saw. A
tile shows the change, the before and after medians with units, the OS and
machine, and, for memory, the measure that OS has: PSS on Linux, the private
working set on Windows. The footer gives the command, the commit range, how
many rounds, and how many metrics got worse. With fewer than four qualifying
metrics it stops and writes nothing (`--allow-fewer` writes a smaller card).
The commits of the two comparisons must be the same.

The PNG is drawn by headless Chromium through Playwright, which the repo does
not depend on: `npm i -g playwright && npx playwright install chromium`, or
`SOCHEN_PLAYWRIGHT=<its folder>`. `--no-png` writes the HTML alone.

## CI: `.github/workflows/bench.yml`

"Run workflow" (inputs `before`, empty for the latest `v*` tag, and `after`,
empty for this commit; `only` narrows the scenarios) or a push to a `bench/**`
branch. On `ubuntu-latest` and `windows-latest` it builds both refs, measures
each with this checkout's harness and `--repeat 5 --runs 5`, runs `--compare`,
puts the table in the job summary, and uploads `results/` as the artifact
`bench-<os>` (before, after, compare). It has no pull request trigger, so a
fork's pull request never runs it, and it needs no secrets. To make a card,
download the two artifacts and run `release-card` on their `compare.json`.

**CI runners are shared machines.** Their load and CPU model change from one
run to the next, so a figure from one is good for comparing two builds
measured in the same run, not as the speed of anyone's computer. A published
figure must name the runner (the results carry its name), be the median of
repeated rounds (5 or more), and have been judged against its range. The
`--quick` flag is for checking that the commands work: do not publish it.

## Scenarios

| name | what it does | what it reports |
| --- | --- | --- |
| `startup` | a new profile, then a start with the page cache dropped (when run as root on Linux), then four warm starts (`--runs N`) | from the process starting: first contentful paint, the first key the window takes (Ctrl K opens the switcher), the timeline drawn (secondary: "settled"), the main process's "ready"; median and range of the warm starts; the window's size |
| `idle0` | the main window on the timeline, no tasks, left alone for 60 s | PSS and RSS summed over every app process (Windows: private working set and working set), CPU % of one core, main event-loop delay, state pushes per second |
| `idle50x5` | 45 past tasks and 5 live ones whose agent has finished its turn | the same |
| `busy5` | 5 live tasks, each making a tool call every 2 s | the same |
| `browser-idle` | the app left alone with the browser never opened, then with the browser open and 3 tabs on local pages (`browser-fixtures.mjs`), 1 shown and 2 hidden; nothing leaves the computer | PSS and RSS summed over every app process, CPU %, and the difference the tabs make; main event-loop delay |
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
once per process and overstates it. On Windows see the section below: there is
no PSS, and the figures have their own names.

The agent is `fake-agent.mjs`, which speaks the same stream-json as the real
CLI; the data folder is made by `launch.mjs` the way `scripts/demo.mjs` makes
the demo's. Under xvfb there is no GPU, so drawing is in software; compare
numbers from the same setup. The window is 1440 × 900 on a 1920 × 1080
virtual screen (`--screen WxH` changes the screen); `--settings JSON`
gives the app settings for the run, e.g. `'{"hardwareAcceleration":false}'`.

`--repeat N` runs every chosen scenario N times, starting each round one
scenario later, and reports each figure's median with a list of ranges:
one run of a scenario is a sample, not a result.

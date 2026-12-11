# Privacy

Sochen Board collects no telemetry, no analytics and no usage IDs, has no
crash reporter, and has no account to sign in to. This is everything that
leaves your computer, and when.

## What Sochen Board itself sends

| What | Where | When |
|---|---|---|
| Requests to a service you connected, with your token | That service's own API (GitHub, Linear, Sentry, PostHog, HubSpot, Slack), or your own Sentry or PostHog server | Only when you use it: browsing issues, a workflow's `notify`, a factory's intake and measurements, Slack posts you turned on, the CI of a task you pushed (see [CI](ci.md)) |
| A Slack thread's messages and its authors' names, read from Slack; the ticked messages, to your agent's vendor | `slack.com` (the thread); the agent's own service (what you ticked, as part of your prompt) | Only when you click **Attach this thread**, then confirm in the preview; never from a link in a workflow input, a factory or a message. See [Slack threads](slack-threads.md) |
| A Slack socket and the threads of @mentions, when you turn on **Listen for @mentions** | `slack.com` and the `wss://….slack.com` address Slack names, with your app-level token (to open it) | Only while the listener is on and the board is open; no event is kept or replayed. A mention never starts a task or reaches an agent without your click. See [@Sochen in Slack](slack-mentions.md) |
| Sochen Cloud: a sign-in, then a terminal on your Sochen coding computer | `sochen.dev` (sign-in, credits, your computer's status and start or stop, a signed ticket request) and the terminal relay address Sochen gives you (`wss://`) | Only after you click **Connect** under Integrations, in a build that includes it; nothing is sent before. What you type goes to your cloud computer only in a terminal you took control of, and Sochen's relay sees it in passing (it keeps no terminal text; it records only that you connected, when, and in which mode, on your Sochen Settings page). Your agents never get the sign-in. See [Sochen Cloud](cloud.md) |
| A fixed result line (status, test counts, a push or pull request link) | `slack.com`, into the thread you attached | Only when you click **Post result to the thread**, or ticked **Post the result back automatically** for that task (not offered for a channel shared with another organisation). The agent's own words only when you preview and click **Post this text** |
| A failing CI job's log | GitHub's log storage, at the signed address GitHub's API hands out (without your token) | Only when you click **Send failure to agent**, or a workflow's merge step with `fix` finds CI red |
| `git push` of a task's branch | That repo's own `origin`, with your own git credentials | Only when you click **Push branch** (the first time per repo after you say yes), or a workflow's merge step with the CI gate on, in a repo you already pushed to |
| Encrypted team updates | The relay whose address you gave | Only after you make or join a team. The relay sees the team id, members' public keys, message sizes and timing; never a team key, a name, a task or a file. A handoff or an inbox message to a teammate goes only when you send it (one your agent wrote, only after you choose Send), sealed to that teammate alone |
| `git fetch origin` in your copy of a repo | That repo's own `origin` | Only when you accept a teammate's handoff whose base commit you do not have, and choose Fetch origin and accept |
| The update check | `github.com` (and GitHub's release download hosts) | **On by default**, the one connection made without your asking; at most once a day, after a notice on first run. Turn it off in Settings. See below |
| ACP adapters for Claude Code (API key) and Codex (API key) | npm, through `npx` | The first time you pick one of those two |

| Whatever you open in the [browser](browser.md) | The sites you type or click to, and what their pages load | Only when you open a site. The browser makes no request of its own beyond that: no background updates, reports, suggestions or telemetry (the list it was checked against is in the browser page). Logins and history are kept in memory only and are gone when you quit. Your agents never see the browser or its tabs |

Nothing else. The app's own windows may load only the app's own pages and a task's
own local dev server (for its preview); the browser's tabs are the one place
a page from the web is shown, in a separate session. Fonts ship inside the app. The
spellchecker is off, because Chromium would download its dictionaries.

## The update check

Update checks are **on by default**, because security fixes reach you this
way. The first-run setup says so, as its last step, with the switch next
to it; if you skip setup, a notice says the same, once, with a button to
turn them off. No check is sent before that notice has been shown. Change
it any time in **Agents and settings → Settings → Check for updates**. If
you turned checks off in an earlier version, they stay off.

- **Off:** no update request at all; the updater is not even loaded.
- **On (the default):** at most once a day, the app asks `github.com` for
  this project's release feed (`releases.atom`) and the newest release's
  `latest.yml` (Windows) or `latest-linux.yml`; it is a plain HTTPS GET.
  The request carries no ID, no cookies and a fixed user agent,
  `Sochen-Board-Updater`. GitHub sees your IP address, as with any
  download. Any other host is refused.
- If there is a newer version, it is downloaded from that GitHub release
  in the background, checked against the SHA-512 in that file (and, for a
  signed Windows build, against the publisher's signature), and installed
  when you quit or click **Restart to update**, which the app shows as
  soon as the update is ready (a bar at the top of the app and the tray
  menu).
- A .deb, .rpm or portable copy cannot update itself. With checks on it
  makes one request a day, to `https://github.com/sochen-dev/sochen-board/releases/latest`
  (the answer is a redirect to the newest release's tag, which is all it
  reads), and only says that a newer version exists, with a link to the
  releases page. Nothing is downloaded.

## What your agents send

The agents you run (Claude Code, Codex, ACP agents) talk to their own
services, exactly as they do in your terminal, on your own login.
Sochen Board never reads, stores or forwards those logins. Each agent it
starts gets only its own key variables; every other vendor's API key is
removed from its environment. Claude Code and Codex get none, so a stray
key cannot move you to pay-per-token billing. An agent with an API-key
mode gets its own key only in that mode: among agents with a plan sign-in,
`GEMINI_API_KEY` reaches only Antigravity, only in API-key mode. To tell that mode apart, the app reads
`~/.gemini/antigravity-cli/settings.json` (never writes it) and checks
only whether `GEMINI_API_KEY` is set, never its value. Tools that run on your own keys (OpenCode, Goose, Cline, Hermes, OpenClaw) get your pay-per-use API keys, never another agent's sign-in token. A command you name
yourself starts with the environment as it is, all but `GEMINI_API_KEY`.

## What an agent's own browser sends

An agent can open web pages in tabs of its own (see
[Agents browsing on their own](browser.md#agents-browsing-on-their-own)).
Such a tab loads what the page asks for and nothing else leaves your
computer because of it: the sites the agent opens see your computer's
address and the browser's name, like any browser, but none of your logins,
cookies or history, because the session is private to the task, in memory,
and thrown away when the task ends. A form sent to a site that is not the
task's own dev server waits for your OK first, and so does a first visit to a
public site that is new for the task. Pages an agent reads, and pictures of
them, reach the agent's own service as part of its conversation, as anything
it reads does: the task's **Browser** tab lists how many pages, how much text
and how many pictures went that way, and from which sites. The journal keeps
only the address, time, size and kind of what it read or did, never the page's
words or what was typed. A task you did not start yourself (a workflow step,
a schedule, a handoff) gets no browser. It is on by
default and has two switches in the browser's settings (the task's own dev
server, and public sites); both off, no tool is offered.

## What listens on your computer

Only on `127.0.0.1`, each with its own secret: the permission relay agents
ask through, the window's own pages, the context help server once you turn it on,
the inbox's tools (and, unless you turn it off, an agent's browser tools,
which are served on the same port) for the agents the app starts, and, only
if you turn on terminal sessions, a hook listener on a random port. App
views in a thread ([MCP Apps](generative-ui.md#app-views-mcp-apps)) are
framed from one more random port, each under an address that ends with the
view, and a view may reach nothing at all. No port
is opened for a browser, and none exposes the browser's developer protocol.

The inbox's tools are a small MCP server (Streamable HTTP) on a random
port, for as long as the app runs. Each task the app starts gets its own
random token when it starts and loses it when it ends; the token reaches
only that agent (in Claude Code's owner-only per-task MCP config file, in
a variable for Codex, in the session request for an ACP agent), never a
file in another tool's settings, and never a session's recording: the
recording keeps that request with its `Authorization` header (and any
other credential header or bearer string) replaced by `[redacted]`. A request without a live task's token,
from a browser (with an `Origin` header) or for a host name other than
`127.0.0.1` is refused. The token says which task is calling, so an agent
can write only as itself, and what it writes to another task or to a
teammate waits for you. See [the inbox](inbox.md).

Terminal sessions add hooks to `~/.claude/settings.json` (you see them
first, the file is backed up and keeps its permissions). Each hook is a
command that runs a small script shipped with the app; it holds no port
and no secret. The app writes the port and a fresh secret for each start
to `~/.sochen/claude-hook.json`, readable only by you (on Windows it sits
in your profile folder, which only you and administrators can read), and
removes it when it quits. The script talks only to that port, trusts only
an answer signed with that secret, and with the app closed does nothing,
so Claude Code carries on as if Sochen Board were not there. If the app
crashed and left the file behind, the script checks that the app's
process is still the one that wrote it: on Linux by the boot and the
process's start time, so a process id the system has since given to
another program does not count. On Windows and macOS it checks only that
the process id is alive; another program on that port could then read a
hook's input, but its answer is never used, since it cannot sign one.
With Sochen Board uninstalled, each hook finds its program gone and does
nothing; the Windows uninstaller takes them out, and
[Install](install.md#uninstall) says how to on Linux.

## What stays on your computer

- Settings and the local store (`board.db`: task names, prompts, replies,
  test outcomes, inbox messages, where you were in each task, a registered
  passkey's public key) in the app's data folder: `~/.config/Sochen Board` on Linux,
  `%APPDATA%\Sochen Board` on Windows.
- What your agents report about their plans (windows used, reset times,
  limits reached) and the app's own counts, in the local store; your caps
  in the settings. They come from the agents' own output on this computer:
  Sochen Board asks no vendor for them ([Plans and limits](limits.md)).
- Integration tokens in `integrations.secrets.json` and team keys in
  `team.bin` there, encrypted with your keyring.
- The Codex (API key) adapter's own Codex folder, `~/.sochen/codex-acp`,
  readable by you only, where Codex saves the API key it was signed in
  with (`auth.json`) until the adapter's next launch removes it.
- A `Crashpad` folder in the data folder, made by Chromium itself. No
  crash reporter is started, so nothing in it is ever sent; it may hold a
  random `client_id` Chromium writes there, which never leaves the
  computer.
- Recordings of the sessions it ran under `~/.sochen/acp`, each readable
  by you only (mode 0600, in a 0700 folder where the system has modes),
  with credentials taken out; task worktrees
  under `~/.local/share/sochen/wt` or `%LOCALAPPDATA%\sochen\wt`; hidden
  checkpoint refs `refs/sochen/checkpoints/` in your repos.
- A downloaded update in `sochen-board-updater` under your cache folder,
  until it is installed.

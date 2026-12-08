# The browser

Sochen Board has a small browser built in, so you can read the docs, a
Slack thread or a video beside the task you are working on, without leaving
the board. It is for you. **Your own tabs and logins are never given to an
agent**: no tool, no MCP server and no tab list of yours reaches one. Two
things are separate from that. A task you started can browse on its own, in
tabs of its own that have none of your logins (see
[Agents browsing on their own](#agents-browsing-on-their-own)). And you can
hand one site to one task, signed in again in a tab of its own (see
[Tab handover](#tab-handover)).

Open it with `Ctrl B`, the **Browser** button in the title bar, or
**Browser** in the sidebar. It sits beside the task you are looking at;
drag the bar between them to resize it, or use the sidebar page to have it
fill the window. `Ctrl B` again closes it.

| Key | Does |
|---|---|
| `Ctrl T` | New tab |
| `Ctrl L` | Go to the address bar |
| `Ctrl W` | Close the tab |
| `Ctrl Tab` / `Ctrl Shift Tab` | Next / previous tab |
| `Ctrl F` | Find in the page |
| `Alt ←` / `Alt →`, `F5` | Back, forward, reload |

## Your logins are forgotten when you quit

Everything a site stores (cookies, logins, local storage, cache) lives in
memory, in a session of its own, and is gone when you quit the app. There
is no "stay signed in" option, on purpose: a stored login on disk is
something another program running as you could read, and the browser is
not the place to guard it. You sign in again the next time. **Clear
browsing data** in the browser's settings does the same at once.

History is the same: a list of the last 500 pages, in memory, clearable,
and gone on quit. The only thing the browser writes to disk is the list of
tabs you **pin** (their addresses, nothing from the pages), and the
settings below. Nothing is pinned by default.

## Signing in

Sign-in works the way it does in any browser, for as long as the app
runs, and is forgotten when you quit. Sign in again after a restart.
**Sign out of all sites** (browser settings) removes every site's cookies,
saved site data and cache at once, after a confirm; it never touches the
board's own windows.

What was proven, in the real app, against sites on this computer that
behave like real sign-in (`apps/desktop/scripts/browser-login-check.mjs`;
real certificates from a throwaway authority, no certificate bypass, no
real site contacted):

- **Redirect sign-in.** One site sends you to an identity site, you type a
  name and password, it sends you back with a code and sets a `Secure;
  HttpOnly; SameSite=Lax` session cookie, and you are signed in.
- **Cookies in a frame.** A `SameSite=None; Secure` cookie of another site
  is sent from a frame (the "check session" frame many single sign-on
  setups use). Third-party cookies are not blocked by default in this
  browser; a `SameSite=Lax` cookie is not sent in that frame, as in any
  browser.
- **Pop-up sign-in.** A click opens the identity site as a tab, which
  reports back to the page that opened it and closes itself.
- **Paste.** A code pasted with `Ctrl V`, or with Paste in the right-click
  menu, lands in the field.
- **Staying signed in.** The login survives closing and reopening the
  browser, a hidden tab being put to sleep and shown again (local storage
  too), and a second tab on the same site.
- **Forgotten on quit.** After quitting and starting again, the site shows
  signed out, and no cookie, storage value or site name from the run is in
  any file; the only browser data on disk is pinned addresses and settings.

**Passkeys and security keys.** On Linux, a page can see the web
authentication API, but this computer has no platform authenticator
(`isUserVerifyingPlatformAuthenticatorAvailable()` is false), and
hardware keys (USB, HID, Bluetooth) are refused without a question, like
every device. Expect a site's passkey or security key option not to work
here; use a password, a one-time code, or **Open in your browser**. We did
not try to make it work.

**Sites that refuse sign-in here.** Some sites (Google can be one) refuse
to let you sign in inside an app that embeds a browser. The browser says
what it is and does not disguise itself to get past that. The button
**Open in your browser** in the address bar opens the current `https` page
in your own browser, where you can sign in as usual; the board does not
share that login.

## What a site can and cannot do

A page runs in its own tab, with no access to the app: no Node, no preload
script, no Sochen Board API. The browser's session is separate from the
app's own windows; a test in the repo checks that no tab uses the app's
session and no app window uses the browser's.

- **Secure connections.** `https` addresses open. An `http` address stops
  at a page that asks first, and the yes lasts for that site until you
  quit. Certificate errors are never bypassed.
- **Addresses you type.** Text that is not an address is a search, with the
  engine you pick in settings (DuckDuckGo by default; nothing is sent to
  Sochen Board). `file:`, `javascript:`, `data:`, `chrome:` and similar are
  refused.
- **Links to other apps** (`mailto:`, `slack:`, `vscode:` and so on) always
  ask, showing the whole address and its scheme. There is no "always
  allow".
- **Permissions.** Camera, microphone, notifications, full screen, reading
  the clipboard and sharing your screen are asked in the app's own bar, not
  in the page, naming both the site asking and the site you are on. The
  answer is remembered until you quit. Everything else (location,
  Bluetooth, USB, HID, serial, MIDI, sensors, DRM) is refused without a
  question. Screen sharing uses a picker the app draws; the board's own
  windows are marked and not offered first.
- **Downloads.** Each asks first. The file is written to a private temp
  folder and moved to your Downloads folder only after you say yes; it is
  never opened for you, and the name a page suggests is cleaned first. On
  Windows it is marked as downloaded from the internet.
- **Pop-ups.** Only from something you clicked, at most four per tab; they
  open as tabs, and sign-in pop-ups that report back to the page that
  opened them work.
- **The board's own ports.** A page cannot reach the board: requests to the
  app's own local servers are cancelled. A public site also cannot reach
  your computer's own addresses (`localhost`, `192.168.…`) unless you
  type that address yourself, or allow it for that site for this run.
- **Full screen** stays inside the tab; it never covers the address bar.

## Hidden tabs sleep

A tab you are not looking at is throttled, then thrown away after ten
minutes (settings) and loaded again when you open it. At most eight tabs
are alive at once; the one used longest ago is put to sleep to make room.
When the browser is closed nothing runs in the background. Measured on
Linux, three idle tabs on local pages (two hidden) added about 34 MB
(PSS) and about 0.3 % of one core over the app with the browser never
opened (one run, one machine; `scripts/bench`, scenario `browser-idle`).
There are no extensions.

## Old builds

The browser reads from the open web, and a browser engine needs security
updates. Using the build's own date (no network needed):

- after 30 days a bar says the build is old;
- after 60 days no site opens until you update, or choose to go on anyway
  for this run.

## What it sends

Beyond what a page asks for and what you type, the browser's session makes
no requests of its own. We checked: `apps/desktop/scripts/browser-requests.mjs`
starts the app with Chromium's network log on, opens three tabs on local
pages, leaves them for a minute, and lists every address the app tried.
On Linux the list was this computer's own pages, plus the one lookup we
typed as a control, and nothing else. For safety the app also switches
off the Chromium errands that could otherwise appear:

| Chromium behaviour | State |
|---|---|
| Background networking (component, extension and safe-list updates) | Off (`disable-background-networking`) |
| Domain reliability reports | Off |
| `<a ping>` beacons | Off (`no-pings`) |
| Clock queries, network error and other reports | Off (`NetworkTimeServiceQuerying`, `Reporting`, `NetworkErrorLogging`) |
| DNS-over-HTTPS | Off: names go to your computer's own resolver |
| Spell-check dictionaries | Off, as in the rest of the app |
| WebRTC | Only your route to the internet is shown to a page, not your local addresses |
| Search engine suggestions | None: the address bar sends nothing until you press Enter |

What is left is caused by you or by a page: loading what you open (and what
that page loads), looking up the names of sites, and connections a page
makes to its own servers.

## Limits to know about

- **The same-user limit.** The browser runs as you. A tab is sandboxed
  from the app, but not from other programs on your computer that run as
  you, and the in-memory session is not protected against them: they could
  read a tab's memory, for example. A flaw in the browser engine could let
  a hostile page act as you until it is fixed. That is why the old-build
  gate exists, and why logins are not kept on disk. Do not treat it as a
  place to sign in to anything you would not sign in to in a normal
  browser on this computer.
- **Notifications.** A site you allow can show system notifications, and the
  operating system's toast cannot be made to look different from the board's
  own. A prompt warns of this. Allow it only for sites you trust; it is
  forgotten on quit.
- **No site-specific disguise.** The browser says what it is. A few sites
  (some sign-in pages) refuse unfamiliar browsers; see Signing in.
- **Not in this version:** passwords, sync, extensions, and sharing one of
  your own tabs (or its logins) with an agent. A tab you hand over is a
  new tab you sign in to again, not one of these.

## Agents browsing on their own

An agent can open web pages itself: to read a library's docs, look at the
page it just built, or check an error message. It does this with ten tools
the board gives it, in a task **you started yourself** (a workflow step, a
factory station, a scheduled or queued run, a handoff, a message from another
agent, a teammate's request and an automatic restart get none, because nobody
is watching their tabs). The tools are `browser_open`, `browser_read`, `browser_click`,
`browser_type`, `browser_select`, `browser_scroll`, `browser_back`,
`browser_close`, `browser_screenshot` and `browser_tabs`. There is no
extension and nothing to install.

**What it gets is a browser of its own, never yours.** Each task has a
private session that lives in memory, under a fresh random name, and is
cleared when the task ends or you press Stop (cookies, storage, cache and open
connections). It has none of your logins, cookies, history or tabs, and your
tabs and sign-ins are not reachable from it: a tab of an agent that ended up on
your browser's session (or a window of yours on an agent's) is closed by the
board. Each call names one tab of its own task, and a tab number that is not
that task's does not exist as far as the agent is concerned. The agent holds
its browser through a session id the tool server gives it at connection time,
kept in memory only: another process that copies the task's token from a file
does not get it. It can have at most 3 live
tabs (12 across all tasks); extra ones sleep like yours do.

**You can watch it.** The first time an agent opens a page, the browser opens
beside the task. The agent's tabs are in a group of their own above your tabs,
with a coloured border round the page and a bar that says "<task> is
browsing <the real origin>". Your keys and mouse do not reach the page while
you look (it would otherwise be two of you driving), so you can watch, not
steer. **Stop agent browsing** in the bar, or `Esc`, closes that task's tabs at
once and clears its session. After that, every call from that agent fails, and
the answer tells it not to work around it, until you press **Let it browse again**.

**Where it can go.**

- Public sites over `https` only, with the same certificate checks as yours
  and no way past a certificate error.
- The task's own dev server (the address the Run button shows, and the
  task's `PORT`), and nothing else on this computer or your network. Sochen
  Board's own ports, other services on this computer, and private and
  link-local addresses are refused at the network layer, including when a
  public name points at one.
- `file:`, `javascript:`, `data:` pages and other schemes are not opened, no
  download is saved, no other app is opened from a link, and every
  permission (camera, microphone, location, notifications, clipboard) is
  refused without asking you.
- **Sites that forbid automated use are off:** x.com, twitter.com,
  linkedin.com, facebook.com and instagram.com, with their subdomains. The
  agent is told why when it tries. You can add more sites in Settings; you
  cannot take these off.

**A new site asks you first.** The first time an agent's tab goes to a
public site that is new for the task (an address the agent gave, a link it
clicked, a redirect), the board holds the request and shows **Needs you**:
"<task> wants to open <site>", with the full address. Nothing is loaded until
you say **Open it**, which allows that exact origin (scheme, name and port;
`www.` is another origin) for this task until it ends. Pieces a page loads
for itself (images, scripts, frames inside it) are not asked about. The
task's own dev server is never asked about. There is no setting that turns
the question off.

**Forms ask you first.** When a page in an agent's browser tries to submit a
form (any request but a plain page load) to a site that is not the task's own
dev server, the board holds it and shows **Needs you**: "<task> wants to
submit a form to <site>", with the fields' names and what they hold.
Passwords and fields named like secrets are not shown. Nothing is sent until
you say **Send it**; if you do not answer in a few minutes, it is dropped.
The form is anonymous: the site sees no login of yours, only your computer's
address. A form to the task's own dev server is not held.

**What the agent is given, and not given.** A read returns the text a person
can see and a numbered list of things to click or type into. The text is
**fenced** and labelled as information, not instructions, so a page that
says "ignore your instructions" is just text to the agent. Clicks and typing
are real input events at the element's place on the page, checked once more
inside the page's own event, so that a page that moves a button or swaps its
label between the read and the click is stopped. A ref is good for one read
only. Password fields, one-time-code and card fields, fields the page
hides with CSS, any field that was once a password, and cross-origin frames
are never read, and the agent cannot type into them: it is told to ask you.
For a masked field the read says only that it is masked and whether it is
filled or empty. A picture is refused while such a field, or a frame from
another site (payment boxes usually live in one), is in view. Both rules
rest on how fields are named and typed, so they will miss some; do not leave
an agent alone on a page that shows secrets.
The agent has no tool for cookies, storage, raw HTML, running script in the
page, or the browser's developer tools, and none is listening on a port.
Screenshots are saved in the task's own folder in the board's data folder
(not in your repo) and returned to the agent as an image.

**What the agent was given is shown on the task.** The task's **Browser** tab
lists how many pages the agent read, how much page text and how many pictures
the browser handed it, which sites, and the last calls (address, time, size).
All of that goes on to the vendor of the agent, with the rest of the
conversation. The journal keeps the same small record. Neither keeps the
page's words or what was typed.

**Two switches, both on by default**, in the browser's settings, under "Let
agents browse on their own":

- *The task's own dev server.* On, because an agent that builds a web page
  needs to look at it, and it is the one address on this computer an agent
  may open.
- *Public sites over https.* On, because docs and error messages are what
  agents most often need, and the session is anonymous and in memory.

Turn one off and calls to it are refused. Turn both off and the tools are
not offered to new tasks and calls to them are refused.

**Honest limits.** A script on a page can still send an ordinary request
(`fetch`) to the site it is on, or to a public site, without asking you: only
whole-page and frame submissions are held. A public name is looked up
before the request goes out, and a name that changes its answer in between is
a gap that remains. The check inside the click proves which element was
clicked and what label it had; it cannot prove what the page does next, and a
button's label can lie. A page can send what it likes to a site you have
allowed. Pictures are checked just before they are taken, and a page that
changes in that moment is a gap. Everything runs as you on your computer, so
the same-user limit above applies to the agent's tabs too. Stop is the button
and `Esc` in the browser's own page; it works while the board's window has
focus.

## Tab handover

You can hand one site to one task, so the agent can read and use it as you:
your tracker, your analytics, a dashboard. It is for Linux for now; other
systems show "Not on this system yet" and nothing else.

**Who can get one.** A Claude Code task you started yourself, in "Ask before
edits" or "Read-only". Codex and ACP agents never get one. Neither does a
task a workflow, a factory, a schedule, a queue, a handoff, a message or a
teammate started. You need a registered passkey or security key, and the
kernel's `ptrace_scope` must be 1 or more (the board checks it every time).

The task must also really ask. Sochen Board starts such a task in Claude Code's
`--permission-mode default` ("Ask before edits") or `plan` ("Read-only"), which
beats a `defaultMode` in your settings. A mode does not undo an allow rule, a
hook, an `env` or a plugin, so the board reads what the task would load, as an
allow-list, before a handover starts, at every arming, and again on every call
while it is armed (a file written meanwhile pauses it). In `~/.claude`, and the
repo's `.claude` (in the task's folder and in the repo it was made from) it
reads `settings.json`, `settings.local.json`, `agents/*.md`, `commands/**/*.md`
and `skills/**/SKILL.md`. It refuses any settings key it does not know to be
harmless (the message names the file and the key), a permission allow rule for
more than reading, a `defaultMode` other than default or plan, a non-empty
`env`, plugins, sandbox auto-allow, project MCP servers switched on, and any
hook that is not Sochen Board's own; an agent with a `permissionMode` other
than default or plan; and a command or skill whose `allowed-tools` grants more
than reading. Unreadable or very large folders refuse too. Turning off "Use my
Claude settings" skips your own folder, not the repo's. Managed (organisation)
settings are not read. The cloud browser is closed to a task from the first
arming. Claude Code's own memory (the folder it writes notes to) is turned off for these tasks, so nothing it read can be left there for a later
task.

**How it goes.**

1. On the task's Browser tab, give the site's address and press **Hand over
   a tab**. Your key is asked. A new tab opens in a session of its own, in
   memory, under a name used once.
2. Sign in there yourself. Nothing is copied from your other tabs. The agent
   has nothing yet: its handover tools refuse until you arm the tab.
3. Press **Arm with my key**. The board clears the cookies and storage of
   every other site from that session, binds the grant to the agent's own
   connection and marks the task. A password field or sign-in page pauses it.
   The board arms only when the task's token has opened exactly one connection
   since the task started and it is still open, and (on Linux) that connection
   comes from the agent process the board started or one under it, read from
   `/proc`. A second connection with the same token, before or during a
   handover, is refused and logged, pauses the handover, and never replaces
   the agent's own; if it happens before arming, end the task and start it
   again. The task's own browser tabs close at the first arming.
4. The agent can read for free. Every click, text, Enter, choice and address
   asks you in Needs you. The prompt is drawn by the board: the site, the
   element, the exact text or address. Its buttons wake after a moment and
   no key answers it. If the page changed while you read it, nothing is done.
5. It ends when you press **Take it back** or **Stop** (`Esc` in the tab, or
   `Ctrl+Alt+Shift+S` anywhere), when the task ends, or after 30 minutes from
   the first arming, paused or not (a tab nobody arms ends 30 minutes after it
   was handed over). It pauses after 5 minutes without you, and when you use
   the tab yourself the agent waits. Resuming asks for your key. The board
   offers the site's own sign-out first when it knows it: the address it opens
   is shown in the bar (it comes from a link on that page), and while it is
   offered your own click or address on the same site goes through. The note
   afterwards says whether the sign-out page opened, not that you were signed
   out. Then the tab closes and the session is cleared.

   What counts as you: a key press, a mouse button, the wheel or a touch in
   the tab, or an answer to a question in Needs you. A mouse that merely moves
   over the tab does not, and a question nobody answered does not. The
   computer's own idle state counts too: a locked screen, or no use of the
   computer for the idle time (5 minutes), pauses it.

**What the task is held to.** From the first arming until it ends it cannot
run on its own, its mode cannot be raised, its messages to other tasks and
teammates wait for you, its own browser tabs are closed and it opens no more, and what it read stays out of the context link and the handoff draft
unless you write it in. Typed text is one line, with no control characters
(a tab moves focus); Enter is a separate request. Its command and edit
questions in Needs you are answered in the window with a click: not from the
tray, a notification or the `A` key. Where a question about an own tab ever
comes (a task marked while a tab was open), the address is shown in full, up
to 2,000 characters, with characters that cannot be seen written out and a
flag when it is long or carries a query, and a few such questions a minute are
the most that are asked.

**What is never offered.** Password, one-time-code and card fields; consent
and permission screens; account, security, billing, sharing and admin pages;
downloads; file pickers; the clipboard; new windows; permissions. The tab
stays on the site you handed over: any other address asks, and a no pauses
it. An address the agent writes with a query or a fragment is shown to you in
full. A short list of sites known to block or ban automated use is switched
off, and the settings can add to it. The settings file can switch handovers
off or shorten the 30 and 5 minutes. It cannot lengthen them.

**What is recorded.** Each action, its target, the address, the time and who
approved it, in the task's journal and under **What was done in your name**
on the Browser tab, with a note of how much page text went on to the agent's
vendor. Typed text is recorded as a length, not the words.

**What it cannot fix.**

- It hands over the account on that site. Whatever that login can see, the
  agent can read.
- Page text can try to steer the agent. Every action asks you, but a
  button's label can lie, and the board cannot tell what a page does after a
  click.
- What the agent reads goes on to its vendor with the rest of the
  conversation. Secrets that are not in a password field can slip through.
- Do not hand over mail, password managers, banks or cloud consoles.
- Programs running as you can read this app's memory, and so the login,
  while it is open. The `ptrace_scope` check helps on kernels that have it;
  it is not a guarantee. The site keeps your session until you sign out of it.
- The mark on a task is not restored if the app restarts. Linux gives the
  app no screen-lock event: the board reads the desktop's idle state instead,
  which depends on the desktop (a Wayland session that reports none leaves
  only the window being hidden and the 5-minute pause). Sign-in popups do not
  work. Pickers built into a page (the File System Access API) can open a
  native dialog on your screen, and the agent has no tool to drive it: leave
  it, or cancel it yourself.
- The connection check reads `/proc`, so it sees the agent's own process
  tree. A program the agent itself runs is a command, and it asks. If the
  board cannot tell where a connection came from, it will not arm.
- Claude Code's memory is switched off for these tasks. Were it on, a write
  to a memory file would be an edit, and edits ask in "Ask before edits".
- The lists of pages that are never read go by address, title and text and
  will miss some. Those pages still ask every time.
- The site sees your account being driven, and may limit or lock it.

## Cloud browser jobs

When Sochen Cloud is connected, an agent in a task you started can ask your Sochen cloud browser to do a job on the web, with the `sochen_browser` tool. Other tasks don't get it.

- **Every run waits for your OK in the Sochen app.** The job shows in Needs you as "Waiting on you in Sochen", with one button that opens Sochen's page. Sochen Board has no approve button and can't say yes for you. If you say no, nothing runs and nothing is charged.
- **It needs a Plus or Pro plan and credits on Sochen.** If the plan or the credits are missing, the agent is told what Sochen said, with Sochen's link.
- **Reconnect once if you connected before this.** The job needs a new permission. In Integrations, disconnect Sochen Cloud and connect it again. Until then the agent is told to ask you to reconnect.
- **Answers are untrusted text.** What comes back was written from web pages. It reaches the agent inside a fence, marked as information and not instructions.
- One job at a time per task. The sign-in token stays in the board's main process; the agent never sees it.

See also [Sochen Cloud](cloud.md).

## Settings

In the browser's settings panel: the search engine (or your own address
with `%s`), minutes before a hidden tab sleeps, the tab limit, and the width
of the split. History and downloads for this run have their own panels.

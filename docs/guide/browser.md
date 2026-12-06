# The browser

Sochen Board has a small browser built in, so you can read the docs, a
Slack thread or a video beside the task you are working on, without leaving
the board. It is for you. **Your agents do not drive it and cannot see it**:
no tool, no MCP server and no tab list reaches an agent.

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
- **Not in this version:** passwords, sync, extensions, sharing a tab with an
  agent, and anything an agent can do in it.

## Settings

In the browser's settings panel: the search engine (or your own address
with `%s`), minutes before a hidden tab sleeps, the tab limit, and the width
of the split. History and downloads for this run have their own panels.

# Security policy

## Reporting a vulnerability

Please don't open a public issue for a security problem. Report it
privately through **Report a vulnerability** on this repository's
[Security tab](https://github.com/sochen-dev/sochen-board/security).

Include what you found, how to reproduce it, and what an attacker could
do with it. We'll reply as soon as we can, keep you posted while we fix
it, and credit you in the release notes unless you'd rather we didn't.

## Supported versions

Sochen Board is in early releases. Security fixes go into the newest
release; please update before reporting.

## What Sochen Board protects, in short

- **Your agent logins.** Agents run as your own, unmodified CLIs. Sochen
  Board never reads, stores or forwards their tokens, and each agent gets
  only its own key variables; every other vendor's key is removed before
  it starts.
- **What agents may do.** Edits and commands an agent asks for wait for
  your answer in Needs you. The API-key adapters are held in the mode
  that asks, and a repo's own settings can't switch that off.
- **Risky steps.** A merge needs a passkey or security key, checked in
  the app's main process, never a one-click button in a notification.
- **Local only.** Everything the app listens on binds to `127.0.0.1`
  with a per-run secret. The windows load only the app's own pages
  and a task's own local dev server, for its preview. The one addition is
  the cloud terminal pane (only after you connect Sochen Cloud): a sandboxed
  frame of the app's own page with no origin, no network and no access to
  the app, which draws the text your cloud computer sends and loads nothing.
- **Secrets at rest.** Integration tokens and team keys are encrypted
  with your system keyring (on Linux, where
  one is running; see [Teams](docs/guide/teams.md)).
- **Teams.** Updates are end-to-end encrypted on your computer; the relay
  stores and forwards ciphertext only. See [the threat model](docs/teams.md).
- **Teams, against a future quantum computer.** Team keys, messages for
  one teammate and the signatures inside every message are hybrid
  post-quantum (ML-KEM-768 + X25519, ML-DSA-65 + Ed25519) in teams made
  or upgraded with 0.1.1. Only team encryption: passkeys, HTTPS, code
  signing and the relay's request signatures are not, a team still on
  0.1.0 stays classical until everyone updates, and in a team that
  switched from 0.1.0 whose keys are whose is only as sure as the old
  algorithms until you compare fingerprints again ([why](docs/teams.md#post-quantum-protection)).
- **Slack @mentions.** Off until you add an app-level token and turn it on.
  A mention starts nothing and reaches no agent without your click in the
  main window. Who wrote it is known only from the event's own user and team
  ids; guests, external authors, bots and unknown authors are shown and
  never delivered, and a later edit is never delivered. The board listens
  from the main process only while it is open (nothing is replayed), and
  disconnects if another board is connected to the same Slack app. Status
  messages are fixed fields only, off by default, and never posted to a
  channel shared with another organisation. See
  [@Sochen in Slack](docs/guide/slack-mentions.md).
- **Cloud browser jobs.** The board can't approve them: every run waits
  for your OK in the Sochen app, and the board only opens that page. The
  Sochen token stays in the main process. Answers are fenced as untrusted
  text.
- **The browser.** Tabs are sandboxed pages in a separate in-memory
  session, with no access to the app, to the board's own ports or (unless
  you allow a site) to your local network. Logins are forgotten when you
  quit. Your own tabs and logins are never given to an agent. The one way
  an agent gets a signed-in page is a tab you hand over yourself, which you
  sign in to again in a tab of its own (see the next entries and
  [the browser](docs/guide/browser.md)).
- **A tab you hand to one task (Linux only).** Off unless you start it: you
  give one site to one Claude Code task you started, in "Ask before edits"
  or "Read-only". Codex and ACP agents never get one, and neither does any
  task started by a workflow, a schedule, a queue or another task. You sign in
  again inside a tab of its own in a fresh in-memory session (nothing is
  copied from your tabs), then arm it. Starting and every arming need your
  passkey or security key, checked in the main process. The grant is held in
  the main process and bound to the agent's own MCP connection, not to its
  token: the tokens open nothing. Reading is free; every click, text, Enter,
  choice and address asks you in Needs you, in a prompt the board draws, and
  is refused if the element changed since you saw it. Password, code and card
  fields, consent screens and account, security, billing, sharing and admin
  pages are never read or acted on; no downloads, file pickers, clipboard,
  permissions or new windows. It stays on one site, ends in 30 minutes at
  most, pauses after 5 minutes without you (resuming needs your key), and
  Esc in the tab, the Stop button and a global shortcut end it at once. The
  task is marked until it ends: it cannot be set to run on its own or have its
  mode raised, and its messages to other tasks and teammates wait for you. At
  the end the tab and its session are cleared and the name is never reused.
  The settings file can only make this stricter. See
  [Tab handover](docs/guide/browser.md#tab-handover).
- **Agents browsing on their own.** An agent can open pages through ten
  tools on the same per-task MCP server as the inbox, and only in tabs of
  its own, in tasks you started yourself (not workflow steps, factories,
  schedules, queues, handoffs, messages, teammates or restarts): a private
  in-memory session for each task under a fresh random name, with none of
  your logins, cleared when the task ends or you press Stop. At the network layer it is held
  to https on public sites and the task's own dev server; the board's ports,
  other loopback services and private ranges are refused (even behind a
  public name), certificate errors cannot be bypassed, downloads, external
  app links and every permission are refused, and sites whose terms forbid
  automated use (x.com, twitter.com, linkedin.com, facebook.com,
  instagram.com, and any you add) are never opened. A public site that is new
  for the task, and any form sent to a public site, wait for your OK in Needs
  you, with no setting to turn that off. What the agent reads is fenced as
  information; passwords, codes, card fields and cross-origin frames are never
  read (a masked field is reported only as filled or empty) or typed into, and
  no picture is taken while one is in view; every click and key is checked
  again inside the page's own event against the element that was read; there is no tool for cookies,
  storage, raw HTML, script or developer tools, and no control port. Each
  connection to the tools holds the task's browser by a session the server
  issued to the first holder of the task's token (it is kept in memory, never
  in a file), each call names one tab of its own task, and Stop, the task's
  end or an agent restart ends it. What the browser handed the agent (page
  text, pictures, sites) is shown on the task and goes on to the agent's
  vendor. See
  [Agents browsing on their own](docs/guide/browser.md#agents-browsing-on-their-own).
- **Sochen Cloud.** Off until you click Connect: nothing is sent to Sochen
  before that, and a build without a client id hides it. Connect is a
  browser sign-in with PKCE, for Sochen's cloud address and three
  permissions only (a terminal on your Sochen computer, your credit
  balance, staying signed in). The tokens and the board's install key
  (Ed25519, made at Connect, its private half never leaving the main
  process) are kept with your keyring and never given to a window or an
  agent; every terminal ticket request is signed with that key, so a copied
  sign-in alone can't open a terminal, and the key can be registered only
  by the sign-in you just approved (disconnecting the app on sochen.dev
  removes it). A ticket lasts 60 seconds and works once, and goes in the
  first message of the connection, signed with the same key (ticket, time
  and mode), never in an address, so a ticket someone else saw is useless to
  them. A terminal only counts as activity (keeping your computer awake)
  when you type in control mode; a view-only terminal doesn't.
  The terminal starts view only: view sockets forward no keystroke, here, at
  Sochen's relay or on the machine, and control is your click. What your
  cloud computer sends is untrusted: clipboard writes, titles and links that
  hide their address are removed before a window sees them, one escape
  sequence can't hold the screen, a paste has its control characters removed
  and a paste with a line break asks first, and only the main window's own
  page (not the terminal frame, not another app window) can use Sochen
  Cloud's channels. The board can't raise your daily limit, buy credits or approve anything. See
  [Sochen Cloud](docs/guide/cloud.md).
- **No telemetry.** The app makes one connection by default: the daily
  update check, a plain request to GitHub Releases that carries no ID
  (turn it off in Settings, or in the notice shown on first run). Every
  other connection is one you turn on, Sochen Cloud included. See [Privacy](docs/guide/privacy.md).

## Known limits

- **A tab you hand over hands over the account on that site.** Whatever that
  login can see, the agent can read, and what it reads goes on to its
  vendor. Page text can try to steer the agent; every action still asks you,
  but a button's label can lie. Do not hand over mail, password managers,
  banks or cloud consoles. Programs running as you can read this app's memory
  while a login is open, so it needs Yama's `ptrace_scope` at 1 or more and
  refuses to start otherwise; that is not a defence on every kernel. The
  mark on a task is kept in the app's memory and is not restored if the app
  restarts. Linux shows no screen-lock event to the app, so reads stop when
  the window is hidden and the 5-minute pause is the backstop. Sign-in
  popups do not work in a handed-over tab (new windows are refused), and
  pickers built into the page itself (the File System Access API) are not
  blocked. The list of pages that are never read goes by addresses, titles
  and text and will miss some; those pages still ask every time. A short list
  of sites known to block or ban automated use is switched off; for every
  other site, checking its terms is up to you.

- **Agent browsing is not a sandbox against a hostile site.** A script on a
  page an agent opened can still send ordinary requests (`fetch`, XHR) to
  public sites, and only whole-page and frame submissions are held for your
  OK. A public name is checked just before the request, and a name that
  changes its answer in between is a gap that remains. An agent's tab runs
  as you on your computer, so the same-user limit of the browser applies. A
  page's popup is made into a tab inside the cap, but its first scripts may
  run before the board's checks are in place in it. The check inside a click
  proves which element was clicked and what it was labelled, not what the
  page does next; masking and the token scrubber go by field names, types and
  well-known secret shapes and will miss some. Agents run as you: another
  process of yours (including an agent in another task) can be able to read
  this app's memory on some systems, and files and environments you can read.
  The browser's per-task session id keeps a stolen token from working; it is
  not a defence against that.
- The packaged app is built with Electron's hardening fuses (encrypted
  cookie store, no `NODE_OPTIONS`, no `--inspect`, nothing loaded outside
  the app archive, archive integrity check on Windows). One stays off:
  **RunAsNode stays on**, because the app runs its own binary as plain
  Node for three helpers (the permission MCP, the context watchdog and the
  Claude hook script). So another program on your computer can run code
  through the Sochen Board binary; it already runs as you.
- Windows builds are code-signed only when the release has its signing
  secrets; when it does not, SmartScreen warns on install and the release
  notes say the build is unsigned. Every release file carries a GitHub
  build provenance attestation and is listed in `SHA256SUMS`: check a
  download with `gh attestation verify <file> --repo sochen-dev/sochen-board`
  and `sha256sum -c SHA256SUMS` ([Install](docs/guide/install.md), [Releasing](docs/release.md)).
- On Windows, the Claude Code hook can be read (but never answered) by
  another program that takes over its port after the app crashed; see
  [Privacy](docs/guide/privacy.md).
- The in-app browser runs as you. It keeps its pages away from the app, but
  not from other programs running as you, which could read a tab's memory
  or, on a flawed engine, be reached through a hostile page; an old build
  stops opening sites after 60 days for that reason. It is not a place for
  anything you would not sign in to in a normal browser on this computer
  ([the browser](docs/guide/browser.md#limits-to-know-about)).
- The words of a Slack message are other people's. They are fenced and the
  turn that carries them is held to asking for Claude Code only; for every
  other agent the fence and the agent's own sandbox are the only guards, so
  a task started from Slack for them is read-only, and a message you deliver
  to one is your choice. A stolen app-level token (`xapp-`) lets someone
  receive a share of your Slack app's events, not forge one; rotate it as
  [the guide](docs/guide/slack-mentions.md#rotate-the-app-level-token) says.
- Sochen Cloud's terminal passes through Sochen's relay, which can see what
  you type in a terminal you took control of (it keeps none of it). The relay
  holds no Agent37 key: Sochen's website gives it a short link and a token
  for your one computer in each ticket, sealed so only the relay can open
  them. The board's own sign-in and key are the only things that start one. Anyone
  who can read this computer's files while it keeps secrets with the fixed
  key (Linux without a keyring) could read the sign-in and the install key
  and open a terminal on your Sochen computer, up to your daily limit; use a
  keyring, and disconnect the app on sochen.dev if you think it leaked.
- A command you set in place of an agent runs as you, with your
  environment: Sochen Board doesn't sandbox it.

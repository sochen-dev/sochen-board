# Sochen Cloud and your Sochen account

Signing in with Sochen does two things: it connects the board to your Sochen account, so your name and picture show in the
board, and it gives the board a terminal on your cloud computer. Both are **off until you click** Sign in with Sochen
(Settings, Sochen account) or Connect (Integrations, Sochen Cloud): they are the same sign-in. A build without the
feature hides both, and until you sign in, Sochen Board sends nothing to Sochen.

Sochen Cloud gives Sochen Board a terminal on your own Sochen coding computer: a Linux machine in the
cloud with a shell, kept between runs, paid from your Sochen credits.

## What the board asks for

Connect opens your browser at sochen.dev to sign in and allow the app. It asks for these permissions, and Sochen shows
them on its own page before you agree:

- **Your cloud computer** (`cloud:computer`): open a terminal on it, start it and stop it.
- **The cloud browser** (`cloud:browser`): run a job in your cloud browser, each one only after you say yes in the Sochen app.
- **Your credits** (`credits:read`): read your balance and your daily limit.
- **Your profile** (`profile`): your name and picture.
- **Your email** (`email`): your email address.
- **Staying signed in** (`offline_access`): so you don't sign in again every hour.

## Your Sochen account in the board

After you sign in, the board asks Sochen who you are and keeps four things: your **name**, your **email**, your **plan**
and your **picture**. They are used in two places: your name and picture in the title bar, and the account line in
Settings. Your name is also the name teammates see by default; turn off **Use my Sochen name in the board** in Settings
to keep the name you typed under You instead.

Where it is kept: on this computer only, in the board's settings file (not in the keyring: it isn't a secret), and nothing
else is sent anywhere. The picture is fetched by the app itself, not by a window, only over https, at most 256 KB, only
as PNG, JPEG or WebP, and kept as a small image inside that settings file. If the picture can't be fetched, the board
shows your initials.

It is read again after you sign in, when the app starts, when you come back to the window (at most every five minutes)
and every half hour, and **Sync now** in Settings reads it at once. If Sochen can't be reached, the last profile stays.

If you signed in before the board asked for your profile, Sochen refuses it. Settings says so: sign out and sign in again.

## Signing out

**Sign out** in Settings (or **Disconnect** in Integrations) removes your name, email, plan and picture from this
computer, together with the sign-in and the board's key, and tells Sochen to forget the sign-in. The board goes back to the
name you typed. To also remove the app on Sochen's side, use Connected apps in Sochen's Settings.

## Connect

Connect opens your browser at sochen.dev to sign in and allow the app. The sign-in is the standard
authorization-code flow with PKCE, for Sochen's cloud address only, with the permissions listed above. It does **not** get your chats, memory or
other connections, and it cannot raise your daily limit, buy credits, change your plan or approve
anything: those exist only in the Sochen app.

On connect the board makes a key pair in its main process and registers the public half with Sochen.
Sochen accepts a first key only from the sign-in you just approved, a few minutes at most after you
approved it: a sign-in copied earlier, or kept from before, can't register one. If the key can't be
registered (an old connection, or a sign-in that took too long), Connect says so: remove Sochen Board
under Connected apps in Sochen's Settings, which also removes its key, and connect again.
Every ticket request is signed with the private half, so a copied sign-in alone can't open a terminal.
The tokens and the key are kept with your system keyring (see [Teams](teams.md#before-you-start-a-keyring-linux) for Linux
without one, where you are asked to choose a fixed key first, and told what that means). They stay in
the main process; windows and agents never see them.

## The computer and its limits

You start the computer with a click; nothing starts it for you. The card shows your credits and what the
cloud has spent today against your **daily limit**, which you set only in Sochen's Settings. The
computer stops when it is idle, when the limit is reached, when credits can't cover the next half hour,
or when you freeze the account.

## The terminal

The terminal opens **view only**. **Take control** is a click that asks Sochen for a control ticket.
Each ticket works for 60 seconds and once, and is bound to you, your computer, this app and this install.
It is sent as the first message on the connection, never in an address, in a hello signed with this
install's key (the ticket, the time and the mode), so a ticket seen by anyone else can't be used. Sochen
re-checks every minute that you still allow the app (the same approval and the same key as when the terminal
opened), the account isn't frozen, you have credits and the cap isn't passed, and cuts the
terminal when any of them fails; a terminal lasts at most 12 hours. Your Settings page on sochen.dev lists
every ticket, connect, disconnect and cut. The relay that carries the terminal holds no key to the cloud
provider: Sochen's website gives it, in each ticket, a short link and a token for your one computer, sealed so
only the relay can open them. Only what you type in control mode counts as activity: a view-only terminal
doesn't keep the computer awake, so it still stops after its idle minutes.

The screen is drawn in a sandboxed frame with no network and no access to the app. Text from your
computer is untrusted: clipboard writes, window titles and links that hide their address are removed, and
a link shows its real address (the site on its own line, and never an address with a user name in it) and asks
before it opens. A paste has its control characters removed, and a paste with a line break is shown and
asks before it is sent. Only the app's main window can use these functions, not the terminal frame or
another app window.

## Cloud browser jobs

When Sochen Cloud is connected, an agent in a task you started can ask your Sochen cloud browser to do a job on the web, with the `sochen_browser` tool. Other tasks don't get it.

- **Every run waits for your OK in the Sochen app.** The job shows in Needs you as "Waiting on you in Sochen", with one button that opens Sochen's page. Sochen Board has no approve button and can't say yes for you. If you say no, nothing runs and nothing is charged.
- **It needs a Plus or Pro plan and credits on Sochen.** If the plan or the credits are missing, the agent is told what Sochen said, with Sochen's link.
- **Reconnect once if you connected before this.** The job needs a new permission. In Integrations, disconnect Sochen Cloud and connect it again. Until then the agent is told to ask you to reconnect.
- **Answers are untrusted text.** What comes back was written from web pages. It reaches the agent inside a fence, marked as information and not instructions.
- One job at a time per task. The sign-in token stays in the board's main process; the agent never sees it.

## Not in this version

Sochen-paid models on the computer, a screen pane, and agents starting
computers. Agents can't use your Sochen sign-in or start a computer.

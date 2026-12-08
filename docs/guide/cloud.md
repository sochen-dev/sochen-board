# Sochen Cloud

Sochen Cloud gives Sochen Board a terminal on your own Sochen coding computer: a Linux machine in the
cloud with a shell, kept between runs, paid from your Sochen credits. It is **off until you click
Connect** (Integrations, Sochen Cloud). A build without the feature hides the card, and until you connect,
Sochen Board sends nothing to Sochen.

## Connect

Connect opens your browser at sochen.dev to sign in and allow the app. The sign-in is the standard
authorization-code flow with PKCE, for Sochen's cloud address only, with three permissions: a terminal on
your computer, reading your credits, and staying signed in. It does **not** get your chats, memory or
other connections, and it cannot raise your daily limit, buy credits, change your plan or approve
anything: those exist only in the Sochen app.

On connect the board makes a key pair in its main process and registers the public half with Sochen.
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
It is sent as the first message on the connection, never in an address. Sochen re-checks every minute that
you still allow the app, the account isn't frozen, you have credits and the cap isn't passed, and cuts the
terminal when any of them fails; a terminal lasts at most 12 hours. Your Settings page on sochen.dev lists
every ticket, connect, disconnect and cut.

The screen is drawn in a sandboxed frame with no network and no access to the app. Text from your
computer is untrusted: clipboard writes, window titles and links that hide their address are removed, and
a link shows its real address and asks before it opens.

## Not in this version

Sochen-paid models on the computer, a screen pane, a browser tool for agents, and agents starting
computers. Agents can't use your Sochen sign-in or start a computer.

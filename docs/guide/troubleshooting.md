# Troubleshooting

On Linux, starting the app from a terminal (`sochen-board` for the .deb
or .rpm, or the AppImage's path) shows its log lines, which start with
`[sochen]`. They never hold a token.

## Windows says "Windows protected your PC"

The build is not code-signed. Click **More info**, check the app name,
then **Run anyway**. Check the file against `SHA256SUMS` first if you
like (see [Install](install.md#check-a-download)).

## The AppImage does not start: libfuse.so.2

AppImages need FUSE 2: `sudo apt install libfuse2t64` (Ubuntu 24.04 and
later), `sudo apt install libfuse2` (older Ubuntu, Debian),
`sudo dnf install fuse-libs` (Fedora), `sudo pacman -S fuse2` (Arch). Or
run it with `--appimage-extract-and-run`. Also check it is executable:
`chmod +x sochen-board-*.AppImage`.

## The AppImage closes at once on Ubuntu 24.04

Ubuntu 24.04 and later restrict the user namespaces Chromium's sandbox
uses, and an AppImage brings no AppArmor profile; the terminal shows a
message about the SUID sandbox. Either install the .deb, which installs
its own AppArmor profile, or start the AppImage with `--no-sandbox`
(this turns off Chromium's sandbox for the app's windows, which only ever
load the app's own pages and your local dev servers).

## No tray icon on GNOME

GNOME needs the AppIndicator extension ("AppIndicator and KStatusNotifierItem
Support"; Ubuntu ships it). Without it, open the window from the
applications menu or with `Ctrl Shift Space`.

## No keyring on Linux

Integrations will not save a token, and teams stay off, until a keyring
is running: GNOME Keyring or KWallet. Install one (for example
`sudo apt install gnome-keyring`), log out and in, and make sure it is
unlocked. If you run one but the app still does not find it (common on
desktops other than GNOME and KDE), tell it which to use when starting
it: `sochen-board --password-store=gnome-libsecret`, or
`--password-store=kwallet6` (`kwallet5` on Plasma 5).

Where no keyring can run (a server, a minimal desktop), the Integrations
and Team pages offer **Use a fixed key on this computer**: one choice for
both, after which tokens and team keys are saved with a fixed key, so
anyone who can read your files could read them. The pages say so while it
is on.

## "Git is not installed"

Every task runs in its own git worktree, so Sochen Board needs the `git`
program. Install it ([downloads](https://git-scm.com/downloads), or
`sudo apt install git` / `sudo dnf install git`), then add the repo
again. If it is installed but not found, it is not on the `PATH` the app
was started with: start the app again after signing out and in.

"This repo has no commits yet" means the folder was just `git init`-ed:
make a first commit there, since each task branches from it.

## An agent shows "Not installed"

The app looks for the CLI on the `PATH` it was started with, plus the
usual install folders. On Linux it also asks your login shell for its
`PATH` once when it starts (`$SHELL -ilc`, for at most 3 seconds), so
CLIs installed through nvm, fnm, volta, asdf, npm's global prefix or
`~/.local/bin` are found even when you start it from the applications
menu. A CLI you installed after starting the app may not be found: click
**Refresh** in Agents and settings, or quit and start the app again. If
your shell's startup files set `PATH` only for interactive terminals in
a way the app cannot see, start it from a terminal: it then inherits that
terminal's `PATH`.

## Claude Code asks to log in, or bills per token

Run `claude` in a terminal and sign in there. Sochen Board never handles
your login, and removes `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from
agents' environment so they use your subscription. The "(API key)"
entries in the agent list are for API keys only.

## The tests never go green

Green needs exit code 0 and at least one test that ran. A suite that
prints no count, or runs nothing, is "unclear", which holds the queue.
Set the command yourself in `.sochen.json` at the repo root:
`{ "test": "pnpm test" }`. The task's workspace shows the last run's
output and the reason.

## Merge says the checkout has uncommitted changes

Merge lands on the branch you have checked out and will not mix with
uncommitted work. Commit or stash in your checkout, then merge.

## The passkey prompt says no key answered

On Windows, set up Windows Hello (Settings → Accounts → Sign-in options)
or plug in a security key. On Linux, plug in a FIDO2 security key and
touch it when it blinks. Until a key is registered you can type the
task's name instead; see [Approvals and passkeys](approvals.md).

## Notifications on Linux have no buttons

Buttons need a `notify-send` that knows `--action` (libnotify 0.7.10 or
later; on Debian and Ubuntu, `sudo apt install libnotify-bin`). Without
it, notifications still show and you answer in the app.

## Check for updates says it could not reach GitHub

The app talks to `github.com` directly (through your system's proxy
settings, if any). Check that you can open
https://github.com/sochen-dev/sochen-board/releases in a browser. A failed
check waits a day before the next; **Check now** tries at once. A
download that does not match its checksum or signature is thrown away and
never installed.

## The shortcut does nothing

Another app may own `Ctrl Shift Space`; the log says
`shortcut … not available`. The popup is also on the tray icon.

## The window flickers, goes blank or draws garbage

Some graphics drivers, often on older laptops, do not get on with
Chromium's use of the graphics card. In **Agents and settings**, turn off
**Draw with the graphics card** and start Sochen Board again: it then
draws in software. If the window will not open far enough to reach the
setting, add `"hardwareAcceleration": false` to `settings.json` in the
app's data folder (`%APPDATA%\Sochen Board` on Windows,
`~/.config/Sochen Board` on Linux).

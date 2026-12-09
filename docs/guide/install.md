# Install

Downloads are on the [releases page](https://github.com/sochen-dev/sochen-board/releases).
Pick the file for your system:

| System | File |
|---|---|
| Windows 10 or 11, x64 | `sochen-board-<version>-setup-x64.exe` (installer) or `sochen-board-<version>-win-x64-portable.zip` |
| Any Linux, x64 or arm64 | `sochen-board-<version>-x86_64.AppImage` or `-arm64.AppImage` |
| Debian, Ubuntu and relatives | `sochen-board_<version>_amd64.deb` or `_arm64.deb` |
| Fedora, openSUSE, RHEL and relatives | `sochen-board-<version>.x86_64.rpm` or `.aarch64.rpm` |

You also need:

- **Git.** Every task runs in its own git worktree. On Windows, install
  [Git for Windows](https://git-scm.com/downloads); on Linux, your
  package manager has it (`sudo apt install git`, `sudo dnf install git`).
  Without it, Setup and Repos say "Git is not installed" with a link to
  the download page. A repo needs at least one commit, since each task
  branches from it: after `git init`, make a first commit.
- **At least one agent.** Sochen Board runs the agent CLIs you already
  have, so install and sign in to at least one of them: see
  [Sign in to your agents](agents.md).

## Windows

1. Run `sochen-board-<version>-setup-x64.exe`.
2. If Windows shows **Windows protected your PC**, the build you have is
   not signed. Click **More info**, check that the app is Sochen Board,
   then click **Run anyway**. (A signed build shows its publisher
   instead.)
3. The installer installs for you only, with no administrator prompt, in
   `%LOCALAPPDATA%\Programs\Sochen Board` unless you pick another folder.
   It always adds Sochen Board to the Start menu; tick **Also put a
   shortcut on the desktop** if you want one.
4. Sochen Board starts in the tray (by the clock) and opens its window.

The **portable zip** needs no install: unpack it anywhere and run
`Sochen Board.exe`. It does not update itself, and Windows notification
buttons need the Start menu shortcut the installer makes.

## Linux: AppImage

```sh
chmod +x sochen-board-<version>-x86_64.AppImage
./sochen-board-<version>-x86_64.AppImage
```

- AppImages need FUSE 2. If it says `dlopen(): error loading libfuse.so.2`,
  install it: `sudo apt install libfuse2t64` (Ubuntu 24.04 and later),
  `sudo apt install libfuse2` (older Ubuntu, Debian), `sudo dnf install
  fuse-libs` (Fedora), `sudo pacman -S fuse2` (Arch). Or run it without
  FUSE: `./sochen-board-<version>-x86_64.AppImage --appimage-extract-and-run`.
- The AppImage adds no menu entry by itself. Use your AppImage manager, or
  the .deb or .rpm, if you want one.
- On Ubuntu 24.04 and later, see [Troubleshooting](troubleshooting.md#the-appimage-closes-at-once-on-ubuntu-2404)
  if it closes at once with a message about the sandbox.

## Linux: .deb

```sh
sudo apt install ./sochen-board_<version>_amd64.deb
```

It installs to `/opt/Sochen Board`, adds `sochen-board` to your `PATH`
and Sochen Board to your applications menu (under Development), and
installs an AppArmor profile where the system uses one.

## Linux: .rpm

```sh
sudo dnf install ./sochen-board-<version>.x86_64.rpm     # Fedora, RHEL
sudo zypper install ./sochen-board-<version>.x86_64.rpm  # openSUSE
```

## On GNOME

GNOME shows tray icons only with the AppIndicator extension (Ubuntu has
it already; elsewhere install "AppIndicator and KStatusNotifierItem
Support"). Without it, open the window from the applications menu, or
press `Ctrl Shift Space` for the popup.

## Start at login

Off until you turn it on in **Agents and settings → Settings → Start at
login**. Then Sochen Board starts in the tray when you log in, without
opening its window.

- **Windows installer:** it is registered as a Windows startup app.
- **Linux:** it writes `~/.config/autostart/sochen-board.desktop`
  (`$XDG_CONFIG_HOME/autostart` when that is set), pointing at the
  AppImage you started it from or at the installed program, and deletes
  it when you turn it off. If you move the AppImage, turn it off and on
  again.
- **Portable zip:** not offered, because the folder can be moved.

## Updates

Update checks are on by default: the first-run setup (or, if you skip it,
a notice) says so and lets you turn them off. You can change it any time
in **Agents and settings → Settings → Check for updates**. What a check
sends is in [Privacy](privacy.md).

- **Windows installer and AppImage:** with checks on, a new version
  downloads in the background, is checked against its published SHA-512,
  and installs when you quit, or at once with **Restart to update** (a
  bar at the top of the app, Settings and the tray menu).
- **.deb and .rpm:** the app does not update itself, but tells you when a
  new version is out and links the releases page. Download the new
  package and install it the same way; your settings are kept.
- **Portable zip:** the same notice; download the new zip and replace the
  folder.

The version you run is under **Agents and settings → Settings →
Version**. The app's folder holds `LICENSE` (Apache-2.0), `NOTICE` and
`THIRD-PARTY-NOTICES.txt`, the licenses of what it includes (React, the
Geist fonts, the packages the main process runs). **Releases** next to the
version opens the releases page, and **Open source licences** opens
`THIRD-PARTY-NOTICES.txt`.

## Check a download

Each release has a `SHA256SUMS` file, and `SHA256SUMS.asc` when it was
signed.

```sh
sha256sum -c SHA256SUMS --ignore-missing
gpg --verify SHA256SUMS.asc SHA256SUMS   # if the release has SHA256SUMS.asc
# Built by this repository's release workflow (needs the GitHub CLI):
gh attestation verify <file> --repo sochen-dev/sochen-board
```

Every file in a release, `SHA256SUMS` included, carries a build provenance
attestation. If the Windows build was not code-signed, the release notes
say so. See [Releasing](../release.md).

On Windows, in PowerShell: `Get-FileHash .\sochen-board-<version>-setup-x64.exe`
and compare the hash with the line for that file in `SHA256SUMS`.

## Uninstall

- **Windows:** Settings → Apps → Installed apps → Sochen Board →
  Uninstall. It asks whether to remove your data as well (settings, the
  local history, connected-service tokens, team keys, recordings). Task
  worktrees in `%LOCALAPPDATA%\sochen\wt` are kept either way, because
  they may hold work you have not merged.
- **.deb:** `sudo apt remove sochen-board`. **.rpm:** `sudo dnf remove sochen-board`.
- **AppImage or zip:** delete the file or folder.

**Claude Code hooks.** If you turned on **Claude Code sessions from my
terminal**, Sochen Board added hooks to `~/.claude/settings.json`. The
Windows uninstaller takes them out (only Sochen Board's, keeping a
backup in `settings.json.sochen-backup`). On Linux and with the portable
zip, turn that setting off before you uninstall, or take them out from a
terminal before you remove the program:

```sh
sochen-board --remove-claude-hooks                              # .deb, .rpm
./sochen-board-<version>-x86_64.AppImage --remove-claude-hooks  # AppImage
& '.\Sochen Board.exe' --remove-claude-hooks                    # portable zip, PowerShell
```

A package's removal script runs as root and cannot know whose settings
to edit, so it leaves them. Hooks left behind are harmless: each one
checks that Sochen Board is still installed and otherwise does nothing.

On Linux, and after a Windows uninstall where you kept your data, it
stays in these folders; delete them to remove it:

| | Linux | Windows |
|---|---|---|
| Settings, local history, tokens | `~/.config/Sochen Board` | `%APPDATA%\Sochen Board` |
| Recordings and per-task agent files | `~/.sochen` | `%USERPROFILE%\.sochen` |
| Task worktrees | `~/.local/share/sochen/wt` | `%LOCALAPPDATA%\sochen\wt` |
| A downloaded update | `~/.cache/sochen-board-updater` | `%LOCALAPPDATA%\sochen-board-updater` |
| Start at login (if you turned it on) | `~/.config/autostart/sochen-board.desktop` | removed by the uninstaller |

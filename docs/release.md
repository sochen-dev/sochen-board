# Releasing Sochen Board

## What a release publishes

A `v*` tag builds the installers on Windows and Linux and uploads them to a
draft GitHub Release, which a person then publishes. Every file in it is
covered twice:

- **`SHA256SUMS`**, a checksum for every file (and `SHA256SUMS.asc`, a
  detached signature over it, when the maintainers' signing key was
  available to the run).
- **A build provenance attestation** for every file, `SHA256SUMS` included:
  GitHub signs a statement that the file was built by this repository's
  release workflow from that tag. It is keyless (made with the run's own
  identity), so it needs no secret.

Windows code signing (Authenticode) happens only when its signing secrets
exist. When they do not, the release is still built, but never silently:
the run shows a warning, the job summary says so, and the release notes
carry a line that the Windows installer and portable zip are not signed.

### Checking a download

```sh
# The file was built by this repository's release workflow:
gh attestation verify sochen-board-<version>-x86_64.AppImage --repo sochen-dev/sochen-board
# The file is the one in SHA256SUMS (run it next to the downloads):
sha256sum -c SHA256SUMS --ignore-missing
```

`gh attestation verify` also works on `SHA256SUMS` itself. In PowerShell, the
checksum is `Get-FileHash <file>`, compared with the line in `SHA256SUMS`.

## The patch clock

The app is Electron, so it carries Chromium. Chromium security fixes
arrive roughly weekly, and Electron follows with patch releases. The
board's targets:

- **A board release within 7 days** of an Electron patch that fixes a high
  or critical Chromium bug.
- **Within 48 hours** for a fix for a bug that is exploited in the wild.
- **A move to a new Electron major before the pinned line leaves
  support.** Electron supports only its newest few stable majors (the
  [timelines page](https://www.electronjs.org/docs/latest/tutorial/electron-timelines)
  says which).

How it is kept:

- `.github/workflows/electron-watch.yml` runs every Monday (and on demand).
  It reads the version pinned in `apps/desktop/package.json`, asks the npm
  registry for the newest release in the same major line and whether that
  major is still supported, and opens an issue "Electron x.y.z is out" when
  there is a newer one, or updates the open one. It never opens a second.
  `scripts/electron-watch.mjs` is the part that decides.
- When the issue opens, read the Electron release notes, decide which of
  the two clocks above applies, bump `electron` in `apps/desktop/package.json`,
  and release.
- Copies in the field learn of a release through the daily update check;
  an install that cannot update itself, or has the check off, still shows
  how old its build is (Settings → Version) and says so after 60 days.

## Sochen Cloud's client id

`apps/desktop/package.json` has `sochenCloud.clientId`, the public string `sochen-board` (the app is a public
client with PKCE, so there is no secret). A build can override it, for example with
`electron-builder -c.extraMetadata.sochenCloud.clientId=…`. Empty, the Integrations card and the Sochen account
section are hidden and the app never contacts Sochen. A packaged app only ever uses `https://sochen.dev`.

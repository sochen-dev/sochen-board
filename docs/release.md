# Releasing Sochen Board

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

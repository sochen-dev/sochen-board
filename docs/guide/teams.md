# Teams

A team lets a few people see each other's tasks, get warned when two live
tasks touch the same files, and ask each other for a review or a run.
Each person's agents run only on their own computer and plan. Updates go
through a small relay you run yourself, encrypted on each computer; the
relay never sees a team key, a name, a task or a file. The details and
the threat model are in [docs/teams.md](../teams.md).

## Before you start: a keyring (Linux)

Team keys are kept with your system's keyring: DPAPI on Windows, the
Secret Service on Linux, which **GNOME Keyring** or **KWallet** provides.
GNOME and KDE Plasma run one already. On another desktop, install and
start one, for example `sudo apt install gnome-keyring` (or
`sudo dnf install gnome-keyring`), and log out and in again.

Without one, the Team page says so and teams stay off. You can choose
**Use a fixed key on this computer** instead, but then anyone who can read
your files could read your team keys and what teammates share.

## Run a relay

Any machine your teammates can reach will do. It is one Node process and
one SQLite file, and it stores and forwards ciphertext only.

From a checkout of the repository (Node.js 22.13 or later):

```sh
SOCHEN_SYNC_HOST=0.0.0.0 node apps/sync/src/main.mjs
# [sochen-sync] listening on http://0.0.0.0:8787
```

Or with Docker, from the repository root:

```sh
docker build -f apps/sync/Dockerfile -t sochen-sync .
docker run -d --name sochen-sync --restart unless-stopped -p 8787:8787 -v sochen-sync:/data sochen-sync
```

### TLS

Contents are end-to-end encrypted either way; TLS also hides who talks to
which team, and when. Either give the relay a certificate itself:

```sh
SOCHEN_SYNC_HOST=0.0.0.0 SOCHEN_SYNC_TLS_CERT=/etc/sochen/cert.pem SOCHEN_SYNC_TLS_KEY=/etc/sochen/key.pem node apps/sync/src/main.mjs
```

or put it behind a reverse proxy that terminates TLS. The proxy must pass
the path and query through unchanged (they are part of each request's
signature). With Caddy, for example:

```
relay.example.org {
    reverse_proxy 127.0.0.1:8787
}
```

Behind your own proxy, set `SOCHEN_SYNC_TRUST_PROXY=1` so rate limits use
the client's address from `X-Forwarded-For`. Leave it off otherwise.

| Variable | Default | |
|---|---|---|
| `SOCHEN_SYNC_PORT` | `8787` | port |
| `SOCHEN_SYNC_HOST` | `127.0.0.1` (`0.0.0.0` in the container) | address to bind |
| `SOCHEN_SYNC_DB` | `./sochen-sync.db` (`/data/sochen-sync.db` in the container) | the SQLite file |
| `SOCHEN_SYNC_TLS_CERT`, `SOCHEN_SYNC_TLS_KEY` | none | PEM files: serve HTTPS directly |
| `SOCHEN_SYNC_TRUST_PROXY` | off | `1` behind your own proxy |
| `SOCHEN_SYNC_MAX_MEMBERS` | `50` | members per team |
| `SOCHEN_SYNC_TEAM_MB` | `64` | MiB waiting per team |
| `SOCHEN_SYNC_RETENTION_DAYS` | `30` | the longest a message waits |

Check it: `curl https://relay.example.org/v1/health` answers `{"ok":true}`.

## Make and join a team

1. **Make a team:** on **Team** (`Ctrl 6`), **Make a team**: your name, a
   team name and the relay's address, such as `https://relay.example.org`.
2. **Invite:** **Invite someone → Make a code**, and send the code yourself
   through a channel you trust. It works once and expires after a day;
   anyone who gets it first can join. Your teammate gets the team key
   when your app next sees their hello, so keep Sochen Board running (or
   open it again) after they join, and within a day of the code
   expiring. A code you revoke, or a hello made after the code expired,
   gets no team key, even if a relay kept the invite.
3. **Join:** your teammate opens Team, **Join with a code**, and pastes it.
4. **Share:** in **Agents and settings → Settings → What your team sees**,
   turn on each repo to share. Every repo is off until you do, and
   the preview shows exactly what goes out.

Shared, per task: its title (only a name you typed in New task, else
"Untitled task"), agent, status, your name, the files it touched,
the test gate's result, its branch and repo. Never prompts, replies,
transcripts or code, unless you send one diff for a review or one prompt
for a teammate to run, and nothing a teammate asks runs until its person
accepts it in Needs you.

If the Team page says **You missed a key change**, this computer was
away while the team key changed more than once and cannot follow on its
own: ask a teammate for a new code, leave the team, and join again.

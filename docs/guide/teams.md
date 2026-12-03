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
transcripts or code, unless you send one diff for a review, one prompt
for a teammate to run, a handoff or a message, each to one teammate,
and nothing a teammate asks runs until its person accepts it in Needs
you.

## Hand a task off

When a teammate should carry on with a task, open it and choose
**Hand off…** (it needs a worktree, and the agent to have finished its
turn). Pick the teammate; the dialog shows exactly what goes, and you
tick each part:

- **Summary**: the task's plan and its agent's last reply, which you can
  edit before it goes.
- **The repo and base commit**: the repo's folder name, its team tag
  (so their app can find their clone) and the commit the task started
  from.
- **The diff**: everything the task changed since then, new files
  included. It goes only with the base commit it applies to.
- **A note**, and, off unless you tick it, **the task's first prompt**.

Nothing else goes: no transcript, no commands, no folder paths. It is
sealed to that teammate alone, like a review request. A handoff may be at
most 290 KB once sealed (the relay's limit); a bigger diff is refused
with a message saying so, and you can untick it, commit and push the
work, and hand off the summary and base instead.

Your task stays: its header says "handing off to Sam…", then "handed off
to Sam" or "Sam declined the handoff". Carry on with it, or discard it.

**On their side** the handoff waits in Needs you: who, the summary, the
base commit, and the whole diff: every file, and every line in a
scrolling view. Files that steer agents or run code are called out first,
under a warning line: agent instruction files (`CLAUDE.md`, `AGENTS.md`,
`GEMINI.md`, `.cursorrules` and the like), agent and workflow settings
(`.claude/`, `.codex/`, `.gemini/`, `.mcp.json`, `.sochen/`), CI
workflows, git hooks, `package.json`, `Makefile`, build and test config,
and any symlink. Read them: the diff is applied as it is, your agent
reads those files, and the test gate runs the repo's tests after the
first turn, so accepting is running a teammate's code. Nothing starts
until they choose **Accept and start**, after picking:

- **Their copy of the repo**: the one whose `origin` matches comes first,
  then one with the same folder name; any repo they added can be picked.
- **Their agent**, and its permissions. Any of their agents can be
  picked, including one that runs only when they drive it: accepting is
  their own start.
- **The first prompt**, shown in full and editable. Everything the sender
  wrote is inside it in a fenced block, marked as theirs. It goes as the
  accepting person's prompt.

The new task gets its own worktree at the sender's base commit, with the
diff applied, uncommitted. If that commit is not in their copy, the app
says so and offers **Fetch origin and accept** (a `git fetch origin` in
their copy, nothing more); if it is still missing, they ask the sender to
push it. If the diff does not apply, nothing is started. **Decline** sends
back only the answer.

## Messages

The [inbox](inbox.md) carries short messages between you, your agents
and your teammates: **Message…** on a teammate (Team page), on a
teammate's task (Teammates' tasks), or in the inbox. A message to a
teammate is sealed to them alone; one from your agent waits for your
**Send** first. A teammate's message to one of your tasks, from them or
from their agent, always waits for your **Deliver** in Needs you, and
reaches the agent only between turns, fenced as their words. When you
deliver it, drop it, or it is refused, they are told which.

If the Team page says **You missed a key change**, this computer was
away while the team key changed more than once and cannot follow on its
own: ask a teammate for a new code, leave the team, and join again.

## Post-quantum protection

Teams made with Sochen Board 0.1.1 or later are post-quantum from the
start: team keys, messages for one teammate and every signature use
ML-KEM-768 with X25519 and ML-DSA-65 with Ed25519, so a quantum computer
later on cannot open what was recorded today. Their codes start
`sochen-team-2.`; Sochen Board 0.1.0 says that is not a team code, and the
code stays unused until your teammate updates and pastes it again.

A team made with 0.1.0 keeps working as it did while anyone in it is on
0.1.0. Its Team page says, for example, **2 members need to update for
post-quantum protection**, and marks who, under Members. Nothing else
changes until then: you still see their tasks and send them reviews,
runs, handoffs and messages. Messages between members who have updated
are post-quantum already.

When the last one updates, one of you makes a new team key on its own
(no one has to do anything; if the one whose turn it is is away, the next
one does it a minute later) and the page says **Post-quantum** under This
team. It then asks you to **compare fingerprints once more**: the new
ones, under Members, cover the post-quantum keys too, and those keys
reached you the old way, before the switch. Read them out with each
teammate, as when they joined. If the page says a switch **did not
match**, a teammate switched for a member list or keys that differ from
yours: this computer stays as it is so nobody is cut off; check that
everyone has updated and remove anyone you do not recognise.

From then on the team takes nothing the old way, and there is no
going back: a computer put back on 0.1.0 would see nothing new from the
team. A code made before the switch and used with 0.1.0 afterwards does
not let anyone in; the inviter's Team page says so, and the person needs
0.1.1 and a new code.

One member who never updates keeps the team on the old way; so can a
relay that lists someone nobody has heard from. The page shows who; the
team's owner can remove them.

The relay needs no update for this: a 0.1.0 relay carries post-quantum
teams too. What is and is not post-quantum, and why, is in
[the threat model](../teams.md#post-quantum-protection).

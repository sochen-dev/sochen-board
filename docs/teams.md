# Teams

A team lets a few people see each other's agents at work, notice when two
tasks are about to edit the same files, and ask each other for a review or
to run something. Each person still runs their own agents, on their own
computer and their own plan. Nothing is pooled, and nobody's subscription is
used by anyone else.

## How it works

- **A relay you run.** Teammates' apps exchange updates through a small
  relay (`apps/sync`, see its [README](../apps/sync/README.md)). It is one
  Node process and one SQLite file; any machine your team can reach will do.
  Sochen Board connects to it only after you make or join a team, and only
  to the address you gave.
- **Make a team.** Team, Make a team: your name, a team name and the relay's
  address. The team key is made on your computer.
- **Invite.** Make a code for one person and send it yourself, through a
  channel you trust. It works once and expires after a day.
- **Share, per repo.** In Settings, What your team sees: each repo is off
  until you turn it on, and the preview shows exactly what is sent.
- **Review.** From a finished task's workspace, Ask for a review: another
  agent here (read-only, in the task's worktree), or a teammate.
- **Borrow an agent.** On the Team page, ask a teammate to run a prompt in
  one of your repos.
- **Hand a task off.** From a task's workspace, Hand off…: a teammate
  carries on with it, in their own worktree at the same base commit, with
  its diff applied, if they accept.
- **Messages.** The inbox carries short messages between you, your agents
  and teammates (and their agents). See [the inbox](guide/inbox.md).
- **Leave or remove.** Leaving, or being removed by the team's owner,
  deletes your data on the relay; the others get a new team key.

## What is shared

For each task in a repo you chose to share, teammates see:

| Field | Example |
| --- | --- |
| title | the name you typed in New task, such as Retry with backoff; "Untitled task" if you named it nothing |
| agent | Claude Code |
| status | working, waiting, done… |
| owner | your name in the team |
| touched file paths | `src/retry.mjs` |
| test gate result | green, 12/12 |
| branch | `sochen/retry-backoff` |
| repo | its folder name, and a tag that lets teammates' apps match the same repo |
| since | when the status began |

Never: prompts, replies, plans, transcripts, diffs, commands, test output,
folder paths, or anything else about the session. A task you did not name
is named on this computer from its prompt's first sentence (or its issue's
title), and that name is private text too: teammates see "Untitled task"
instead (`test/team-share.test.mjs` derives a name from a marked prompt
and checks it stays home). A review request carries the task the same way. The list is built field
by field in `apps/desktop/main/team-share.mjs`, so a new session field stays
home unless someone adds it there on purpose; `test/team-share.test.mjs`
plants a marker in every private field and checks none of them comes out.

One item at a time can go to one teammate on purpose:

- **A review request** sends that task's diff to the teammate you picked.
- **A run request** sends the prompt you wrote for them.
- **What comes back** is only what they choose to send after their task
  finishes: the review's text, or a patch and its branch name. You save
  the patch where you choose.
- **A handoff** sends only the parts you tick in its preview: a summary
  (the task's plan and its agent's last reply, which you can edit), the
  repo's folder name, its tag and the commit the task started from, the
  task's diff (only with that commit), a note, and, if you tick it, the
  task's first prompt. Never its transcript, commands or folder paths.
  At most 290 KB once sealed; a bigger one is refused before it is sent.
  What comes back is only "accepted" or "declined".
- **A message** carries its text, whether a person or an agent wrote it,
  and, for an agent's, the agent's name and its task's id and title
  (only a name you typed; otherwise "Untitled task"), and which of their
  tasks it is for, if any. What comes back about it is only what became
  of it: delivered, dropped, refused (with the reason) or failed.

Each of these is sealed to that one teammate's own key (X25519), not
under the team key, and names them inside the signature: other members
cannot read it, even one who runs the relay, and a relay that hands it
to someone else gets it refused. Requests from versions before this was
added are ignored; everyone in a team should update.

## Nothing runs without the person whose computer it is

A teammate's request lands in your Needs you. Nothing starts until you
accept it there (not from the tray popup, a notification or a timeline
row). Then your own default agent runs it on this computer, with your own
CLI and login, in its own worktree, in your copy of the repo, and only one
you share with the team (matched by its tag, else its folder name; a repo
you do not share is never a target); a review runs read-only. Nothing is
sent back until you choose Send. Declining, or keeping the result, sends
nothing but the answer.

A handoff waits the same way, and starts nothing until you pick your copy
of the repo and your agent, read its whole diff and its first prompt (the
sender's words fenced inside it, marked as theirs) and choose Accept and
start. That start is yours (your agent's own rules count it as you
driving it); the new task gets its own worktree at the sender's base
commit, with their diff applied. A missing base commit is fetched from
your `origin` only when you choose Fetch origin and accept.

The diff is not fenced: it is the sender's code, applied as it is.
Accepting it is running a teammate's code on your computer: your agent
reads the files it changes (a `CLAUDE.md` or `AGENTS.md` it adds is
loaded as project instructions), and the test gate runs the repo's tests
after the first turn. So the accept form shows every file and every line
of it, and calls out, with a warning line, the files that steer agents or
run code: agent instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`,
`.cursorrules` and the like), agent and workflow settings (`.claude/`,
`.codex/`, `.gemini/`, `.mcp.json`, `.sochen/`), CI workflows, git hooks,
`package.json`, `Makefile`, build and test config, and every symlink.
`git apply` still refuses what it always does (paths outside the
worktree, anything in `.git`, writes through a symlink).

A teammate's message to one of your tasks, from them or from their
agent, waits in Needs you for Deliver or Drop, and reaches the agent only
between turns, fenced as their words. An agent that runs only when you
drive it never takes a message from any agent. A teammate can write only
to tasks in repos you share; a message for any other task comes to you.
Nothing your own agents write leaves your computer until you choose Send.

Only a request, a handoff or a message waiting for you interrupts you.
Answers and results from teammates wait in the tray's digest, and quiet
hours and muted projects apply as usual. None of these is answered from
a notification, the tray or the pill: only in the main window.

## The conflict radar

When two live tasks in the same repo have touched the same files, both rows
on the timeline, the inspector and the workspace say so, with the other
task's owner. Your own tasks are compared with each other too, team or not.
Teammates' repos are matched by a tag made from the repo's `origin` remote
and the team id, so the remote's address is never sent; a repo without a
remote only matches on this computer.

## Threat model

Plainly, what each party can and cannot do.

**The relay (and whoever runs or breaks into it) can see:** the random team
id; each member's two public keys (Ed25519 to sign, X25519 to receive team
keys); who is the owner; when each member joined; when each message was
sent, by whom, to whom (everyone, or one member), and how big it is; when
members read; the addresses requests come from. From sizes and timing it
can guess when someone is busy.

**It cannot see:** names, team names, task titles, file paths, branches,
test results, prompts, diffs, reviews, patches, handoffs (their summary,
base commit or diff) or inbox messages. Messages for everyone are
AES-256-GCM under a team key that is made on members' computers and never
sent to it; messages for one member (requests, handoffs, inbox messages,
answers, results) are sealed to that member's X25519 key, so a member
who also runs the relay reads none that were not for them. It can see
that one member sent another something, and how big it was: a handoff
with a diff is larger than a message.
An invite holds no team key: it holds a one-time key, sealed with a secret
that travels only in the code you pass on; the relay keeps a hash of a
separate half of that secret, which cannot open the invite.

**It cannot forge:** every message is signed inside the ciphertext by its
sender's Ed25519 key, so it cannot pass one member's message off as
another's or write one of its own. Every request to it is signed over the
method, path, body hash, time and a nonce, so a captured request cannot be
replayed (five-minute window, nonces remembered).

**It cannot add a teammate:** a key the relay lists becomes a teammate only
once this computer has opened a message that key signed under the newest
team key, and the relay never holds a team key, not even in an invite. A
key nobody has heard from is shown as "not heard from yet" and never
receives a team key.

**It cannot replay a teammate's message to undo something:** each message
carries the time its sender signed. A teammate's announced state (who they
are, what they share) only moves forward, so an older copy sent again is
ignored; each request, answer and result counts once (the last 2,000 are
remembered with the team, past restarts and dismissals), and one older
than 30 days is refused.

**What it can still do:** refuse service, delay or drop messages, show you
an old member list (which can only make you trust fewer people), and keep
ciphertext longer than it says.

**Removing someone** deletes their messages and invites on the relay and
makes a new team key, wrapped to each remaining teammate's X25519 key and
signed by whoever made it. Their old key still opens anything they already
downloaded; it opens nothing sent afterwards. Open invites keep working:
they carry no team key, and a joiner is handed the newest one.

**Who may make a new key.** Any current teammate may rotate, but a key is
taken only if it is exactly one generation ahead of the newest key this
computer holds, or of the same generation (two teammates rotated at once;
every member then sends with the same one, picked by its id). A key
further ahead is refused, so nobody can plant a key that outranks the next
rotation. Each key remembers who wrapped it to this computer. When a
member is removed or leaves, every key they wrapped is discarded and the
rotation that follows replaces it, so a key they slipped to one teammate
before going stops being used. Until that rotation arrives, nothing is
sent under a discarded key. Each time a new key arrives, this computer
looks at the member list before it sends anything under it, so a key a
removed member planted at the same generation is gone before it could
win the tie.

**Missing a key change.** A computer that was offline through one
rotation and then gets a key two generations ahead refuses it, as it
would any key planted further ahead, and cannot catch up on its own. The
Team page then says "You missed a key change; ask a teammate for a new
invite code"; leave the team and join again with a new code. A joiner
takes the generation of their first team key on the inviter's word, so
it is provisional: the first rotation from any other teammate sets it,
even if it is lower (an inviter could have made the number up), and
until then the inviter's number is not used as a floor if the inviter is
removed. A teammate who sends a joiner a false key in that window can
still keep the joiner from following the team; the notice says so, and
a new invite fixes it.

**Your computer** keeps its private keys, the team keys and what teammates
shared in one file encrypted with the operating system's protection for app
secrets (Electron's safeStorage: DPAPI on Windows, the desktop keyring on
Linux). On Linux without a keyring, teams stay off unless you choose, on
the Team page (or the Integrations page: it is one choice for both), to
keep these secrets with a fixed key instead; the page then says so. Anyone
who can read your files could read them that way.

**An invite code** is a secret: anyone who gets it before your teammate
does can join once. Send it through a channel you trust, check the
fingerprint on the Team page with the person, and remove anyone you do
not recognise.

**How an invite works once, even if it leaks later.** The code opens the
invite the relay holds, and the invite holds a one-time key, never the
team key. The joiner says hello under that key, signed with their own
key. Only the person who made the invite holds the one-time key: on the
first such hello they trust the joiner, wrap the current team key to the
joiner's X25519 key, and forget the one-time key. So a code and invite
that leak after use (old chat history, a relay that kept the invite) open
nothing: a hello under that key is ignored, and the relay alone cannot
add a member. The joiner gets the team key once the inviter's app has
seen the hello, so the inviter's app has to come online once after the
code is used, and within a day of the code's expiry: after that the
one-time key is forgotten. A hello the joiner signed after the code
expired is not welcomed, and neither is one under a code revoked on the
inviter's computer, even if the relay did not hear the revoke or kept
the invite anyway. We chose this over rotating the team key after each join:
rotation would also keep a leaked invite from opening later traffic, but
the invite would still carry the key that was current until then.

**A teammate, or their agent, cannot make your agent act.** Their
messages to your tasks wait for your Deliver; their handoffs start
nothing until you accept; and what they wrote reaches your agent fenced,
marked as theirs, never as your words. That fence tells the agent whose
words they are; it is not a sandbox, so read what you deliver. What a
teammate's computer names outside the fence (their name, their agent's
label, a task's title, a branch) reaches a prompt as one quoted plain
line, capped in length, with line breaks, control characters and
direction marks taken out, so it cannot pass for the app's own words; a
handoff's title goes inside the fence. A handoff's diff is the exception: it is code, applied as it is, so you
read all of it before you accept (the files that steer agents or run code
are called out), and accepting it is running their code.

**Not covered:** a teammate's own computer, or what they do with what you
shared; traffic analysis by someone watching the network (use TLS to the
relay to hide at least the request details). A repo's tag is the same for
everyone in the team, so a teammate can tell whether you share a repo
whose remote they know.

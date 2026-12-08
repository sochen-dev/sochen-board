# Changelog

## Unreleased

- **@Sochen in Slack.** Mention your Slack app in a thread (Socket Mode, an
  app-level token in your keyring, off until you turn it on) and it shows in
  Needs you: **Start a task from Slack?** with the thread preview, or, in a
  thread that already has a task, a message that always waits for your
  Deliver. Only workspace members can be delivered; guests, external
  authors, bots and unknown authors are shown, never delivered, and edits
  are never delivered. A start from Slack asks before it edits for Claude
  Code and is read-only for other agents. Approvals from a Slack-steered turn
  are answered in the main window only. Optionally, one status message per
  task in its thread, from fixed fields only, never in a shared channel. One
  board per Slack app: a second one is refused. Nothing is replayed while
  the board is closed. See [the guide](docs/guide/slack-mentions.md).

- **Your tests run only once you say so.** Sochen Board runs your repo's
  test command after every turn, outside any sandbox, and an agent can edit
  where that command comes from. Now the first time a repo's command is
  seen, and whenever it changes, it waits in Needs you with the exact
  command (**Run it** or **Don't run**) and is not run. Until you answer,
  the turn reads "tests not run: the test command needs your OK", never
  green, and the next queued prompt waits. Your answer is kept per repo in
  the app's data folder. Because earlier versions did not keep the command
  they ran, every repo asks once after you update.
- **What the earlier agent left is fenced.** When a fresh agent takes over a
  task, the summary of the last agent's session (which can hold a web page
  or a log it read) now sits inside a fence it cannot close, marked as a
  record and not as instructions, with your own prompt after it.
## 0.1.1

- **Teams are hybrid post-quantum.** Each computer gets ML-KEM-768 and
  ML-DSA-65 keys next to its X25519 and Ed25519 ones. In a new team,
  every team key wrapped to a member and every message for one member
  uses ML-KEM-768 with X25519, and every signature inside a message is
  ML-DSA-65 with Ed25519, checked both ways. A joiner's post-quantum keys
  are taken only when their inviter's vouch and their own hello, each
  signed both ways, agree on them, and fingerprints now cover all four
  public keys.
  Content stays AES-256-GCM. See [the threat model](docs/teams.md#post-quantum-protection).
- **Teams made with 0.1.0 upgrade themselves.** They keep working with
  members still on 0.1.0, and the Team page says how many need to update
  for post-quantum protection. Once everyone has, the team switches to a
  new key sent only the post-quantum way, made for the members everyone
  counts (or nobody switches), and from then on refuses anything sent the
  old way. Their members' post-quantum keys were exchanged the old way,
  so the Team page then asks everyone to compare fingerprints again.
- **Invite codes from post-quantum teams** start `sochen-team-2.`;
  0.1.0 refuses them before they are used.
- **The relay** takes invites up to 16 KiB. A 0.1.0 relay keeps working:
  invites from 0.1.1 stay under its 8 KiB.
- **A tour in the app.** The 88-second video of Sochen Board on demo
  data opens from the first setup step (**Watch the 90-second tour**) and
  from Settings, next to Version. It ships with the app (3.7 MB), is read
  only when the player opens, never plays on its own, and lists what it
  shows beside it, each part a place to jump to. The pages' server now
  answers byte ranges, so the video can seek.

## 0.1.0

The first release: many coding agents on your own subscriptions, a test
gate before the next prompt, approvals from Needs you, the tray or a
notification, a passkey for merges, workflows and factories,
integrations, and teams through a relay you run yourself, end-to-end
encrypted. Windows and Linux.

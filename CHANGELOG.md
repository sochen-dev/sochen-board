# Changelog

## 0.1.1

- **Teams are hybrid post-quantum.** Each computer gets ML-KEM-768 and
  ML-DSA-65 keys next to its X25519 and Ed25519 ones. In a new team,
  every team key wrapped to a member and every message for one member
  uses ML-KEM-768 with X25519, and every signature inside a message is
  ML-DSA-65 with Ed25519; both of each pair must be broken to break it.
  Content stays AES-256-GCM. See [the threat model](docs/teams.md#post-quantum-protection).
- **Teams made with 0.1.0 upgrade themselves.** They keep working with
  members still on 0.1.0, and the Team page says how many need to update
  for post-quantum protection. Once everyone has, the team switches to a
  new key sent only the post-quantum way, and from then on refuses
  anything sent the old way.
- **Invite codes from post-quantum teams** start `sochen-team-2.`;
  0.1.0 refuses them before they are used.
- **The relay** takes invites up to 16 KiB. A 0.1.0 relay keeps working:
  invites from 0.1.1 stay under its 8 KiB.

## 0.1.0

The first release: many coding agents on your own subscriptions, a test
gate before the next prompt, approvals from Needs you, the tray or a
notification, a passkey for merges, workflows and factories,
integrations, and teams through a relay you run yourself, end-to-end
encrypted. Windows and Linux.

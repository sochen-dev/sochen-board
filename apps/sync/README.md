# @sochen/sync: the team relay

Teams in Sochen Board share a little about their tasks (see
[docs/teams.md](../../docs/teams.md)). Their apps exchange those updates
through this relay, which you run yourself. It is one Node process and one
SQLite file, and it only ever stores and forwards ciphertext: everything is
sealed on members' own computers with a team key the relay never sees.

- **No accounts.** A team is a random id; a member is an Ed25519 public key.
  Every request is signed (method, path, a hash of the body, the time and a
  nonce); a request more than five minutes off the relay's clock, or one it
  has seen before, is refused. These signatures stay Ed25519 while what
  members seal is hybrid post-quantum; `src/protocol.mjs` says why.
- **A mailbox per team.** Messages wait until every member has read past
  them (each member's cursor), or 30 days, then are deleted. Apps wait for
  new messages with a long poll of up to 30 seconds.
- **Limits.** 320 KiB per request, 300 KiB per message, 64 MiB waiting per
  team, 16 KiB per invite, 50 members, 20 open invites, and a rate limit per key and per
  address.
- **Leaving deletes.** A member who leaves, or is removed by the team's
  owner, takes their messages, the messages addressed to them and their
  invites with them. The last member out deletes the team.
- **No logs of contents.** It prints the address it listens on and, if
  something breaks, an error code. No request log, no analytics.

## Run it yourself

Any machine your teammates can reach works: a box in the office, a home
server, a virtual machine at any provider. You need Node.js 22.13 or later,
or a container runtime.

```sh
# From a checkout of this repository
node apps/sync/src/main.mjs
# [sochen-sync] listening on http://127.0.0.1:8787

# Or in a container
docker build -f apps/sync/Dockerfile -t sochen-sync .
docker run -d --name sochen-sync -p 8787:8787 -v sochen-sync:/data sochen-sync
```

Put it behind TLS. Contents are end-to-end encrypted either way, but TLS
keeps the request metadata (who talks to which team, and when) away from
the network in between. Either give it a certificate itself:

```sh
SOCHEN_SYNC_HOST=0.0.0.0 SOCHEN_SYNC_TLS_CERT=cert.pem SOCHEN_SYNC_TLS_KEY=key.pem node apps/sync/src/main.mjs
```

or run any reverse proxy in front of it. The proxy must pass the request
path and query through unchanged (they are part of the signature); serving
the relay under a path prefix is fine as long as the prefix is not
stripped. Set `SOCHEN_SYNC_TRUST_PROXY=1` only behind your own proxy, so
rate limits use the client's address from `X-Forwarded-For`: the last
entry, the one your proxy appends (earlier entries are whatever the client
sent). The proxy must append to the header, not pass it through alone.
Without the setting the header is ignored and the socket's address
counts.

| Variable | Default | |
| --- | --- | --- |
| `SOCHEN_SYNC_PORT` | `8787` | port |
| `SOCHEN_SYNC_HOST` | `127.0.0.1` (`0.0.0.0` in the container) | address to bind |
| `SOCHEN_SYNC_DB` | `./sochen-sync.db` (`/data/sochen-sync.db` in the container) | the SQLite file |
| `SOCHEN_SYNC_TLS_CERT`, `SOCHEN_SYNC_TLS_KEY` | none | PEM files; serve HTTPS directly |
| `SOCHEN_SYNC_TRUST_PROXY` | off | `1` to rate-limit by the last `X-Forwarded-For` entry |
| `SOCHEN_SYNC_MAX_MEMBERS` | `50` | members per team |
| `SOCHEN_SYNC_TEAM_MB` | `64` | MiB waiting per team |
| `SOCHEN_SYNC_RETENTION_DAYS` | `30` | the longest a message waits |

Then, in Sochen Board, open Team, choose Make a team and give it the
relay's address (for example `https://relay.example.org`). Backing up the
SQLite file is optional: it holds only ciphertext waiting to be read, and
the apps publish their state again.

## The API

All bodies are JSON. Every route but `/v1/health` needs the signature
headers `x-sochen-key`, `x-sochen-time`, `x-sochen-nonce` and
`x-sochen-sig` (see `src/protocol.mjs`).

| Route | Who | |
| --- | --- | --- |
| `GET /v1/health` | anyone | `{ ok: true }` |
| `POST /v1/teams` `{ team, box }` | anyone | create a team; the signer is its owner |
| `GET /v1/teams/:team/members` | members | keys, box keys, joined, owner |
| `DELETE /v1/teams/:team/members/:key` | that member, or the owner | leave, or remove someone |
| `POST /v1/teams/:team/invites` `{ id, auth, blob, ttlMs? }` | members | open a one-time invite; `auth` is a sha256 of its server half |
| `GET /v1/teams/:team/invites` | members | open invites: id, who made it, expiry |
| `DELETE /v1/teams/:team/invites/:id` | whoever made it, or the owner | revoke it |
| `POST /v1/teams/:team/join` `{ invite, auth, box }` | anyone with the invite | join once; returns the sealed blob |
| `POST /v1/teams/:team/messages` `{ to?, blob }` | members | post to everyone, or to one member |
| `GET /v1/teams/:team/messages?after=N&wait=S` | members | what came after `N`, waiting up to `S` seconds |

```sh
pnpm --filter sync test
```

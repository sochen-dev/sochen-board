# @sochen/integrations

The services a person connects to Sochen Board, behind one small
interface. Every request goes from the person's computer straight to the
service, with the person's own token. There is no server of ours in
between, and nothing is sent anywhere else.

## The interface

Each connector is made with `connect(id, { config, token })` and has:

| | |
|---|---|
| `test()` | Whose token it is, and its scopes where the service says. |
| `sources` | Things that can become tasks: `list(params)` and `get(ref)`. `promptFor(item)` turns an item into a task's first prompt: title, links, text, notes and, for an error, the stack. |
| `signals` | Numbers to read: `read(params)` → `{ value, detail }`. |
| `actions` | Posts back: `run(params, { key, check })`. `dedupe` says how a retry can tell whether an earlier try already landed. |

## Connectors

| Service | Auth | Sources | Signals | Actions |
|---|---|---|---|---|
| GitHub | Personal access token, `Authorization: Bearer`, `X-GitHub-Api-Version: 2022-11-28` | Open issues by label (`GET /repos/{o}/{r}/issues`, Link paging; pull requests skipped), with their labels | A pull request's checks: check runs and commit statuses of its head commit | Comment on an issue or pull request (`POST …/issues/{n}/comments`), found again by a hidden marker |
| Linear | Personal API key, `Authorization: <key>` | Open issues by team key and label (GraphQL `issues`, cursor paging), with their labels | | Comment (`commentCreate` with an id derived from the post's key); move to a status (`issueUpdate`) |
| Sentry | Auth token, `Authorization: Bearer`; sentry.io, us.sentry.io, de.sentry.io or self-hosted | Unresolved issues of a project, optionally a release (`GET /api/0/organizations/{org}/issues/`); an issue with the stack of its recommended event | New issues first seen in a release (`firstRelease:`) | |
| PostHog | Personal API key, `Authorization: Bearer`; us.posthog.com, eu.posthog.com or self-hosted | | A saved insight (`GET …/insights/{id}/?refresh=blocking`), a HogQL query (`POST …/query/`), a feature flag (`GET …/feature_flags/?key=`) | |
| HubSpot | Private app token, `Authorization: Bearer` | Tickets and deals (`GET /crm/v3/objects/…`, `paging.next.after`), with their notes and a ticket's deals' notes | | Add a note to a ticket or deal (`POST /crm/v3/objects/notes`, association 228 or 214), found again by its ref |
| Slack | An incoming webhook address, or a bot token (`chat:write`) | | | Post to the channel (webhook, or `chat.postMessage` with the post's tag in metadata) |

Each connector's file cites the documentation it follows.

## What every request gets

`http.mjs`, on Node's own `fetch`:

- **Hosts.** https only, to the connector's own hosts (plain http only to
  this machine, for tests). A next-page link is checked like any address.
  Redirects are not followed, so a token never travels to another host.
- **Time.** A timeout on every request (15 s by default).
- **Rate limits.** A 429, or GitHub's 403 with its rate-limit headers, is
  waited out: `Retry-After` (seconds or a date), GitHub's and Sentry's
  reset time, or Linear's. A wait longer than a minute becomes an error
  that says when to try again.
- **Retries.** Reads are retried with back-off after a 5xx or a dropped
  connection. Writes are not: a write that timed out or got a 5xx may have
  happened, and the error says so (`notSent: false`).
- **Redaction.** Errors and log lines never hold a token, even when a
  service echoes one back: the token itself, a webhook's path, anything
  shaped like a known token, and auth headers are removed.

## Posts that are never doubled

`Deliveries` keeps two receipts per post in the local store: an intent,
committed before the request, and a receipt once the service answered.
A post that finds its own intent may have gone out, so it asks the
service first (the GitHub marker, the Linear comment id, the HubSpot ref,
Slack's message metadata). A Slack webhook cannot be asked: such a post
is not repeated and is reported as maybe sent. An error that proves
nothing was sent clears the intent.

## What a post says

`runMessage` and `needMessage` build a post from the fields the person
ticked, and read nothing else. The task text, the agent's reply, a test
command and a permission's command are not ticked until the person ticks
them. `createRunNotifier` posts a workflow's `notify` entries with the
fields both the workflow names and the person allows.

## Tests

`node --test`, against local fake servers (`test/fake-service.mjs`) that
answer with the shapes the services document. No test calls a real
service or needs a token.

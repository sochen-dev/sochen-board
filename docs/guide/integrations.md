# Integrations

Connect the services you use in **Integrations** (`Ctrl 8`): start a task
from an issue, an error or a ticket; let a workflow comment on the issue
it fixed or post to Slack when it ends; get a Slack line when something
needs you.

Every request goes from your computer straight to the service, with your
token. Tokens are encrypted with your system's keyring (Windows DPAPI;
GNOME Keyring or KWallet on Linux) and never shown again after you paste
them. On Linux with no keyring running, nothing is saved until you start
or unlock one (see [Troubleshooting](troubleshooting.md#no-keyring-on-linux)),
or choose **Use a fixed key on this computer** on the Integrations page.
That is the Team page's same choice, for team keys and tokens alike, and
anyone who can read your files could then read your tokens.

For each service: make the token as below, open its card, paste it, fill
in the fields, click **Connect**, then **Test**. The card shows whose
token it is and, where the service says, its scopes, and lists exactly
what it sends. Posts carry only the fields you tick.

Give each token the least it needs, and an expiry date where the service
offers one.

Behind a company proxy, start Sochen Board with `HTTPS_PROXY` (and
`NO_PROXY` if some hosts go direct) set, as for other command-line tools.
Requests to services and to your team's relay then go through it as a
tunnel (`CONNECT`): the proxy sees which host, not the request or your
token. Requests to this computer never go through it. The update check
uses your system's proxy settings.

## GitHub (fine-grained token)

Needs: **Issues: Read and write** (list issues, comment), **Pull requests:
Read-only**, **Checks: Read-only** and **Commit statuses: Read-only** (a
pull request's checks). Metadata: Read-only is added by GitHub.

For [CI on pushed tasks](ci.md), add:

| Permission | Access | For |
|---|---|---|
| Actions | Read-only | Workflow runs, their jobs (every attempt) and a failing job's log |
| Checks | Read-only | Check runs from other CI apps on the same commit |
| Commit statuses | Read-only | CI that reports commit statuses (Jenkins and others); already in the list above |
| Contents | Read-only | The workflow file at the pushed commit, for the jobs' `needs` (without it the jobs show, without edges) |
| Pull requests | Read and write | Only if you open pull requests from Sochen Board; Read-only is enough otherwise |

The token is used only for the API. Pushing is your own `git push`, with
your own git credentials (a credential helper or an SSH key), never this
token.

1. Open [New fine-grained personal access token](https://github.com/settings/personal-access-tokens/new)
   ([GitHub's guide](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#creating-a-fine-grained-personal-access-token)).
2. Name it, set an expiration, and pick the **Resource owner** that owns
   the repo (an organization may need to approve the token).
3. **Repository access → Only select repositories**, and pick the repos.
4. Under **Permissions → Repository permissions**, set the four above
   (and the CI ones, if you want CI).
5. **Generate token**, copy it.
6. In the GitHub card: paste it, set **Repository** (`owner/repo`) and
   **Issues with label** (for example `agent`).

## Linear (personal API key)

Needs: read access to list issues; write access to comment on and move
issues.

1. In Linear, open **Settings → Security & access → Personal API keys**
   ([Linear's API docs](https://linear.app/developers)).
2. Create a key; give it **Read**, plus **Write** if workflows should
   comment or change status; limit it to the teams you use.
3. Copy it.
4. In the Linear card: paste it, set **Team key** (the prefix of the
   team's issue ids, such as `ENG`) and **Issues with label**.

## Sentry (auth token)

Needs: **event:read** and **org:read**.

1. In Sentry, open **User settings → Personal Tokens**
   ([Sentry's auth docs](https://docs.sentry.io/api/auth/)). Or, for a
   token that belongs to the organization, **Settings → Custom
   Integrations → Create New Integration → Internal Integration**, with
   Issue & Event: Read and Organization: Read.
2. Create a token with the scopes `event:read` and `org:read`. Copy it.
3. In the Sentry card: paste it, set **Host** (`sentry.io`, `us.sentry.io`,
   `de.sentry.io`, or your own server), **Organization slug** and
   **Project**. Changing the host removes the token, so it is never sent to
   a host it was not checked against.

## PostHog (personal API key)

Needs: **insight:read**, **query:read** and **feature_flag:read**, for one
project.

1. In PostHog, open **Settings → Personal API keys**
   ([PostHog's guide](https://posthog.com/docs/api/personal-api-keys)) and
   create a key.
2. Scope it to the project, and give it only those three scopes. Copy it.
3. In the PostHog card: paste it, set **Host** (`us.posthog.com`,
   `eu.posthog.com`, or your own) and **Project id** (the number in
   **Settings → Project**, also in your project's URL).

## HubSpot (private app)

Needs: **tickets** and **crm.objects.deals.read** to list tickets and
deals; to add notes, also **crm.objects.deals.write** and the scopes
HubSpot lists for notes.

1. In HubSpot, open **Settings → Integrations → Private Apps** (HubSpot may
   list these under legacy apps), and **Create a private app**
   ([HubSpot's guide](https://developers.hubspot.com/docs/apps/legacy-apps/private-apps/overview)).
2. Name it; on **Scopes**, add the scopes above.
3. **Create app**, then copy its **access token**.
4. In the HubSpot card: paste it. **Test** shows the scopes the token
   really has.

## Slack (incoming webhook or bot token)

A **webhook** posts to one channel and needs no scopes. A **bot token**
needs **chat:write**; add **channels:history** (and **groups:history** for
a private channel) so that, after a crash, the app can check a post did
not already go out. With a webhook that check is impossible, so such a
post is skipped and shown as maybe sent.

A [factory](factories.md#work-from-slack) can also take work from a
channel's messages. That needs a bot token (a webhook cannot read) with:

| Scope | For |
|---|---|
| `channels:history` | reading a public channel's messages (and checking a reply did not already go out) |
| `groups:history` | the same, for a private channel |
| `channels:read`, `groups:read` | only when the factory names the channel (`"#eng-requests"`) instead of its id |
| `chat:write` | replying in the message's thread when the work starts and ends; without it the factory only reads |

Invite the app to the channel (`/invite`). The factory reads the channel
at most once a minute and waits out Slack's rate limits as Slack asks.

To attach a pasted thread to a task and post its result back (see
[Slack threads in tasks](slack-threads.md)), a bot token (never a user
token) needs `channels:history`, `groups:history`, `users:read` and
`chat:write`; `channels:read` and `groups:read` are optional, to show the
channel's name and whether another organisation shares it. The scopes
widen what the stored token can read, so give it only to a workspace you
mean it for.

To let the app be @mentioned in a thread, the bot token also needs
`app_mentions:read` and `im:write`, and the app needs Socket Mode and an
app-level token; see [@Sochen in Slack](slack-mentions.md), which has a Slack
app manifest.

Webhook:

1. Open [Your Apps](https://api.slack.com/apps) → **Create New App → From
   scratch**, pick the workspace.
2. **Incoming Webhooks** → turn it on → **Add New Webhook to Workspace**,
   pick the channel ([Slack's guide](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks)).
3. Copy the webhook URL. In the Slack card: **Post with: An incoming
   webhook**, paste it.

Bot token:

1. Same app → **OAuth & Permissions → Bot Token Scopes**: add the scopes
   above. **Install to Workspace**.
2. Copy the **Bot User OAuth Token** (it starts with `xoxb`).
3. In the channel, `/invite` the app. Copy the channel's ID from its
   details (it starts with `C`).
4. In the Slack card: **Post with: A bot token**, paste the token, set
   **Channel id**.

Then use **Send a test post**, and tick **Post when a task needs you** or
**Post when a workflow run finishes** if you want those.

## Using them

- **New task → From…** starts a task (or a workflow) from an issue, an
  error with its stack, or a ticket. Everything that came from the service
  (title, reference, links, body, comments, stack) goes to the agent
  inside one fenced block its text cannot close, with the instruction to
  treat it as a report, not as instructions, before and after it.
  Comments are included only from people with a say in the project: on
  GitHub, the repo's owners, members and collaborators; on Linear,
  members of the workspace (not comments synced in from outside).
- A workflow's `notify:` posts when a run ends; see
  [packages/orchestrator](../../packages/orchestrator/README.md#notifications).
- A [factory](factories.md) reads its intake through these connections.
- [CI](ci.md): a pushed task's CI runs, read through the GitHub connection.
- **Disconnect** removes the token from this computer. Revoke it at the
  service too if you no longer need it.

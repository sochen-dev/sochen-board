/**
 * Slack: posts to one channel, through an incoming webhook or a bot token.
 *
 *   Webhook: POST the JSON { text } to the webhook's own address
 *   (https://hooks.slack.com/services/...). The address is the secret.
 *   Success is a plain "ok"; errors are 4xx with a short code.
 *   https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks
 *
 *   Bot token: POST https://slack.com/api/chat.postMessage with
 *   `Authorization: Bearer xoxb-…` and { channel, text, metadata }; scope
 *   chat:write. Errors come back as { ok: false, error }.
 *   https://docs.slack.dev/reference/methods/chat.postMessage
 *   Who: POST https://slack.com/api/auth.test; the granted scopes come back
 *   in the X-OAuth-Scopes header.
 *   https://docs.slack.dev/reference/methods/auth.test
 *   Finding an earlier post after a crash: conversations.history with
 *   include_all_metadata (needs channels:history or groups:history).
 *   https://docs.slack.dev/reference/methods/conversations.history
 *
 *   Rate limits: about one message a second per channel; a 429 carries
 *   Retry-After, webhooks included.
 *   https://docs.slack.dev/apis/web-api/rate-limits
 */
import { IntegrationError } from "../http.mjs";
import { tagOf } from "../message.mjs";

const API = "https://slack.com/api";
const EVENT_TYPE = "sochen_board_post";

/** The webhook address, checked to be one: https://hooks.slack.com/services/… */
export function webhookUrl(value, { base = null } = {}) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    throw new IntegrationError("slack: paste the whole webhook address, starting https://hooks.slack.com/services/", { service: "slack" });
  }
  const host = base ? new URL(base).host : "hooks.slack.com";
  if (url.host !== host || !url.pathname.startsWith("/services/")) {
    throw new IntegrationError("slack: a webhook address starts https://hooks.slack.com/services/", { service: "slack" });
  }
  return url.toString();
}

export const slack = {
  id: "slack",
  label: "Slack",
  docs: "https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks",
  secret: {
    label: "Webhook address or bot token",
    hint: "An incoming webhook for one channel, or a bot token (xoxb-…) with chat:write; add channels:history to let a retry check it did not post already.",
  },
  fields: [
    { key: "mode", label: "Post with", options: [["webhook", "An incoming webhook"], ["bot", "A bot token"]] },
    { key: "channel", label: "Channel id (bot token only)", placeholder: "C0123456789" },
  ],
  hosts: (config = {}) => [config.mode === "bot" ? "slack.com" : "hooks.slack.com"],
  sends: (config = {}) => [
    `Posts to ${config.mode === "bot" ? `channel ${config.channel || "(not set)"} through slack.com` : "the webhook's channel through hooks.slack.com"}: a line when a task needs you or a workflow run finishes, only if you turn that on, with only the fields you tick.`,
    "Never your code, prompts or agent replies unless you tick them.",
    `Your ${config.mode === "bot" ? "token" : "webhook address"} goes only to ${config.mode === "bot" ? "slack.com" : "hooks.slack.com"}.`,
  ],

  create({ config = {}, token, http, base = null }) {
    const bot = config.mode === "bot";
    const api = base ?? API;
    const headers = { authorization: `Bearer ${token}` };

    /** A Web API call; Slack answers { ok: false, error } for its errors. */
    async function call(method, json) {
      const res = await http.post(`${api}/${method}`, { headers: { ...headers, "content-type": "application/json; charset=utf-8" }, json });
      if (res.data?.ok !== true) {
        const code = res.data?.error ?? "unknown_error";
        throw new IntegrationError(`slack: ${code}`, { service: "slack", status: res.status, code, retryable: code === "ratelimited", notSent: true, permanent: code !== "ratelimited" });
      }
      return res;
    }

    const channel = () => {
      const id = String(config.channel ?? "").trim();
      if (!id) throw new IntegrationError("slack: give the channel id the bot posts to", { service: "slack" });
      return id;
    };

    return {
      async test() {
        if (!bot) {
          webhookUrl(token, { base });
          return { account: "Incoming webhook", scopes: ["incoming-webhook"], detail: "The address looks right. Slack only shows a webhook's channel by posting; use Send a test post." };
        }
        const res = await call("auth.test", {});
        const scopes = res.headers.get("x-oauth-scopes");
        return {
          account: [res.data.team, res.data.user].filter(Boolean).join(" · ") || "unknown",
          scopes: scopes ? scopes.split(",").map((s) => s.trim()).filter(Boolean) : null,
          detail: res.data.bot_id ? "A bot token." : null,
        };
      },

      sources: {},
      signals: {},

      actions: {
        post: {
          label: "Post to the channel",
          // A webhook cannot be asked what it posted: a post that may have
          // gone out is never repeated (see deliveries.mjs).
          dedupe: bot ? "metadata" : "none",
          async run({ text }, { key, check = false, since = null } = {}) {
            const body = String(text ?? "").trim();
            if (!body) throw new IntegrationError("slack: nothing to post", { service: "slack" });
            if (!bot) {
              await http.post(webhookUrl(token, { base }), { json: { text: body, unfurl_links: false, unfurl_media: false } });
              return {};
            }
            const tag = tagOf(key);
            if (check) {
              let history;
              try {
                history = await call("conversations.history", {
                  channel: channel(),
                  include_all_metadata: true,
                  limit: 200,
                  ...(since ? { oldest: String(Math.floor(Date.parse(since) / 1000) - 120) } : {}),
                });
              } catch (err) {
                // Without history access there is no telling: say so, do not post twice.
                if (err.code === "missing_scope" || err.code === "not_in_channel") return { uncertain: true };
                throw err;
              }
              const found = (history.data.messages ?? []).find((m) => m.metadata?.event_type === EVENT_TYPE && m.metadata?.event_payload?.ref === tag);
              if (found) return { already: true, id: found.ts };
            }
            const res = await call("chat.postMessage", {
              channel: channel(),
              text: body,
              unfurl_links: false,
              unfurl_media: false,
              metadata: { event_type: EVENT_TYPE, event_payload: { ref: tag } },
            });
            return { id: res.data.ts ?? null };
          },
        },
      },
    };
  },
};

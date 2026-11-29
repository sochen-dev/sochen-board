/**
 * Linear, through its GraphQL API at https://api.linear.app/graphql.
 *
 *   Auth: a personal API key, sent as `Authorization: <key>` (no "Bearer";
 *   that is for OAuth tokens).
 *   https://linear.app/developers/graphql
 *
 *   Issues: `issues(first, after, filter)` with `pageInfo { hasNextPage
 *   endCursor }`; filters on team key, label name and state type.
 *   https://linear.app/developers/pagination
 *   https://linear.app/developers/filtering
 *
 *   Writes: `issueUpdate(id, input: { stateId })` (the id may be an
 *   identifier such as ENG-123) and `commentCreate(input: { id, issueId,
 *   body })`. CommentCreateInput takes an optional `id` in UUID v4 format;
 *   we derive it from the post's idempotency key, so a retried post either
 *   finds its comment already there or creates exactly that one.
 *   Schema: https://github.com/linear/linear/blob/master/packages/sdk/src/schema.graphql
 *
 *   Rate limits: HTTP 429 with Retry-After, and RATELIMITED in
 *   errors[].extensions.code.
 *   https://linear.app/developers/rate-limiting
 */
import { IntegrationError } from "../http.mjs";
import { uuidOf } from "../message.mjs";

const API = "https://api.linear.app/graphql";
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,9}-\d+$/;

const ISSUE_FIELDS = "id identifier title url priorityLabel state { name type } labels { nodes { name } } assignee { name }";

export const linear = {
  id: "linear",
  label: "Linear",
  docs: "https://linear.app/developers",
  secret: {
    label: "Personal API key",
    hint: "Settings → Security & access → Personal API keys. Read access lists issues; write access comments and moves them.",
  },
  fields: [
    { key: "team", label: "Team key", placeholder: "ENG" },
    { key: "label", label: "Issues with label", placeholder: "agent" },
  ],
  hosts: () => ["api.linear.app"],
  sends: () => [
    "Reads issues and their comments from api.linear.app.",
    "Comments on an issue or moves it to another status only when a workflow says to, with the fields you tick.",
    "Your key goes only to api.linear.app.",
  ],

  create({ token, http, base = API }) {
    const headers = { authorization: token };

    async function gql(query, variables = {}) {
      const res = await http.post(base, { headers, json: { query, variables } });
      const errors = res.data?.errors;
      if (Array.isArray(errors) && errors.length) {
        const limited = errors.some((e) => e?.extensions?.code === "RATELIMITED");
        const message = errors.map((e) => e?.message).filter(Boolean).join("; ") || "the request failed";
        throw new IntegrationError(http.redact(`linear: ${message}`), {
          service: "linear",
          status: res.status,
          code: errors[0]?.extensions?.code ?? null,
          retryable: limited,
          notSent: true,
          permanent: !limited,
        });
      }
      return res.data?.data ?? {};
    }

    const issueId = (ref) => {
      const id = String(ref ?? "").trim();
      if (!IDENTIFIER.test(id) && !/^[0-9a-f-]{36}$/i.test(id)) throw new IntegrationError("linear: name the issue by its identifier, such as ENG-123", { service: "linear" });
      return id;
    };

    return {
      async test() {
        const data = await gql("query { viewer { id name email } organization { name urlKey } }");
        return {
          account: [data.viewer?.name, data.viewer?.email].filter(Boolean).join(" · ") || "unknown",
          scopes: null,
          detail: data.organization?.name ? `Workspace ${data.organization.name}. What the key may do is set on the key itself.` : null,
        };
      },

      sources: {
        issues: {
          label: "Issues by team and label",
          params: ["team", "label"],
          async list({ team = null, label = null, limit = 50 } = {}) {
            const filter = { state: { type: { nin: ["completed", "canceled"] } } };
            if (team) filter.team = { key: { eq: String(team).trim().toUpperCase() } };
            if (label) filter.labels = { name: { eq: label } };
            const out = [];
            let after = null;
            do {
              const data = await gql(
                `query Issues($first: Int!, $after: String, $filter: IssueFilter) {
                  issues(first: $first, after: $after, filter: $filter) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } }
                }`,
                { first: Math.min(100, limit), after, filter },
              );
              for (const issue of data.issues?.nodes ?? []) {
                out.push({
                  ref: issue.identifier,
                  title: issue.title,
                  url: issue.url,
                  meta: [issue.state?.name, issue.priorityLabel, issue.labels?.nodes?.map((l) => l.name).join(", ")].filter(Boolean),
                  labels: (issue.labels?.nodes ?? []).map((l) => l?.name).filter(Boolean),
                });
              }
              after = data.issues?.pageInfo?.hasNextPage ? data.issues.pageInfo.endCursor : null;
            } while (after && out.length < limit);
            return out.slice(0, limit);
          },
          async get(ref) {
            const data = await gql(
              `query Issue($id: String!) {
                issue(id: $id) { ${ISSUE_FIELDS} description comments(first: 20) { nodes { body user { name } } } }
              }`,
              { id: issueId(ref) },
            );
            const issue = data.issue;
            if (!issue) throw new IntegrationError("linear: there is no such issue", { service: "linear" });
            // Comments synced in from outside the workspace (a customer through an
            // integration) have no workspace user; only members' comments reach the prompt.
            const said = (issue.comments?.nodes ?? []).filter((c) => c?.user);
            return {
              service: "Linear",
              ref: issue.identifier,
              title: issue.title,
              url: issue.url,
              links: [issue.url],
              meta: [issue.state?.name, issue.priorityLabel, issue.labels?.nodes?.map((l) => l.name).join(", ")].filter(Boolean),
              body: issue.description ?? "",
              comments: said.map((c) => ({ author: c.user.name ?? "someone", body: c.body ?? "" })),
            };
          },
        },
      },

      signals: {},

      actions: {
        comment: {
          label: "Comment on an issue",
          dedupe: "id",
          async run({ ref, body }, { key, check = false } = {}) {
            const id = uuidOf(key);
            if (check) {
              const found = await gql("query Comment($id: String!) { comment(id: $id) { id url } }", { id }).catch(() => null);
              if (found?.comment) return { already: true, url: found.comment.url ?? null, id };
            }
            const issue = (await gql("query Issue($id: String!) { issue(id: $id) { id } }", { id: issueId(ref) })).issue;
            if (!issue) throw new IntegrationError("linear: there is no such issue", { service: "linear" });
            try {
              const data = await gql(
                "mutation Comment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id url } } }",
                { input: { id, issueId: issue.id, body } },
              );
              return { url: data.commentCreate?.comment?.url ?? null, id };
            } catch (err) {
              // The same id twice: it is there from an earlier try.
              const found = await gql("query Comment($id: String!) { comment(id: $id) { id url } }", { id }).catch(() => null);
              if (found?.comment) return { already: true, url: found.comment.url ?? null, id };
              throw err;
            }
          },
        },
        setState: {
          label: "Move an issue to a status",
          dedupe: "natural",
          async run({ ref, state }) {
            const data = await gql(
              "query Issue($id: String!) { issue(id: $id) { id identifier state { id name } team { states { nodes { id name type } } } } }",
              { id: issueId(ref) },
            );
            const issue = data.issue;
            if (!issue) throw new IntegrationError("linear: there is no such issue", { service: "linear" });
            const want = String(state ?? "").trim().toLowerCase();
            const states = issue.team?.states?.nodes ?? [];
            const target = states.find((s) => s.name.toLowerCase() === want) ?? states.find((s) => s.type === want);
            if (!target) throw new IntegrationError(`linear: the team has no status "${state}"; it has ${states.map((s) => s.name).join(", ")}`, { service: "linear" });
            if (issue.state?.id === target.id) return { already: true, state: target.name };
            await gql("mutation Move($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }", { id: issue.id, input: { stateId: target.id } });
            return { state: target.name };
          },
        },
      },
    };
  },
};

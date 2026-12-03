/**
 * GitHub, through its REST API.
 *
 *   Auth: a personal access token (fine-grained or classic) as
 *   `Authorization: Bearer <token>`, with `X-GitHub-Api-Version: 2022-11-28`
 *   (supported until March 2028).
 *   https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api
 *   https://docs.github.com/en/rest/about-the-rest-api/api-versions
 *
 *   Who: GET /user; classic tokens list their scopes in X-OAuth-Scopes.
 *   https://docs.github.com/en/rest/users/users#get-the-authenticated-user
 *   https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps
 *
 *   Issues by label: GET /repos/{owner}/{repo}/issues?labels=&state=open,
 *   paged with the Link header. Pull requests come back too (they carry a
 *   `pull_request` key) and are skipped.
 *   https://docs.github.com/en/rest/issues/issues#list-repository-issues
 *   https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api
 *
 *   PR checks: GET /repos/{owner}/{repo}/pulls/{n} for the head commit, then
 *   GET .../commits/{sha}/check-runs and GET .../commits/{sha}/status.
 *   https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference
 *   https://docs.github.com/en/rest/commits/statuses#get-the-combined-status-for-a-specific-reference
 *
 *   Comments (issues and pull requests alike):
 *   GET/POST /repos/{owner}/{repo}/issues/{n}/comments
 *   https://docs.github.com/en/rest/issues/comments
 *   A task's prompt takes only comments whose `author_association` is
 *   OWNER, MEMBER or COLLABORATOR (people with a say in the repo).
 *   https://docs.github.com/en/graphql/reference/enums#commentauthorassociation
 *
 *   Rate limits: 403 or 429 with retry-after, or x-ratelimit-remaining: 0
 *   and x-ratelimit-reset (http.mjs waits for either).
 *   https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
 */
import { IntegrationError, linkNext } from "../http.mjs";
import { tagOf } from "../message.mjs";

const API = "https://api.github.com";
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REF = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;

/** Who may write into a task's prompt through a comment. */
const TRUSTED_COMMENTERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const marker = (key) => `<!-- sochen-board:${tagOf(key)} -->`;

function repoOf(value) {
  const repo = String(value ?? "").trim();
  if (!REPO.test(repo)) throw new IntegrationError("github: name the repository as owner/repo", { service: "github" });
  return repo;
}

/** "owner/repo#12" → { repo, number }. */
export function parseRef(ref) {
  const m = REF.exec(String(ref ?? "").trim());
  if (!m) throw new IntegrationError("github: name the issue as owner/repo#12", { service: "github" });
  return { repo: m[1], number: Number(m[2]) };
}

export const github = {
  id: "github",
  label: "GitHub",
  docs: "https://docs.github.com/en/rest",
  secret: {
    label: "Personal access token",
    hint: "A fine-grained token for the repos you pick: Issues read and write, Pull requests read, Checks read, Commit statuses read. For CI on pushed tasks also Actions read and Contents read; Pull requests write only if you open pull requests from Sochen Board.",
  },
  fields: [
    { key: "repo", label: "Repository", placeholder: "owner/repo" },
    { key: "label", label: "Issues with label", placeholder: "agent" },
  ],
  hosts: () => ["api.github.com"],
  sends: () => [
    "Reads issues, their comments, and check results of pull requests from api.github.com.",
    "Posts a comment on an issue or pull request only when a workflow says to, with the fields you tick.",
    "For tasks you push: reads their CI runs, jobs and workflow file, and a failing job's log when you ask for it. GitHub hands the log out from its log storage at a signed address, which is read without your token. Opens a pull request only when you click for one.",
    "Your token goes only to api.github.com.",
  ],

  create({ token, http, base = API }) {
    const headers = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", authorization: `Bearer ${token}` };
    const get = (path, query) => http.get(path.startsWith("http") ? path : `${base}${path}`, { headers, query });
    const repoPath = (repo) => `/repos/${repo.split("/").map(encodeURIComponent).join("/")}`;

    /** Follow Link rel="next" until `limit` items. */
    async function* pages(path, query) {
      let next = `${base}${path}`;
      let first = true;
      while (next) {
        const res = await get(next, first ? query : null);
        first = false;
        yield res.data ?? [];
        next = linkNext(res.headers.get("link"));
      }
    }

    async function comments(repo, number, { max = 1_000 } = {}) {
      const out = [];
      for await (const page of pages(`${repoPath(repo)}/issues/${number}/comments`, { per_page: 100 })) {
        out.push(...page);
        if (out.length >= max) break;
      }
      return out;
    }

    return {
      async test() {
        const res = await get("/user");
        const scopes = res.headers.get("x-oauth-scopes");
        return {
          account: res.data?.login ?? "unknown",
          scopes: scopes === null ? null : scopes.split(",").map((s) => s.trim()).filter(Boolean),
          detail: scopes === null ? "A fine-grained token: its permissions are set on the token itself." : "A classic token.",
        };
      },

      sources: {
        issues: {
          label: "Issues by label",
          params: ["repo", "label"],
          async list({ repo, label = null, limit = 50 } = {}) {
            const name = repoOf(repo);
            const out = [];
            for await (const page of pages(`${repoPath(name)}/issues`, { state: "open", labels: label || null, per_page: Math.min(100, limit) })) {
              for (const issue of page) {
                if (issue.pull_request) continue;
                out.push({
                  ref: `${name}#${issue.number}`,
                  title: issue.title,
                  url: issue.html_url,
                  meta: [issue.labels?.map((l) => l.name).join(", "), issue.user?.login].filter(Boolean),
                  labels: (issue.labels ?? []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean),
                  updatedAt: issue.updated_at ?? null,
                });
              }
              if (out.length >= limit) break;
            }
            return out.slice(0, limit);
          },
          async get(ref) {
            const { repo, number } = parseRef(ref);
            const issue = (await get(`${repoPath(repo)}/issues/${number}`)).data;
            // Anyone can comment on a public issue; only people with a say in the repo reach the prompt.
            const said = (await comments(repo, number, { max: 100 })).filter((c) => TRUSTED_COMMENTERS.has(c.author_association)).slice(-20);
            return {
              service: "GitHub",
              ref: `${repo}#${number}`,
              title: issue.title,
              url: issue.html_url,
              links: [issue.html_url],
              meta: [issue.state, issue.labels?.map((l) => l.name).join(", ")].filter(Boolean),
              body: issue.body ?? "",
              comments: said.map((c) => ({ author: c.user?.login ?? "someone", body: c.body ?? "" })),
            };
          },
        },
      },

      signals: {
        checks: {
          label: "Pull request checks",
          params: ["repo", "pr"],
          async read({ repo, pr }) {
            const name = repoOf(repo);
            const pull = (await get(`${repoPath(name)}/pulls/${Number(pr)}`)).data;
            const sha = pull?.head?.sha;
            if (!sha) throw new IntegrationError("github: that pull request has no head commit", { service: "github" });
            const runs = [];
            for await (const page of pages(`${repoPath(name)}/commits/${sha}/check-runs`, { per_page: 100 })) runs.push(...(page.check_runs ?? []));
            const combined = (await get(`${repoPath(name)}/commits/${sha}/status`)).data ?? { statuses: [] };
            const failed = runs.filter((r) => ["failure", "timed_out", "cancelled", "action_required", "startup_failure"].includes(r.conclusion)).map((r) => r.name);
            const waiting = runs.filter((r) => r.status !== "completed").map((r) => r.name);
            for (const s of combined.statuses ?? []) {
              if (s.state === "failure" || s.state === "error") failed.push(s.context);
              else if (s.state === "pending") waiting.push(s.context);
            }
            const total = runs.length + (combined.statuses?.length ?? 0);
            const value = !total ? "none" : failed.length ? "failure" : waiting.length ? "pending" : "success";
            return { value, detail: { sha, total, failed, waiting }, url: pull.html_url };
          },
        },
      },

      actions: {
        comment: {
          label: "Comment on an issue or pull request",
          dedupe: "marker",
          async run({ ref, body }, { key, check = false } = {}) {
            const { repo, number } = parseRef(ref);
            const tag = marker(key);
            if (check) {
              const found = (await comments(repo, number)).find((c) => String(c.body ?? "").includes(tag));
              if (found) return { already: true, url: found.html_url, id: String(found.id) };
            }
            const res = await http.post(`${base}${repoPath(repo)}/issues/${number}/comments`, { headers, json: { body: `${body}\n\n${tag}` } });
            return { url: res.data?.html_url ?? null, id: String(res.data?.id ?? "") };
          },
        },
      },
    };
  },
};

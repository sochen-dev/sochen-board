/**
 * GitHub Actions, as a CI provider: the runs, jobs and logs for a commit,
 * read through GitHub's REST API with the person's own token.
 *
 *   Runs for a commit: GET /repos/{owner}/{repo}/actions/runs?head_sha=
 *   https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository
 *
 *   Jobs of a run, every attempt (re-runs too): GET .../actions/runs/{id}/jobs?filter=all
 *   https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run
 *
 *   Check runs from other apps on the same commit: GET .../commits/{sha}/check-runs
 *   https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference
 *
 *   Commit statuses (the older API other CI reports through): GET .../commits/{sha}/status
 *   https://docs.github.com/en/rest/commits/statuses#get-the-combined-status-for-a-specific-reference
 *
 *   The workflow file at that commit, for its jobs' `needs`: GET .../contents/{path}?ref=
 *   https://docs.github.com/en/rest/repos/contents#get-repository-content
 *
 *   A job's log: GET .../actions/jobs/{id}/logs answers 302 with a short-lived
 *   signed address on GitHub's log storage. That address is read without the
 *   token (the signature is the permission), from hosts named by pattern,
 *   and only its last part is kept.
 *   https://docs.github.com/en/rest/actions/workflow-jobs#download-job-logs-for-a-workflow-run
 *
 *   Workflows in the repo (does it have CI at all): GET .../actions/workflows
 *   https://docs.github.com/en/rest/actions/workflows#list-repository-workflows
 *
 *   The default branch: GET /repos/{owner}/{repo}
 *   https://docs.github.com/en/rest/repos/repos#get-a-repository
 *
 *   A pull request, only when the person clicks for one: GET/POST .../pulls
 *   https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request
 *
 * Token permissions (fine-grained): Actions read, Checks read, Commit statuses
 * read, Contents read (the workflow file), Metadata read; Pull requests write only to open
 * pull requests. Rate limits are http.mjs's: it waits on 403/429 with
 * GitHub's headers, and the last x-ratelimit-remaining is kept here so the
 * watcher can slow down before it runs out.
 */
import { IntegrationError, createHttp, linkNext } from "../http.mjs";

const API = "https://api.github.com";
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{7,64}$/i;
/** Where GitHub keeps logs; the 302 from the API points at one of these. */
const LOG_HOSTS = [/^[a-z0-9-]+\.blob\.core\.windows\.net$/, /^[a-z0-9-]+\.actions\.githubusercontent\.com$/];
/** A job's log is read for its end only. */
export const LOG_TAIL_BYTES = 512 * 1024;

/** "owner/repo" from a git remote address on github.com, or null. */
export function githubRepoOf(remote) {
  const url = String(remote ?? "").trim();
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::\d+)?\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url);
  return m ? `${m[1]}/${m[2]}` : null;
}

const iso = (v) => (typeof v === "string" && v ? v : null);

/** A workflow run from GitHub's shape to the provider-neutral one. */
export function runOf(r) {
  return {
    id: r.id,
    name: r.name ?? r.display_title ?? "workflow",
    title: r.display_title ?? null,
    path: r.path ?? null,
    attempt: r.run_attempt ?? 1,
    status: r.status ?? null,
    conclusion: r.conclusion ?? null,
    url: r.html_url ?? null,
    event: r.event ?? null,
    branch: r.head_branch ?? null,
    sha: r.head_sha ?? null,
    createdAt: iso(r.created_at),
    startedAt: iso(r.run_started_at) ?? iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

/** A job from GitHub's shape to the provider-neutral one. */
export function jobOf(j) {
  return {
    id: j.id,
    runId: j.run_id ?? null,
    attempt: j.run_attempt ?? 1,
    name: j.name ?? "job",
    status: j.status ?? null,
    conclusion: j.conclusion ?? null,
    startedAt: iso(j.started_at),
    completedAt: iso(j.completed_at),
    url: j.html_url ?? null,
    steps: (j.steps ?? []).map((s) => ({ number: s.number, name: s.name ?? "", status: s.status ?? null, conclusion: s.conclusion ?? null })),
  };
}

function checkOf(c) {
  return {
    id: c.id,
    name: c.name ?? "check",
    app: c.app?.slug ?? null,
    status: c.status ?? null,
    conclusion: c.conclusion ?? null,
    url: c.html_url ?? c.details_url ?? null,
    startedAt: iso(c.started_at),
    completedAt: iso(c.completed_at),
  };
}

/**
 * A commit status (the older API: one state per context) as a check:
 * pending is still running; error is a failure.
 * https://docs.github.com/en/rest/commits/statuses#get-the-combined-status-for-a-specific-reference
 */
function statusOf(st) {
  const done = st.state !== "pending";
  return {
    id: `status:${st.context ?? st.id}`,
    name: st.context ?? "status",
    app: "commit status",
    status: done ? "completed" : "in_progress",
    conclusion: !done ? null : st.state === "success" ? "success" : "failure",
    url: st.target_url ?? null,
    startedAt: iso(st.created_at),
    completedAt: done ? iso(st.updated_at) : null,
  };
}

export const githubActions = {
  id: "github",
  label: "GitHub Actions",
  /** The integration whose token it uses. */
  integration: "github",
  hosts: ["api.github.com"],
  docs: "https://docs.github.com/en/rest/actions",
  repoOf: githubRepoOf,
  /** The permissions a fine-grained token needs, for the guide and the CI tab. */
  permissions: [
    { name: "Actions", access: "read", why: "workflow runs, jobs and logs" },
    { name: "Checks", access: "read", why: "check runs from other CI apps" },
    { name: "Commit statuses", access: "read", why: "CI that reports commit statuses (the older API)" },
    { name: "Contents", access: "read", why: "the workflow file at the pushed commit, for its jobs' needs" },
    { name: "Metadata", access: "read", why: "the repo's default branch" },
    { name: "Pull requests", access: "write", why: "only to open a pull request when you click for one", optional: true },
  ],

  /**
   * @param {object} o
   * @param {string} o.token
   * @param {ReturnType<typeof createHttp>} o.http the API's client
   * @param {ReturnType<typeof createHttp> | null} [o.logs] a client for the log storage hosts; the token is never sent there
   * @param {string} [o.base]
   */
  create({ token, http, logs = null, base = API }) {
    const headers = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", authorization: `Bearer ${token}` };
    const rate = { remaining: null, resetAt: null };
    const note = (res) => {
      const left = res.headers.get("x-ratelimit-remaining");
      const reset = res.headers.get("x-ratelimit-reset");
      if (left !== null && left !== "") rate.remaining = Number(left);
      if (reset) rate.resetAt = Number(reset) * 1000;
      return res;
    };
    const url = (path) => (path.startsWith("http") ? path : `${base}${path}`);
    const get = async (path, query, extra = {}) => note(await http.get(url(path), { headers, query, ...extra }));
    const repoPath = (repo) => {
      if (!REPO.test(String(repo ?? ""))) throw new IntegrationError("github: name the repository as owner/repo", { service: "github" });
      return `/repos/${repo.split("/").map(encodeURIComponent).join("/")}`;
    };
    const shaOf = (sha) => {
      if (!SHA.test(String(sha ?? ""))) throw new IntegrationError("github: that is not a commit id", { service: "github" });
      return String(sha).toLowerCase();
    };

    async function all(path, query, key, max = 500) {
      const out = [];
      let next = url(path);
      let first = true;
      while (next && out.length < max) {
        const res = await get(next, first ? query : null);
        first = false;
        out.push(...(res.data?.[key] ?? []));
        next = linkNext(res.headers.get("link"));
      }
      return out;
    }

    return {
      id: "github",
      label: "GitHub Actions",
      rate,

      /** Workflow runs and other apps' check runs for one commit. */
      async commit(repo, sha) {
        const at = shaOf(sha);
        const runs = (await all(`${repoPath(repo)}/actions/runs`, { head_sha: at, per_page: 100 }, "workflow_runs", 200)).map(runOf);
        // Actions' own jobs are check runs too; only other apps' are listed beside the runs.
        const checks = (await all(`${repoPath(repo)}/commits/${at}/check-runs`, { per_page: 100 }, "check_runs", 300))
          .map(checkOf)
          .filter((c) => c.app !== "github-actions");
        // CI that reports through the older commit status API (Jenkins, some hosted CI): counted the same.
        const combined = (await get(`${repoPath(repo)}/commits/${at}/status`, { per_page: 100 })).data ?? {};
        for (const st of combined.statuses ?? []) checks.push(statusOf(st));
        return { runs, checks };
      },

      /** Every job of a run, from every attempt (a re-run keeps the earlier attempts' jobs). */
      async jobs(repo, runId) {
        return (await all(`${repoPath(repo)}/actions/runs/${Number(runId)}/jobs`, { filter: "all", per_page: 100 }, "jobs", 1000)).map(jobOf);
      },

      async job(repo, jobId) {
        return jobOf((await get(`${repoPath(repo)}/actions/jobs/${Number(jobId)}`)).data ?? {});
      },

      /** The workflow file's text at a commit, or null when it is not one. */
      async workflowFile(repo, path, sha) {
        if (!/^\.github\/workflows\/[A-Za-z0-9_.\-/]+\.ya?ml$/.test(String(path ?? ""))) return null;
        const res = await get(`${repoPath(repo)}/contents/${path.split("/").map(encodeURIComponent).join("/")}`, { ref: shaOf(sha) });
        const d = res.data;
        if (d?.type !== "file" || typeof d.content !== "string") return null;
        return Buffer.from(d.content, d.encoding === "base64" ? "base64" : "utf8").toString("utf8");
      },

      /** The end of a job's log: the API's 302, then the signed address, without the token. */
      async jobLog(repo, jobId, { tailBytes = LOG_TAIL_BYTES } = {}) {
        const res = await get(`${repoPath(repo)}/actions/jobs/${Number(jobId)}/logs`, null, { ok: [200, 302], tailBytes });
        if (res.status === 200) return String(res.text ?? "");
        const where = res.headers.get("location");
        if (!where) throw new IntegrationError("github: the log has no download address", { service: "github" });
        if (!logs) throw new IntegrationError("github: logs cannot be read here", { service: "github" });
        return (await logs.get(where, { tailBytes })).text;
      },

      /** Whether the repo has any workflow, so a gate knows there is CI to wait for. */
      async hasCi(repo) {
        const res = await get(`${repoPath(repo)}/actions/workflows`, { per_page: 1 });
        return Number(res.data?.total_count ?? 0) > 0;
      },

      async defaultBranch(repo) {
        return (await get(repoPath(repo))).data?.default_branch ?? null;
      },

      /** The latest runs on a branch (the Repos page). */
      async latest(repo, branch, { limit = 10 } = {}) {
        const res = await get(`${repoPath(repo)}/actions/runs`, { branch, per_page: Math.min(50, limit), exclude_pull_requests: true });
        return (res.data?.workflow_runs ?? []).map(runOf).slice(0, limit);
      },

      /** An open pull request from `branch`, if there is one. */
      async pullRequestFor(repo, branch) {
        const owner = repo.split("/")[0];
        const res = await get(`${repoPath(repo)}/pulls`, { head: `${owner}:${branch}`, state: "open", per_page: 5 });
        const pr = (Array.isArray(res.data) ? res.data : [])[0];
        return pr ? { number: pr.number, url: pr.html_url } : null;
      },

      /** Open a pull request. Only ever on the person's click. */
      async openPullRequest(repo, { head, base: into, title, body = "" }) {
        const res = note(await http.post(`${base}${repoPath(repo)}/pulls`, { headers, json: { head, base: into, title, body } }));
        return { number: res.data?.number ?? null, url: res.data?.html_url ?? null };
      },
    };
  },

  /** The two clients a connection uses: the API with the token, and log storage, which never gets it. */
  clients({ token, base = null, fetch, sleep, log, timeoutMs, retries }) {
    const hosts = base ? [new URL(base).host] : this.hosts;
    const http = createHttp({ service: "github", hosts, secrets: [token], fetch, sleep, log, timeoutMs, retries });
    // Against a fake, the fake serves the log too; otherwise only GitHub's log storage.
    const logs = createHttp({ service: "github", hosts: base ? hosts : [], hostPatterns: base ? [] : LOG_HOSTS, secrets: [token], fetch, sleep, log, timeoutMs: timeoutMs ?? 30_000, retries });
    return { http, logs };
  },
};

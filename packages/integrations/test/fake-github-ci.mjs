/**
 * A stand-in for GitHub Actions' REST API, on fake-service.mjs: workflow
 * runs, jobs (with attempts), check runs, workflow files, job logs (a 302
 * to a log address, as GitHub answers), workflows, the repo and pull
 * requests, all from one object a test changes as it goes. Invented data
 * only; the shapes follow GitHub's REST docs.
 */
import { fakeService } from "./fake-service.mjs";

/**
 * @param {object} [state]
 * @param {object[]} [state.runs] workflow runs, GitHub's shape (head_sha, status, conclusion, run_attempt, path…)
 * @param {Record<number, object[]>} [state.jobs] run id → its jobs (GitHub's shape, run_attempt on each)
 * @param {object[]} [state.checks] check runs from other apps
 * @param {object[]} [state.statuses] commit statuses (context, state, target_url)
 * @param {Record<string, string>} [state.files] workflow path → its text
 * @param {Record<number, string>} [state.logs] job id → its log
 * @param {number} [state.workflows] how many workflows the repo has
 * @param {string} [state.defaultBranch]
 * @param {object[]} [state.pulls] open pull requests
 * @param {Record<string, string>} [state.headers] extra headers on every answer (rate limits)
 */
export async function fakeGithubCi(state = {}) {
  const s = { runs: [], jobs: {}, checks: [], statuses: [], files: {}, logs: {}, workflows: 1, defaultBranch: "main", pulls: [], headers: {}, ...state };
  const json = (body, extra = {}) => ({ json: body, headers: { ...s.headers, ...extra } });
  const service = await fakeService([
    { method: "GET", path: /^\/user$/, reply: () => json({ login: "ada" }) },
    {
      method: "GET",
      path: /^\/repos\/([^/]+)\/([^/]+)\/actions\/runs$/,
      reply: (req) => {
        let runs = s.runs;
        if (req.query.head_sha) runs = runs.filter((r) => r.head_sha === req.query.head_sha);
        if (req.query.branch) runs = runs.filter((r) => r.head_branch === req.query.branch);
        return json({ total_count: runs.length, workflow_runs: runs });
      },
    },
    { method: "GET", path: /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/jobs$/, reply: (req, m) => json({ total_count: (s.jobs[m[1]] ?? []).length, jobs: s.jobs[m[1]] ?? [] }) },
    {
      method: "GET",
      path: /^\/repos\/[^/]+\/[^/]+\/actions\/jobs\/(\d+)$/,
      reply: (req, m) => {
        const job = Object.values(s.jobs).flat().find((j) => String(j.id) === m[1]);
        return job ? json(job) : { status: 404, json: { message: "Not Found" } };
      },
    },
    // GitHub answers a log request with a redirect to its log storage.
    { method: "GET", path: /^\/repos\/[^/]+\/[^/]+\/actions\/jobs\/(\d+)\/logs$/, reply: (req, m) => ({ status: 302, headers: { location: `${service.base}/logstore/${m[1]}?sig=SIGNED${m[1]}` } }) },
    { method: "GET", path: /^\/logstore\/(\d+)$/, reply: (req, m) => (s.logs[m[1]] === undefined ? { status: 404, text: "gone" } : { text: s.logs[m[1]] }) },
    { method: "GET", path: /^\/repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]+)\/check-runs$/, reply: () => json({ total_count: s.checks.length, check_runs: s.checks }) },
    { method: "GET", path: /^\/repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]+)\/status$/, reply: () => json({ state: s.statuses.some((x) => x.state !== "success") ? "pending" : "success", statuses: s.statuses }) },
    {
      method: "GET",
      path: /^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/,
      reply: (req, m) => {
        const path = decodeURIComponent(m[1]);
        const text = s.files[path];
        if (text === undefined) return { status: 404, json: { message: "Not Found" } };
        return json({ type: "file", encoding: "base64", path, content: Buffer.from(text).toString("base64") });
      },
    },
    { method: "GET", path: /^\/repos\/[^/]+\/[^/]+\/actions\/workflows$/, reply: () => json({ total_count: s.workflows, workflows: [] }) },
    { method: "GET", path: /^\/repos\/[^/]+\/[^/]+\/pulls$/, reply: () => json(s.pulls) },
    {
      method: "POST",
      path: /^\/repos\/([^/]+)\/([^/]+)\/pulls$/,
      reply: (req, m) => {
        const number = 40 + s.pulls.length + 1;
        const pr = { number, html_url: `https://github.com/${m[1]}/${m[2]}/pull/${number}`, head: { ref: req.body?.head }, base: { ref: req.body?.base }, title: req.body?.title };
        s.pulls.push(pr);
        return { status: 201, ...json(pr) };
      },
    },
    { method: "GET", path: /^\/repos\/([^/]+)\/([^/]+)$/, reply: (req, m) => json({ full_name: `${m[1]}/${m[2]}`, default_branch: s.defaultBranch }) },
  ]);
  return { ...service, state: s };
}

const at = (minutes) => new Date(Date.parse("2026-12-01T10:00:00Z") + minutes * 60_000).toISOString();

/** A workflow run in GitHub's shape. */
export function run(id, sha, { name = "CI", path = ".github/workflows/ci.yml", status = "in_progress", conclusion = null, attempt = 1, branch = "sochen/task", event = "push" } = {}) {
  return {
    id, name, display_title: name, path, run_attempt: attempt, status, conclusion, event, head_sha: sha, head_branch: branch,
    html_url: `https://github.com/acme/web/actions/runs/${id}`, created_at: at(0), run_started_at: at(0), updated_at: at(attempt * 10 + (status === "completed" ? 5 : 1)),
  };
}

/** A job in GitHub's shape. */
export function job(id, runId, name, { status = "completed", conclusion = "success", attempt = 1, steps = null, start = 0, minutes = 2 } = {}) {
  return {
    id, run_id: runId, run_attempt: attempt, name, status, conclusion,
    started_at: status === "queued" ? null : at(start), completed_at: status === "completed" ? at(start + minutes) : null,
    html_url: `https://github.com/acme/web/actions/runs/${runId}/job/${id}`,
    steps: steps ?? [
      { number: 1, name: "Set up job", status: "completed", conclusion: "success" },
      { number: 2, name: "Run tests", status, conclusion },
    ],
  };
}

/** A workflow with a build, a matrix test that needs it, and a deploy that needs both. */
export const WORKFLOW = `name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
  lint:
    name: Lint
    runs-on: ubuntu-latest
    steps:
      - run: npm run lint # not needs: [build]
  test:
    needs: build
    strategy:
      matrix:
        os: [ubuntu-latest, windows-latest]
    runs-on: \${{ matrix.os }}
    steps:
      - run: npm test
  deploy:
    name: "Deploy preview"
    needs:
      - test
      - lint
    runs-on: ubuntu-latest
    steps:
      - run: echo deploy
`;

/**
 * CI status for pushed work: which provider a repo's remote is on, a
 * client for it, and the provider-neutral parts (states, pipelines, the
 * watcher, failure logs) the app builds on.
 *
 * A provider is one module with the shape of github-actions.mjs:
 *
 *   id, label, integration     the connection whose token it reads with
 *   hosts, permissions, docs
 *   repoOf(remoteUrl)          "owner/repo" when the remote is on it, else null
 *   clients({ token, base })   its HTTP clients (createHttp, allowlisted)
 *   create({ token, http, logs, base }) → commit, jobs, job, workflowFile,
 *     jobLog, hasCi, defaultBranch, latest, pullRequestFor, openPullRequest
 *
 * and the same normalized shapes (runs, jobs with steps, checks). Another
 * provider is another entry in CI_PROVIDERS; nothing else changes.
 */
import { IntegrationError } from "../http.mjs";
import { githubActions } from "./github-actions.mjs";

export { attemptsOf, baseName, buildPipeline, workflowJobs } from "./pipeline.mjs";
export { POLL, combine, failedStep, nextPollMs, stateOf, summarize } from "./status.mjs";
export { LOG_LIMITS, failurePrompt, logTail, scrubLog } from "./log.mjs";
export { CiWatcher } from "./watcher.mjs";
export { githubRepoOf } from "./github-actions.mjs";

export const CI_PROVIDERS = { github: githubActions };

/** The provider and repo a git remote address is on, or null for a remote no provider knows. */
export function ciRepoOf(remote) {
  for (const p of Object.values(CI_PROVIDERS)) {
    const repo = p.repoOf(remote);
    if (repo) return { provider: p.id, integration: p.integration, label: p.label, repo };
  }
  return null;
}

/**
 * A client for one provider, with the person's token.
 * @param {string} id
 * @param {{ token: string, base?: string|null, fetch?: typeof fetch, sleep?: (ms: number) => Promise<void>, log?: (line: string) => void, timeoutMs?: number, retries?: number }} o
 */
export function connectCi(id, { token, base = null, fetch, sleep, log, timeoutMs, retries } = {}) {
  const p = CI_PROVIDERS[id];
  if (!p) throw new IntegrationError(`there is no CI provider "${id}"`);
  if (!token) throw new IntegrationError(`${p.label} needs ${p.integration} connected`, { service: id });
  const { http, logs } = p.clients({ token, base, fetch, sleep, log, timeoutMs, retries });
  return { ...p.create({ token, http, logs, ...(base ? { base } : {}) }), redact: http.redact };
}

/**
 * What a CI gate says about a commit's CI view: "green" only when every run
 * finished and passed. Anything else is not green, and says why.
 * @returns {{ verdict: "green" | "red" | "pending" | "none", reason: string, failing: object[] }}
 */
export function gateVerdict(view) {
  if (!view) return { verdict: "none", reason: "CI has not been read for this commit yet", failing: [] };
  if (view.error && !view.runs?.length) return { verdict: "pending", reason: view.error, failing: [] };
  if (view.state === "failure" || view.state === "cancelled") {
    const f = view.failing?.[0];
    const what = f ? `${f.job ?? f.run ?? "a job"}${f.step ? ` (step "${f.step}")` : ""}` : `a run was ${view.state === "cancelled" ? "cancelled" : "red"}`;
    return { verdict: "red", reason: `CI is red: ${what} ${f ? "failed" : ""}`.trim(), failing: view.failing ?? [] };
  }
  if (view.green) return { verdict: "green", reason: "CI is green", failing: [] };
  if (view.state === "none") return { verdict: view.note ? "none" : "pending", reason: view.note ?? "waiting for CI to start", failing: [] };
  if (view.state === "skipped") return { verdict: "red", reason: "CI skipped every job, so nothing was checked", failing: [] };
  return { verdict: "pending", reason: `CI is ${view.state}`, failing: [] };
}

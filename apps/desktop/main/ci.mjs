/**
 * CI for a task's pushed work: push its branch, watch the CI of every
 * pushed commit, gate merges on it when the person turned that on for the
 * repo, and hand a failing job's log to the task's agent when the person
 * clicks for it.
 *
 *   - Pushing is git's own, with the person's own credentials; the
 *     integration token is only ever sent to the provider's API. Nothing
 *     is ever forced. The first push to a repo waits for the person to say
 *     yes in the window; that yes is kept in settings (`pushRepos`).
 *   - Each push is an event in the journal ("pushed"), so a restart picks
 *     the watching up again; the CI itself is read, never stored.
 *   - The gate (`ciGate`, per repo, off by default) is checked here in the
 *     main process, before the passkey, which it never replaces: green
 *     only when every run on the task's pushed head finished and passed.
 *   - A failing job's log reaches an agent only on the person's click (for
 *     an agent the person drives, that click is the person driving it), or
 *     from a workflow's merge step with a `fix` (orchestrator.mjs), whose
 *     agents may all run on their own.
 *
 * Electron-free: index.mjs wires it.
 */
import { CI_PROVIDERS, CiWatcher, ciRepoOf, failedStep, failurePrompt, gateVerdict, logTail, scrubLog } from "@sochen/integrations";

const keyOf = (taskId, sha) => `${taskId}@${sha}`;
const norm = (p) => String(p ?? "").replace(/[\\/]+$/, "").toLowerCase();
const has = (list, path) => (list ?? []).some((p) => norm(p) === norm(path));
const short = (sha) => String(sha ?? "").slice(0, 7);

/**
 * @param {object} o
 * @param {{ get(): any, set(patch: object): Promise<unknown> }} o.settings
 * @param {() => any} o.client the CI client for the connected provider (integrations.ciClient), or null
 * @param {(wt: object, message: string) => Promise<string>} o.commitWork commitTaskWork
 * @param {(wt: object, o?: object) => Promise<{ sha: string, remote: string, branch: string }>} o.pushBranch
 * @param {(repo: string, remote?: string, o?: { push?: boolean }) => Promise<string|null>} o.remoteUrl
 * @param {(wt: object, remote?: string) => Promise<number|null>} [o.unpushedCount] commits the remote does not have yet
 * @param {(event: object) => void} o.record the journal
 * @param {(taskId: string) => object[]} o.pushesOf "pushed" events of a task, oldest first
 * @param {(item: object) => void} [o.notify] notify.mjs's ci(item), through the notification gate
 * @param {(taskId: string, text: string) => object} o.prompt send now, or queue for after the turn, as the person
 * @param {() => boolean} [o.idle]
 * @param {number} [o.waitLimitMs] how long a workflow's merge waits for CI before it stops (default 3 h)
 * @param {() => void} [o.changed] the windows should be sent the CI slice again
 * @param {object} [o.clock]
 * @param {(line: string) => void} [o.log]
 */
export function createCi({ settings, client, commitWork, pushBranch, remoteUrl, unpushedCount = async () => null, record, pushesOf, notify = () => {}, prompt, idle = () => false, changed = () => {}, clock, log = () => {}, waitLimitMs = 3 * 3_600_000 }) {
  // With the gate on for its repo, a commit is still looked at after it settled: a late run can turn it red.
  const watcher = new CiWatcher({ client, idle, keep: (view) => Boolean(view.meta?.repo && gateOn(view.meta.repo)), log, ...(clock ? { clock } : {}) });
  const remotes = new Map(); // repo path → { at, value }, read again after a minute
  const waits = new Map(); // gate key → when a workflow's merge first waited for it
  const known = new Map(); // task id → { repo, branch, pushes: [{ sha, at, remote }], pr }
  const hasCiCache = new Map(); // "<provider>:<slug>" → { at, value }
  const repoRuns = new Map(); // repo path → { at, value }
  const now = () => clock?.now() ?? Date.now();

  watcher.on("change", () => changed());
  watcher.on("transition", (key, view) => {
    const { taskId = null, runId = null, title = null, repo = null } = view.meta ?? {};
    const red = view.state === "failure" || view.state === "cancelled";
    const f = view.failing?.[0];
    notify({
      key: `ci:${taskId ?? runId}:${view.sha}:${red ? "red" : "green"}`,
      kind: red ? "ci-red" : "ci-green",
      yourMove: red,
      taskId,
      runId,
      project: repo,
      title: `${title ?? "A task"}: CI ${red ? "red" : "green"}`,
      body: red ? `${f?.job ?? f?.run ?? "A job"} failed${f?.step ? ` at "${f.step}"` : ""} on ${short(view.sha)}.` : `Every CI run passed on ${short(view.sha)}.`,
    });
  });

  /**
   * Where a repo pushes, and the CI repo for it: the push URL's when it is
   * on a provider, else the fetch URL's (a push URL to a mirror or a local
   * path says nothing about where CI runs). Read again after a minute.
   */
  async function remoteOf(repo, { fresh = false } = {}) {
    const hit = remotes.get(repo);
    if (hit && !fresh && now() - hit.at < 60_000) return hit.value;
    const url = await remoteUrl(repo, "origin");
    const pushUrl = (await remoteUrl(repo, "origin", { push: true })) ?? url;
    const value = { remote: "origin", url, pushUrl, ci: (pushUrl ? ciRepoOf(pushUrl) : null) ?? (url ? ciRepoOf(url) : null) };
    remotes.set(repo, { at: now(), value });
    return value;
  }

  function entry(taskId) {
    if (!known.has(taskId)) {
      const pushes = (pushesOf(taskId) ?? []).filter((p) => p?.sha).map((p) => ({ sha: p.sha, at: p.at ?? null, remote: p.remote ?? "origin", branch: p.branch ?? null, slug: p.slug ?? null, repo: p.repo ?? null }));
      const pr = [...(pushesOf(taskId) ?? [])].reverse().find((p) => p?.pr)?.pr ?? null;
      known.set(taskId, { pushes, pr });
    }
    return known.get(taskId);
  }

  /** Watch the CI of a task's latest push (and keep the earlier ones' last view). */
  function follow(task, push) {
    if (!push.slug) return;
    watcher.watch(keyOf(task.id, push.sha), {
      repo: push.slug,
      sha: push.sha,
      pushedAt: push.at ? Date.parse(push.at) : now(),
      meta: { taskId: task.id, title: task.name ?? null, repo: push.repo ?? task.worktree?.repo ?? null },
    });
  }

  const gateOn = (repo) => has(settings.get().ciGate, repo);
  const mayPush = (repo) => has(settings.get().pushRepos, repo);

  async function hasCi(c, slug) {
    const k = `${c.id}:${slug}`;
    const hit = hasCiCache.get(k);
    if (hit && now() - hit.at < 10 * 60_000) return hit.value;
    const value = await c.hasCi(slug);
    hasCiCache.set(k, { at: now(), value });
    return value;
  }

  /** Commit the task's work and push its branch. Asks first the first time for a repo. */
  async function push(task, { confirmed = false } = {}) {
    const wt = task.worktree;
    if (!wt?.path) throw new Error("this task works in your checkout directly; push from your own git");
    if (["starting", "working", "blocked", "checking"].includes(task.status)) throw new Error("wait for the agent to finish its turn first");
    const remote = await remoteOf(wt.repo, { fresh: true });
    if (!remote.url) throw new Error("this repo has no remote called origin to push to");
    if (!mayPush(wt.repo)) {
      if (!confirmed) {
        // The branch carries every commit it is built on: ones of the person's that origin does not have go too.
        const unpushed = await unpushedCount(wt, remote.remote).catch(() => null);
        return { confirm: { repo: wt.repo, remote: remote.remote, url: remote.pushUrl ?? remote.url, branch: wt.branch, ci: remote.ci?.label ?? null, unpushed } };
      }
      await settings.set({ pushRepos: [...(settings.get().pushRepos ?? []), wt.repo] });
    }
    await commitWork(wt, `${task.name ?? "Task"} (work in progress, pushed by Sochen Board)`);
    const pushed = await pushBranch(wt, { remote: remote.remote });
    const at = new Date(now()).toISOString();
    const rec = { sha: pushed.sha, at, remote: pushed.remote, branch: pushed.branch, slug: remote.ci?.repo ?? null, repo: wt.repo, provider: remote.ci?.provider ?? null };
    record({ type: "pushed", id: task.id, ...rec });
    const e = entry(task.id);
    if (!e.pushes.some((p) => p.sha === rec.sha)) e.pushes.push(rec);
    follow(task, rec);
    changed();
    return { pushed: rec };
  }

  /** Open a pull request for the task's pushed branch, on the person's click. */
  async function openPullRequest(task, { title = null } = {}) {
    const e = entry(task.id);
    const last = e.pushes.at(-1);
    if (!last) throw new Error("push the branch first");
    if (!last.slug) throw new Error("pull requests are opened only for repos on GitHub");
    const c = client();
    if (!c) throw new Error("connect GitHub in Integrations to open a pull request");
    const existing = await c.pullRequestFor(last.slug, last.branch);
    const pr = existing ?? await c.openPullRequest(last.slug, {
      head: last.branch,
      base: (await c.defaultBranch(last.slug)) ?? "main",
      title: String(title ?? task.name ?? last.branch).replace(/\s+/g, " ").trim().slice(0, 200) || last.branch,
      body: "Opened from Sochen Board.",
    });
    e.pr = { number: pr.number, url: pr.url };
    record({ type: "pushed-pr", id: task.id, pr: e.pr });
    // A pull request starts its own workflows on this commit: not settled until they had time to show.
    await watcher.reopen(keyOf(task.id, last.sha)).catch((err) => log(`ci: ${err.message}`));
    changed();
    return { pr: e.pr, existed: Boolean(existing) };
  }

  /** What the CI tab shows for a task. */
  async function taskView(task) {
    const e = entry(task.id);
    const repo = task.worktree?.repo ?? task.repo ?? null;
    const remote = repo ? await remoteOf(repo) : null;
    // A push from before a restart: watched again, once someone looks.
    const last = e.pushes.at(-1);
    if (last && !watcher.get(keyOf(task.id, last.sha))) follow(task, last);
    const provider = remote?.ci ? CI_PROVIDERS[remote.ci.provider] : null;
    return {
      repo,
      remote: remote?.url ?? null,
      provider: remote?.ci ? { id: remote.ci.provider, label: remote.ci.label, slug: remote.ci.repo, permissions: provider?.permissions ?? [] } : null,
      connected: Boolean(client()),
      mayPush: repo ? mayPush(repo) : false,
      gate: repo ? gateOn(repo) : false,
      pushes: e.pushes.map((p) => ({ ...p, view: watcher.get(keyOf(task.id, p.sha)) })),
      pr: e.pr,
    };
  }

  /** The CI slice: one small line per task with pushes, for the dot on its row. */
  function summary(tasks) {
    const out = {};
    for (const t of tasks) {
      const e = known.get(t.id) ?? (t.worktree ? entry(t.id) : null);
      const last = e?.pushes.at(-1);
      if (!last) continue;
      const view = watcher.get(keyOf(t.id, last.sha));
      if (!view && last.slug) follow(t, last);
      // `at` moves with every read that changed the view, so an open CI tab knows to read it again.
      out[t.id] = { sha: last.sha, state: view?.state ?? "none", green: Boolean(view?.green), pushes: e.pushes.length, pr: e.pr ?? null, failing: (view?.failing ?? []).slice(0, 3), at: view?.checkedAt ?? null };
    }
    return out;
  }

  /** Latest runs on a repo's default branch (the Repos page), kept a minute. */
  async function latestRuns(repo) {
    const hit = repoRuns.get(repo);
    if (hit && now() - hit.at < 60_000) return hit.value;
    const remote = await remoteOf(repo);
    if (!remote.ci) return { provider: null, runs: [], reason: remote.url ? "This remote is not on a CI provider Sochen Board reads." : "This repo has no origin remote." };
    const c = client();
    if (!c) return { provider: remote.ci.label, runs: [], reason: "Connect GitHub in Integrations to see CI here." };
    const branch = (await c.defaultBranch(remote.ci.repo)) ?? "main";
    const runs = await c.latest(remote.ci.repo, branch, { limit: 8 });
    const value = { provider: remote.ci.label, slug: remote.ci.repo, branch, runs: runs.map((r) => ({ id: r.id, name: r.name, title: r.title, url: r.url, event: r.event, sha: r.sha, attempt: r.attempt, status: r.status, conclusion: r.conclusion, startedAt: r.startedAt, updatedAt: r.updatedAt })), reason: null };
    repoRuns.set(repo, { at: now(), value });
    return value;
  }

  /**
   * The CI gate on a worktree's work. "pass" when the gate is off, the
   * remote has no CI provider, or the repo has no workflows; otherwise
   * only a green CI on the pushed head passes. `autoPush`: push the head
   * when it was not pushed (workflows, and only to repos the person has
   * already said yes to).
   */
  async function gate({ repo, worktree, taskId, title = null, autoPush = false }) {
    if (!gateOn(repo)) return { state: "pass", reason: "the CI gate is off for this repo" };
    const remote = await remoteOf(repo);
    if (!remote.ci) return { state: "pass", reason: "this repo's remote is not on a CI provider Sochen Board reads" };
    const c = client();
    if (!c) return { state: "fail", reason: "the CI gate is on for this repo, but GitHub is not connected: connect it in Integrations, or turn the gate off on the Repos page" };
    if (!(await hasCi(c, remote.ci.repo))) return { state: "pass", reason: "this repo has no CI workflows" };
    const head = await commitWork(worktree, `${title ?? "Task"} (before merging, by Sochen Board)`);
    const e = entry(taskId);
    let pushed = e.pushes.find((p) => p.sha === head);
    if (!pushed) {
      if (!autoPush) return { state: "fail", reason: `CI has not run on this task's latest work (${short(head)}): push it, wait for CI, then merge` };
      if (!mayPush(repo)) return { state: "fail", reason: "the CI gate needs this run's branch pushed, and pushing to this repo has not been allowed yet: push a task here once to allow it" };
      const p = await pushBranch(worktree, { remote: remote.remote });
      pushed = { sha: p.sha, at: new Date(now()).toISOString(), remote: p.remote, branch: p.branch, slug: remote.ci.repo, repo, provider: remote.ci.provider };
      record({ type: "pushed", id: taskId, ...pushed, by: "workflow" });
      e.pushes.push(pushed);
    }
    const key = keyOf(taskId, head);
    if (!watcher.get(key)) follow({ id: taskId, name: title, worktree }, pushed);
    const view = (await watcher.refresh(key)) ?? watcher.get(key);
    // Only what was just read counts: a failed read is "unknown", never the last green.
    const v = gateVerdict(view, { now: now(), maxAgeMs: 2 * 60_000 });
    if (v.verdict === "green") {
      waits.delete(key);
      return { state: "pass", reason: v.reason, view };
    }
    if (v.verdict === "red") {
      waits.delete(key);
      return { state: "red", reason: v.reason, failing: v.failing, view };
    }
    // A refused read (a revoked token, a repo it cannot see) will not fix itself: stop, and say why.
    if (v.verdict === "unknown" && v.permanent) return { state: "fail", reason: v.reason };
    if (!waits.has(key)) waits.set(key, now());
    if (now() - waits.get(key) > waitLimitMs) {
      return { state: "fail", reason: `CI did not go green within ${Math.round(waitLimitMs / 3_600_000)} h (${v.reason}); retry the run once it has` };
    }
    const reason = view?.state === "none" && !view.error ? `no CI run has started for ${short(head)} yet` : v.reason;
    return { state: "wait", reason, retryMs: 20_000, view };
  }

  /** The prompt for one failing job: its failing step's log tail, scrubbed and fenced. */
  async function failureFor(view, jobId) {
    const c = client();
    if (!c) throw new Error("connect GitHub in Integrations to read CI logs");
    const f = (view?.failing ?? []).find((x) => x.jobId === Number(jobId));
    if (!f) throw new Error("that job is not one of this push's failing jobs");
    const job = await c.job(view.repo, f.jobId);
    const raw = await c.jobLog(view.repo, f.jobId);
    const tail = logTail(raw);
    return failurePrompt({
      provider: c.label,
      run: f.run,
      job: job.name ?? f.job,
      step: failedStep(job)?.name ?? f.step,
      url: job.url ?? f.url,
      sha: view.sha,
      log: scrubLog(tail.text, c.redact),
      cut: tail.cut,
    });
  }

  /**
   * The person clicked "Send failure to agent": the failing step's log
   * tail goes to the task's agent as its next prompt, now if it is free,
   * else after its turn. The click is the person's, so an agent the person
   * drives takes it too (when it is free).
   */
  async function sendFailure(task, { sha, jobId }) {
    const view = watcher.get(keyOf(task.id, sha));
    if (!view) throw new Error("that push's CI is not known here");
    const text = await failureFor(view, jobId);
    // Throws when the agent cannot take it now (one the person drives, mid-turn): then nothing is recorded.
    const result = prompt(task.id, text);
    record({ type: "ci-sent", id: task.id, sha, jobId: Number(jobId), by: "person", how: result?.waiting === "limit" ? "waiting-for-limit" : result?.queued ? "queued" : "sent" });
    return result;
  }

  /** For the orchestrator: a workflow run's merge step asks before it merges. */
  async function forWorkflow({ run, step, worktree }) {
    const out = await gate({ repo: run.repo, worktree, taskId: run.id, title: run.title ?? run.workflow ?? null, autoPush: true });
    if (out.state !== "red") return { state: out.state, reason: out.reason, retryMs: out.retryMs };
    // With a fix step, the first failing job's log goes with it; built only here, in the app.
    let prompt = null;
    const first = out.failing.find((f) => f.jobId);
    if (step.spec?.fix && first) {
      try {
        prompt = await failureFor(out.view, first.jobId);
      } catch (err) {
        log(`ci: the failing log could not be read (${err.message})`);
      }
    }
    return { state: "red", reason: out.reason, failing: out.failing, prompt };
  }

  return {
    watcher,
    remoteOf,
    push,
    openPullRequest,
    taskView,
    summary,
    latestRuns,
    gate,
    sendFailure,
    forWorkflow,
    gateOn,
    /** Turn the gate on or off for a repo. */
    async setGate(repo, on) {
      const list = (settings.get().ciGate ?? []).filter((p) => norm(p) !== norm(repo));
      await settings.set({ ciGate: on ? [...list, repo] : list });
    },
    /** An address the page may open: one the CI views gave it, on the provider's site. */
    linkOk(url) {
      return /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(actions|pull|commit|runs|checks)(\/|$)/.test(String(url ?? ""));
    },
    forgetTask(taskId) {
      for (const k of watcher.keys()) if (k.startsWith(`${taskId}@`)) watcher.forget(k);
      known.delete(taskId);
    },
    stop: () => watcher.stop(),
  };
}

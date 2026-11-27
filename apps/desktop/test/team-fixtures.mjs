/** Invented session snapshots for the team tests: every private field holds a marker. */
export const SECRET = "PRIVATE-MARKER";

/** A session snapshot with something private in every field that must stay home. */
export function secretSession(over = {}) {
  return {
    id: "task-1",
    name: "Retry with backoff",
    agent: "claude",
    agentLabel: "Claude Code",
    cwd: `/home/${SECRET}/work/api-wt`,
    status: "working",
    stopReason: null,
    activity: { kind: "tool", text: `${SECRET} running a command` },
    plan: [{ content: `${SECRET} step one`, status: "in_progress" }],
    pendingPermission: { requestId: "r", toolCall: { title: `rm -rf ${SECRET}` }, options: [] },
    evidence: { testsPassed: 1, testsFailed: 0, errors: 0, edited: 2 },
    verified: { verdict: "green", reason: "ok", counts: { total: 12, passed: 12, failed: 0 }, line: `pnpm test ${SECRET}`, outputTail: `${SECRET} test output` },
    validations: [{ key: "k", command: `${SECRET} cmd`, verdict: "green", reason: "" }],
    queue: [`${SECRET} next prompt`],
    held: null,
    worktree: { branch: "sochen/retry-backoff", repo: `/home/${SECRET}/work/api` },
    ports: { base: 4100, last: 4109 },
    run: { status: "running", line: `${SECRET} dev`, url: "http://127.0.0.1:4100", tail: SECRET },
    changes: { files: 2, added: 30, removed: 4, paths: ["src/retry.mjs", "test/retry.test.mjs"] },
    lastPrompt: `${SECRET} the prompt`,
    lastReply: `${SECRET} the reply`,
    model: `${SECRET}-model`,
    costUsd: 1.23,
    turns: 2,
    startedAt: "2026-11-27T09:00:00.000Z",
    turnStartedAt: "2026-11-27T09:30:00.000Z",
    doneAt: null,
    blockedSince: null,
    error: `${SECRET} error`,
    attention: { tier: 2, reason: `${SECRET} reason`, since: null },
    transcript: `${SECRET} transcript`,
    diff: `${SECRET} diff`,
    ...over,
  };
}


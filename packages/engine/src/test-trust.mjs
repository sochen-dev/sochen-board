/**
 * Which test command the person has approved to run, per repo.
 *
 * Sochen Board runs the repo's test command after every turn, outside
 * any sandbox, as the person. The command comes from files an agent can
 * rewrite in its own worktree (`.sochen.json`, package.json), so it is a
 * trust boundary: the board runs only a command the person approved for
 * this repo, and asks again when the resolved command changes.
 *
 * The approval itself is kept by the app, in its data folder, keyed by the
 * repo's own path and never by anything in a worktree (desktop/main/
 * test-trust.mjs). The engine only asks through `trust.check(repo, cmd)`,
 * which answers "approved", "declined" or "pending". With no `trust` at
 * all it answers "pending": nothing runs unasked.
 */

/** What a turn's verdict says when the command was not run for want of an OK. */
export const NEEDS_OK = "tests not run: the test command needs your OK";

/** The same, when the person chose Don't run for this exact command. */
export const DECLINED = "tests not run: you chose not to run this test command";

/**
 * The identity of a command for approval: the exact line, the script text it
 * runs when the line only names one (`pnpm test`), and the folder it runs in
 * relative to the checkout. Anything else that changes what runs changes it.
 */
export function commandId({ line, script = "", dir = "" }) {
  return JSON.stringify([String(line ?? ""), String(script ?? ""), String(dir ?? "")]);
}

/** The verdict for a command that was not run: never green, never red. */
export function unapprovedRun(found, state) {
  return {
    kind: "test",
    verdict: "unapproved",
    exitCode: null,
    counts: null,
    reason: state === "declined" ? DECLINED : NEEDS_OK,
    line: found.line,
    source: found.source,
    script: found.script ?? null,
    dir: found.dir ?? "",
    approval: state,
    durationMs: 0,
    outputTail: "",
  };
}

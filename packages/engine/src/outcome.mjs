/**
 * Which commands are validation runs, and which suite each one is.
 *
 * The fleet and the orchestrator track the last result per suite, so a
 * green build cannot erase a red test run while a rerun of the same tests
 * can replace it; the test gate (test-run.mjs) asks whether a command is
 * a test runner at all. Reading whether a run passed is test-run.mjs's
 * job, from the exit code and the runner's own counts.
 */

// ── Evidence patterns ────────────────────────────────────────────────

const TEST_CMD =
  /\b(pytest|vitest|jest|mocha|rspec|phpunit|go test|cargo test|dotnet test|mvn (test|verify)|gradle test|tox|unittest|npm (run )?test|npm t|pnpm (run )?(test|vitest)|yarn test|make (test|check)|ctest|bun test|deno test|playwright test)\b|\bnode\s+(?:--[\w-]+\s+)*--test\b/i;

const BUILD_CMD =
  /\b(tsc\b|next build|vite build|webpack|cargo build|go build|mvn package|gradle build|npm run build|pnpm (run )?build|yarn build|dotnet build)\b/i;

/** Shell-ish tool inputs put the command in different shapes. */
export function commandOf(tool) {
  const i = tool.input ?? {};
  const c = i.command ?? i.cmd ?? i.script;
  if (typeof c === "string") return c;
  // Codex sends argv arrays: ["bash", "-lc", "pnpm test"]
  if (Array.isArray(c)) return c.filter((p) => typeof p === "string").join(" ");
  // ACP tool calls carry the command as their title.
  if (tool.name === "execute" && typeof i.title === "string") return i.title;
  return "";
}

/** Validation families are tracked independently so a green build cannot
    erase a red test run (while a later test rerun can replace it). */
export function validationKind(cmd) {
  if (TEST_CMD.test(cmd)) return "test";
  if (BUILD_CMD.test(cmd)) return "build";
  return null;
}

/** Like validationKind, but only when the runner is the command itself:
    it must start the text, not appear somewhere inside it. */
export function leadingValidationKind(cmd) {
  if (TEST_CMD.exec(cmd)?.index === 0) return "test";
  if (BUILD_CMD.exec(cmd)?.index === 0) return "build";
  return null;
}

/** Identify one validation suite. Wrapper shells are ignored, while suite
    selectors stay in the key so `npm test --workspace api` and `web` cannot
    erase each other's result. */
export function validationKey(cmd) {
  const kind = validationKind(cmd);
  if (!kind) return null;
  const shell = String(cmd).trim()
    .replace(/^(?:(?:"[^"]*[\\/])|(?:[^\s"']*[\\/]))?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-\w+\s+)*-command\s+/i, "")
    .replace(/^(?:(?:"[^"]*[\\/])|(?:[^\s"']*[\\/]))?cmd(?:\.exe)?"?\s+\/c\s+/i, "")
    .replace(/^(?:(?:"[^"]*[\\/])|(?:[^\s"']*[\\/]))?(?:ba)?sh(?:\.exe)?"?\s+-lc\s+/i, "")
    .trim();
  const quote = shell[0];
  const unquoted = (quote === "'" || quote === '"') && shell.at(-1) === quote
    ? shell.slice(1, -1)
    : shell;
  const normalized = unquoted
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return `${kind}:${normalized}`;
}

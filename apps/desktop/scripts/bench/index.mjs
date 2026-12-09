/**
 * Sochen Board's benchmarks: start time, memory and CPU at rest, a busy
 * agent streaming into an open workspace, lots of history, a big
 * workspace, the store, and what the app weighs. Everything runs on this
 * computer against invented data (launch.mjs, fake-agent.mjs): no network,
 * no real agent, nothing of the person's own.
 *
 *   pnpm --filter desktop bench                     everything, normal speed
 *   pnpm --filter desktop bench -- --profile old-laptop
 *   pnpm --filter desktop bench -- --only startup,stream --quick
 *   pnpm --filter desktop bench -- --compare DIR_A DIR_B   before and after (compare.mjs)
 *
 * The options are listed in run.mjs and the README.
 */
const args = process.argv.slice(2).filter((a) => a !== "--");
if (args.includes("--compare")) {
  // Needs only the two result folders: no Electron, no display.
  const { compareCommand } = await import("./compare.mjs");
  const dirs = [];
  for (let i = args.indexOf("--compare") + 1; i < args.length && !args[i].startsWith("--"); i++) dirs.push(args[i]);
  const out = args.indexOf("--out");
  process.exit(compareCommand(dirs, { out: out >= 0 ? args[out + 1] : null }));
}
await import("./run.mjs");

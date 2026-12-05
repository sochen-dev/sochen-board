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
 *
 * The options are listed in run.mjs and the README.
 */
await import("./run.mjs");

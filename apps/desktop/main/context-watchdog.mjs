/**
 * Runs the context server and makes sure it never outlives the app.
 *
 * The server stops on SIGTERM or Ctrl-C, and has no way to notice that the
 * app which started it is gone. So the app starts this small process
 * instead (Electron's own binary as Node), with a pipe on its stdin, and
 * this process starts the server. When the pipe closes, because the app
 * closed it, quit or was killed, the server is stopped and this exits.
 * Its exit code is the server's, and the server's stderr is passed
 * through, so the app sees the server's own reasons.
 *
 *   context-watchdog.mjs <server> [args…]
 */
import { spawn } from "node:child_process";

const GRACE_MS = 3_000;

const [command, ...args] = process.argv.slice(2);
if (!command) {
  process.stderr.write("context-watchdog: no server to run\n");
  process.exit(2);
}

// Only this process runs as Node; the server gets the app's chosen environment.
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const server = spawn(command, args, { env, stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
let stopping = false;

function stop() {
  if (stopping) return;
  stopping = true;
  if (server.exitCode !== null || server.signalCode !== null) process.exit(0);
  server.kill();
  setTimeout(() => server.kill("SIGKILL"), GRACE_MS).unref();
}

server.once("error", (err) => {
  process.stderr.write(`could not start the context server: ${err.message}\n`);
  process.exit(1);
});
server.once("exit", (code, signal) => {
  if (signal && !stopping) process.stderr.write(`the context server was stopped by ${signal}\n`);
  process.exit(code ?? (stopping ? 0 : 1));
});

process.stdin.on("end", stop);
process.stdin.on("close", stop);
process.stdin.on("error", stop);
process.stdin.resume();
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, stop);

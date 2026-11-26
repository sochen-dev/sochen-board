/**
 * A fake context server binary for tests, run as a real child process.
 * Configured the way the real one is (PAGEFAULT_HOST, PORT,
 * PAGEFAULT_API_KEY), plus test-only arguments:
 *   --mode=ok | crash | hang | die-after-health
 *   --report=<file>  write this process's env and argv there at start
 */
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { fakeHandler } from "./fake-api.mjs";

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const mode = arg("mode") ?? "ok";
const report = arg("report");
if (report) writeFileSync(report, JSON.stringify({ env: process.env, argv: process.argv.slice(2), pid: process.pid }));

if (mode === "crash") {
  process.stderr.write("fake: refusing to start\n");
  process.exit(3);
}
if (mode === "hang") {
  setInterval(() => {}, 1_000);
} else {
  const handler = fakeHandler({ token: process.env.PAGEFAULT_API_KEY });
  const server = createServer((req, res) => {
    if (mode === "die-after-health" && req.url === "/healthz") {
      res.on("finish", () => setTimeout(() => process.exit(0), 20));
    }
    handler(req, res);
  });
  server.listen(Number(process.env.PORT), process.env.PAGEFAULT_HOST);
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
}

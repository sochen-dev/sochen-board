/**
 * A stand-in for the app's main process, for the force-close test: it
 * starts context help (the real package, the real watchdog, the package's
 * fake server), prints `ready`, and waits to be killed.
 *
 *   node context-app.mjs <data folder> <report file>
 */
import { fileURLToPath } from "node:url";
import { startContext } from "@sochen/context";
import { createContextHelp } from "../main/context-help.mjs";

const FAKE = fileURLToPath(new URL("../node_modules/@sochen/context/test/fake-server.mjs", import.meta.url));
const [dataDir, report] = process.argv.slice(2);

const help = createContextHelp({
  dataDir,
  binaryPath: () => FAKE,
  probe: async () => null,
  start: (options) => startContext({ ...options, binary: { command: process.execPath, args: [FAKE, "--mode=ok", `--report=${report}`] } }),
});
const r = await help.client.startSession({ repo: "acme/widgets", root: dataDir });
process.stdout.write(r.available ? "ready\n" : `not available: ${r.reason}\n`);
setInterval(() => {}, 1_000);

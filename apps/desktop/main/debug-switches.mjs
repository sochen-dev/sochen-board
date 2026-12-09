/**
 * Debugging switches a packaged copy refuses to start with. An open
 * debugging port or inspector hands every page, cookie and token of the
 * app to any program on the computer that connects to it. (The matching
 * fuses cover the Node inspector and NODE_OPTIONS; the Chromium debugging
 * port has no fuse, so the app checks the command line itself.)
 */
export const DEBUG_SWITCHES = [
  "remote-debugging-port",
  "remote-debugging-pipe",
  "remote-debugging-address",
  "remote-debugging-socket-name",
  "remote-allow-origins",
  "inspect",
  "inspect-brk",
  "inspect-wait",
  "inspect-port",
  "inspect-brk-node",
  "inspect-publish-uid",
  "debug-port",
];

/** The first debug switch on the command line, or null. `hasSwitch` is app.commandLine.hasSwitch. */
export function debugSwitchIn(hasSwitch) {
  return DEBUG_SWITCHES.find((name) => hasSwitch(name)) ?? null;
}

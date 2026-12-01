/**
 * A proxy from the environment, for the connectors' requests.
 *
 * Node's fetch ignores HTTPS_PROXY, HTTP_PROXY and NO_PROXY unless told
 * otherwise, so behind a company proxy every service failed to connect.
 * Node (24.x, as in this app's Electron) can take them up at run time with
 * http.setGlobalProxyFromEnv(); it then tunnels https through the proxy
 * with CONNECT, so the proxy sees the host but not the request or the
 * token. That is done once, only when a proxy variable is set, and this
 * machine (localhost, 127.0.0.1, ::1) is always left out: the app's own
 * listeners and the tests' fake services are never sent through a proxy.
 *
 * Everything else createHttp enforces stays as it is: the host allowlist
 * is checked on the URL before any request, redirects are not followed,
 * and every request has its timeout. A Node without the call leaves fetch
 * as it was.
 */
import http from "node:http";

const NAMES = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"];
const LOOPBACK = ["localhost", "127.0.0.1", "::1", "[::1]"];

/** The proxy variables from `env`, either case, with this machine added to NO_PROXY. Null when no proxy is set. */
export function proxyEnv(env = process.env) {
  const pick = (name) => env[name] ?? env[name.toLowerCase()] ?? "";
  const out = Object.fromEntries(NAMES.map((n) => [n, String(pick(n)).trim()]));
  if (!out.HTTPS_PROXY && !out.HTTP_PROXY) return null;
  const skip = out.NO_PROXY.split(",").map((s) => s.trim()).filter(Boolean);
  out.NO_PROXY = [...new Set([...skip, ...LOOPBACK])].join(",");
  return out;
}

let applied = null; // the proxy settings in force, as a string, once applied
let undo = null;

/** Route fetch through the environment's proxy, once for the same settings. Returns `{ proxied }`. */
export function useEnvProxy({ env = process.env, node = http, log = () => {} } = {}) {
  const settings = proxyEnv(env);
  if (!settings || typeof node.setGlobalProxyFromEnv !== "function") return { proxied: false };
  const key = JSON.stringify(settings);
  if (applied === key) return { proxied: true };
  resetEnvProxy();
  const restore = node.setGlobalProxyFromEnv(settings);
  undo = typeof restore === "function" ? restore : null;
  applied = key;
  log(`proxy: integrations and the team relay go through ${settings.HTTPS_PROXY ? "HTTPS_PROXY" : "HTTP_PROXY"}`);
  return { proxied: true };
}

/** Put fetch back as it was before useEnvProxy (for tests). */
export function resetEnvProxy() {
  undo?.();
  undo = null;
  applied = null;
}

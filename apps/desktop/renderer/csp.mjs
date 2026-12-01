/**
 * The pages' Content-Security-Policy allows the Vite dev server's
 * websocket (hot reload) so `pnpm dev` works. A built page must not: the
 * renderer build (vite.config.ts) passes every page through this, which
 * takes every ws: source to localhost or 127.0.0.1 out of the policy.
 */
export function productionCsp(html) {
  return html.replace(/(<meta\s+http-equiv="Content-Security-Policy"\s+content=")([^"]*)(")/gi, (_m, open, policy, close) => {
    const cleaned = policy.replace(/\s+ws:\/\/(localhost|127\.0\.0\.1)(:\d+)?(?=[\s;]|$)/g, "");
    return `${open}${cleaned}${close}`;
  });
}

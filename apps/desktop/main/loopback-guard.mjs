/**
 * The rule for every loopback listener: a web page must not be able to
 * talk to it, even one that reaches 127.0.0.1 (a page on the internet, or
 * a DNS name that was switched to point here).
 *
 *  - Origin: a browser always names where a request comes from; an agent's
 *    client never does. Any Origin is refused, except the listener's own
 *    pages when `origins` lists them.
 *  - Host: must be this listener's own address, by IP or "localhost". A
 *    rebinding name (evil.example pointing at 127.0.0.1) says its own name.
 *
 * Returns null when the request may go on, else a short reason for a 403.
 */
export function loopbackRefusal(req, port, { origins = [] } = {}) {
  const origin = req.headers.origin;
  if (origin !== undefined && !origins.includes(String(origin))) return "requests from a browser are refused";
  if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(String(req.headers.host ?? ""))) return "wrong host";
  return null;
}

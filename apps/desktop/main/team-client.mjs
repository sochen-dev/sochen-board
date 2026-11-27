/**
 * Signed requests to a team relay (apps/sync), from the main process
 * only. Every request is signed with this device's Ed25519 key; the
 * relay sees ciphertext, sizes and timing, never a team key.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { signRequest } from "@sochen/sync/protocol.mjs";

export class RelayError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

/** A relay address the person typed, checked: http(s), no credentials, no query. */
export function relayUrl(text) {
  let url;
  try {
    url = new URL(String(text ?? "").trim());
  } catch {
    throw new Error("give the relay's address, like https://relay.example.org");
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("the relay's address starts with https:// (or http:// on your own network)");
  if (url.username || url.password || url.search || url.hash) throw new Error("the relay's address has no login, query or # in it");
  return url.toString().replace(/\/+$/, "");
}

/** Whether the relay is reached without TLS beyond this computer. */
export const plainHttp = (server) => {
  const url = new URL(server);
  return url.protocol === "http:" && !LOOPBACK.test(url.hostname);
};

/**
 * @param {object} o
 * @param {string} o.server
 * @param {{ key: string, signPrivate: import("node:crypto").KeyObject }} o.keys
 */
export function relayClient({ server, keys }) {
  const base = new URL(server);
  const prefix = base.pathname.replace(/\/+$/, "");
  const send = base.protocol === "https:" ? httpsRequest : httpRequest;
  return {
    server,
    call(method, path, body = null, { signal = null, timeoutMs = 20_000 } = {}) {
      const full = `${prefix}${path}`;
      const text = body === null ? null : JSON.stringify(body);
      const data = text === null ? null : Buffer.from(text);
      const headers = signRequest({ method, path: full, body: data, key: keys.key, privateKey: keys.signPrivate });
      return new Promise((resolve, reject) => {
        const req = send(
          {
            protocol: base.protocol,
            hostname: base.hostname.replace(/^\[|\]$/g, ""),
            port: base.port || undefined,
            method,
            path: full,
            headers: { ...headers, ...(data ? { "content-type": "application/json", "content-length": data.length } : {}) },
            signal: signal ?? undefined,
            timeout: timeoutMs,
          },
          (res) => {
            const chunks = [];
            let size = 0;
            res.on("data", (c) => {
              size += c.length;
              if (size > 32 * 1024 * 1024) req.destroy(new Error("the relay sent too much"));
              else chunks.push(c);
            });
            res.on("end", () => {
              let parsed = {};
              try {
                parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
              } catch {
                return reject(new RelayError(res.statusCode, "the relay's answer was not JSON; is that address a Sochen Board relay?"));
              }
              if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed);
              else reject(new RelayError(res.statusCode, parsed.error ?? `the relay answered ${res.statusCode}`));
            });
            res.on("error", reject);
          },
        );
        req.on("timeout", () => req.destroy(new Error("the relay did not answer in time")));
        req.on("error", reject);
        if (data) req.write(data);
        req.end();
      });
    },
  };
}

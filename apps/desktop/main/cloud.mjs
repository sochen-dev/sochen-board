/**
 * Sochen Cloud: the board's connection to the person's Sochen account, for the terminal on their cloud
 * coding computer. Nothing here runs, and nothing contacts Sochen, until the person clicks Connect.
 *
 * Everything that holds a credential is in this file, in the main process:
 *   - the OAuth tokens (browser sign-in with PKCE, for the cloud resource and the cloud scopes only) and the
 *     board's install key (Ed25519), both kept with the secrets module (secrets.mjs), never in settings,
 *     never sent to a window, never given to an agent;
 *   - the signature on each ticket request, so a copied refresh token alone can't get a ticket;
 *   - the terminal socket, whose ticket is sent as its first message and never in the address, in a hello
 *     signed with the install key (ticket, time, mode), so a ticket someone else saw is useless to them.
 * A window sees only what `view()` returns and the screen's bytes, after the stream filter
 * (cloud-stream.mjs) has taken out clipboard writes, titles and hidden links.
 *
 * The board can start and stop the computer from a click, read the credit balance and the daily cap, and
 * open a terminal. It can't change the cap, buy credits, change the plan or approve anything: Sochen's
 * cloud API has no such route, and the cap is set only in Sochen's own settings.
 */
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { createServer } from "node:http";
import { loopbackRefusal } from "./loopback-guard.mjs";
import { createStreamFilter } from "./cloud-stream.mjs";

const TOKENS = "sochen-cloud";
const KEY = "sochen-cloud-key";
export const SCOPES = ["cloud:computer", "credits:read", "offline_access"];
const API = "/api/v1/cloud";
const SIGN_IN_WAIT_MS = 5 * 60_000;
const MAX_INPUT = 16 * 1024;

const b64u = (buffer) => Buffer.from(buffer).toString("base64url");
const sha256Hex = (text) => createHash("sha256").update(text).digest("hex");

/** The lines a ticket request is signed over (lib/computer/install-key.ts on Sochen checks the same ones). */
export function signingString({ method, path, timestamp, nonce, body }) {
  return ["SOCHEN-BOARD-1", method.toUpperCase(), path, String(timestamp), nonce, sha256Hex(body)].join("\n");
}

/** The lines the hello to the relay is signed over: the ticket, a timestamp (Unix ms) and the mode (lib/computer/install-key.ts on Sochen checks the same ones). */
export function helloSigningString({ ticket, timestamp, mode }) {
  return ["SOCHEN-BOARD-HELLO-1", ticket, String(timestamp), mode].join("\n");
}

/** A relay address the board will open: wss, or ws to this computer for a run from source. */
export function relayAddress(value) {
  try {
    const url = new URL(String(value));
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if ((url.protocol === "wss:" || (url.protocol === "ws:" && local)) && url.pathname === "/terminal" && !url.search && !url.hash && !url.username) return url.href;
  } catch {
    // fall through
  }
  return null;
}

class CloudError extends Error {
  constructor(message, { status = 0, reason = null, url = null } = {}) {
    super(message);
    this.status = status;
    this.reason = reason;
    this.url = url;
  }
}

/**
 * @param {object} o
 * @param {import("./secrets.mjs").SecretBox} o.secrets
 * @param {{ clientId: string | null, origin: string }} o.config  from cloud-config.mjs
 * @param {() => Record<string, any>} o.getState  settings.cloud (not secret)
 * @param {(next: Record<string, any>) => Promise<unknown>} o.setState
 * @param {(url: string) => unknown} o.openExternal  the person's own browser
 * @param {typeof fetch} [o.fetch]
 * @param {typeof WebSocket} [o.WebSocketImpl]
 * @param {(event: object) => void} [o.onTerminal]  what a window is sent: { type: "data", bytes } and { type: "state", ... }
 * @param {() => number} [o.now]
 * @param {(line: string) => void} [o.log]
 */
export function createCloud({ secrets, config, getState, setState, openExternal, fetch = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, onTerminal = () => {}, now = Date.now, log = () => {} }) {
  const enabled = () => Boolean(config.clientId);
  const authBase = `${config.origin}/api/auth/oauth2`;
  const resource = `${config.origin}${API}`;
  let refreshing = null;
  let signingIn = null;
  let terminal = null; // the one open terminal: { socket, mode, status, id, ... }

  // ── Stored credentials ──
  const tokens = () => {
    const raw = secrets.get(TOKENS);
    try {
      const t = raw ? JSON.parse(raw) : null;
      return t && typeof t.access === "string" && typeof t.refresh === "string" ? t : null;
    } catch {
      return null;
    }
  };
  const saveTokens = (t) => secrets.set(TOKENS, JSON.stringify(t));
  const installKey = () => {
    const raw = secrets.get(KEY);
    try {
      const k = raw ? JSON.parse(raw) : null;
      return k && typeof k.pkcs8 === "string" ? k : null;
    } catch {
      return null;
    }
  };

  async function wipe() {
    closeTerminal("disconnected");
    await secrets.delete(TOKENS);
    await secrets.delete(KEY);
    await setState({ connected: false, connectedAt: null, keyRegistered: false });
  }

  // ── HTTP to Sochen ──
  function fail(response, body, fallback) {
    const reason = typeof body?.reason === "string" ? body.reason : typeof body?.error === "string" ? body.error : null;
    const text = body?.message ?? body?.error_description ?? (typeof body?.error === "string" && body.error.includes(" ") ? body.error : null) ?? fallback;
    return new CloudError(String(text).slice(0, 300), { status: response.status, reason, url: typeof body?.upgrade_url === "string" ? body.upgrade_url : null });
  }

  async function tokenRequest(form) {
    const response = await fetch(`${authBase}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ client_id: config.clientId, resource, ...form }).toString(),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || typeof body?.access_token !== "string") throw fail(response, body, "Sochen didn't accept the sign-in.");
    return {
      access: body.access_token,
      refresh: typeof body.refresh_token === "string" ? body.refresh_token : (tokens()?.refresh ?? ""),
      expiresAt: now() + Math.max(60, Number(body.expires_in) || 3600) * 1000,
      scope: typeof body.scope === "string" ? body.scope : "",
    };
  }

  /** A usable access token, refreshed (and the new refresh token kept at once: they rotate) when it is near its end. */
  async function accessToken() {
    const t = tokens();
    if (!t) throw new CloudError("Connect Sochen Cloud first.", { status: 401, reason: "not_connected" });
    if (t.expiresAt - now() > 60_000) return t.access;
    refreshing ??= (async () => {
      try {
        const next = await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh });
        await saveTokens({ access: next.access, refresh: next.refresh, expiresAt: next.expiresAt });
        return next.access;
      } catch (error) {
        // A refused refresh token (revoked, or reused) ends the connection: sign in again.
        if (error instanceof CloudError && (error.status === 400 || error.status === 401)) await wipe();
        throw error;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  /** The install key, or the error that says there is none. */
  function installPrivateKey() {
    const k = installKey();
    if (!k) throw new CloudError("This board has no install key. Disconnect and connect Sochen Cloud again.", { status: 403, reason: "no_install_key" });
    return { k, privateKey: createPrivateKey({ key: Buffer.from(k.pkcs8, "base64"), format: "der", type: "pkcs8" }) };
  }

  /** The install key's signature headers for a request. */
  function signature(method, path, body) {
    const { k, privateKey } = installPrivateKey();
    const timestamp = now();
    const nonce = b64u(randomBytes(16));
    const text = signingString({ method, path, timestamp, nonce, body });
    return {
      "x-sochen-key": k.keyId,
      "x-sochen-timestamp": String(timestamp),
      "x-sochen-nonce": nonce,
      "x-sochen-signature": b64u(sign(null, Buffer.from(text), privateKey)),
    };
  }

  async function api(method, route, { body, signed = false, headers = {}, retry = true } = {}) {
    const path = `${API}${route}`;
    const text = body === undefined ? "" : JSON.stringify(body);
    const response = await fetch(`${config.origin}${path}`, {
      method,
      headers: { authorization: `Bearer ${await accessToken()}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(signed ? signature(method, path, text) : {}), ...headers },
      body: body === undefined ? undefined : text,
    });
    const data = await response.json().catch(() => null);
    if (response.status === 401 && retry && !signed) {
      // An access token Sochen no longer accepts (revoked, or the app was disconnected on sochen.dev): once more with a fresh one.
      const t = tokens();
      if (t) await saveTokens({ ...t, expiresAt: 0 });
      return api(method, route, { body, signed, headers, retry: false });
    }
    if (!response.ok) throw fail(response, data, `Sochen answered ${response.status}.`);
    return data ?? {};
  }

  // ── Connect and disconnect ──
  /** Opens the person's browser at Sochen's sign-in, waits for the code on a loopback address, and keeps what it gets. */
  async function connect() {
    if (!enabled()) throw new CloudError("Sochen Cloud isn't part of this build.");
    const box = secrets.available();
    // Linux without a keyring: nothing is kept until the person has chosen the fixed key, after being told what it means.
    if (!box.ok) throw new CloudError(box.reason ?? "Tokens can't be kept safely on this computer.", { reason: box.fallback ? "needs_fixed_key" : "no_keyring" });
    if (signingIn) return signingIn;
    signingIn = (async () => {
      const verifier = b64u(randomBytes(32));
      const challenge = b64u(createHash("sha256").update(verifier).digest());
      const state = b64u(randomBytes(16));
      const { port, code, close } = await listen(state);
      try {
        const redirect = `http://127.0.0.1:${port}/callback`;
        const url = new URL(`${authBase}/authorize`);
        // prompt=consent: Sochen shows its consent page on every Connect, even when the app was allowed before. Sochen accepts
        // the board's install key only within minutes of that approval, so a reconnect without it could not register a new key.
        url.search = new URLSearchParams({ prompt: "consent", response_type: "code", client_id: config.clientId, redirect_uri: redirect, scope: SCOPES.join(" "), state, code_challenge: challenge, code_challenge_method: "S256", resource }).toString();
        await openExternal(url.href);
        const granted = await code;
        const t = await tokenRequest({ grant_type: "authorization_code", code: granted, redirect_uri: redirect, code_verifier: verifier });
        if (!t.scope.split(" ").includes("cloud:computer")) throw new CloudError("Sochen didn't grant the terminal permission.");
        // The install key: made here, its private half kept here, its public half registered with Sochen, signed by itself.
        const { publicKey, privateKey } = generateKeyPairSync("ed25519");
        const rawPublic = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
        const keyId = sha256Hex(rawPublic);
        await saveTokens({ access: t.access, refresh: t.refresh, expiresAt: t.expiresAt });
        await secrets.set(KEY, JSON.stringify({ pkcs8: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"), keyId, publicKey: b64u(rawPublic) }));
        try {
          await api("POST", "/computer/key", { body: { public_key: b64u(rawPublic) }, signed: true });
        } catch (error) {
          await wipe();
          throw error;
        }
        await setState({ connected: true, connectedAt: new Date(now()).toISOString(), keyRegistered: true });
      } finally {
        close();
      }
    })().finally(() => {
      signingIn = null;
    });
    return signingIn;
  }

  /** The loopback listener for the sign-in's redirect. It answers only the one request with this run's state. */
  function listen(expectedState) {
    return new Promise((resolveListen, rejectListen) => {
      let settle;
      let abort;
      const code = new Promise((resolve, reject) => {
        settle = resolve;
        abort = reject;
      });
      code.catch(() => {});
      const server = createServer((req, res) => {
        const reply = (status, text) => res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(`<!doctype html><meta charset="utf-8"><title>Sochen Board</title><p style="font:16px system-ui;margin:3em auto;max-width:28em">${text}</p>`);
        if (loopbackRefusal(req, server.address()?.port)) return reply(403, "Not allowed.");
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname !== "/callback" || req.method !== "GET") return reply(404, "Not found.");
        if (url.searchParams.get("state") !== expectedState) return reply(400, "This sign-in doesn't belong to this Sochen Board. Close this tab and try again.");
        const granted = url.searchParams.get("code");
        if (url.searchParams.get("error") || !granted) {
          reply(200, "Sochen Cloud wasn't connected. You can close this tab.");
          return abort(new CloudError(url.searchParams.get("error") === "access_denied" ? "You didn't allow Sochen Board in Sochen." : "Sochen didn't send back a sign-in."));
        }
        reply(200, "Sochen Board is connected. You can close this tab.");
        settle(granted);
      });
      const timer = setTimeout(() => abort(new CloudError("The sign-in wasn't finished in time. Try again.")), SIGN_IN_WAIT_MS);
      timer.unref?.();
      server.on("error", rejectListen);
      server.listen(0, "127.0.0.1", () => resolveListen({ port: server.address().port, code, close: () => { clearTimeout(timer); server.close(); server.closeAllConnections?.(); } }));
    });
  }

  async function disconnect() {
    const t = tokens();
    await wipe();
    // Best effort: tell Sochen to forget the tokens too. The person can also remove the app on sochen.dev.
    if (t) {
      await fetch(`${authBase}/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: config.clientId, token: t.refresh, token_type_hint: "refresh_token" }).toString() }).catch(() => {});
    }
  }

  // ── What the windows may ask ──
  const credits = () => api("GET", "/credits");
  const computer = () => api("GET", "/computer/status");
  const startComputer = () => api("POST", "/computer/start", { headers: { "idempotency-key": randomUUID() } });
  const stopComputer = () => api("POST", "/computer/stop", { headers: { "idempotency-key": randomUUID() } });

  // ── The terminal ──
  function announce() {
    onTerminal({ type: "state", terminal: terminalView() });
  }
  const terminalView = () => (terminal ? { open: true, mode: terminal.mode, status: terminal.status, note: terminal.note ?? null } : { open: false, mode: null, status: "closed", note: null });

  function closeTerminal(note = "closed") {
    const t = terminal;
    terminal = null;
    if (t) {
      try {
        t.socket?.close();
      } catch {
        // already closed
      }
      onTerminal({ type: "state", terminal: { open: false, mode: null, status: "closed", note } });
    }
  }

  /**
   * Opens the terminal in `mode` ("view" first; "control" is the person's click). A ticket is asked for each
   * time and used once; the old terminal, if any, is closed first.
   */
  async function openTerminal({ mode = "view", cols = 80, rows = 24 } = {}) {
    if (mode !== "view" && mode !== "control") throw new CloudError("The terminal is view or control.");
    if (typeof WebSocketImpl !== "function") throw new CloudError("This build can't open a terminal socket.");
    closeTerminal("replaced");
    const size = (v, fallback) => (Number.isInteger(v) && v >= 2 && v <= 500 ? v : fallback);
    const ticket = await api("POST", "/computer/ticket", { body: { pane: "terminal", mode }, signed: true });
    const address = relayAddress(ticket.relay_url);
    if (!address || typeof ticket.ticket !== "string") throw new CloudError("Sochen sent a terminal address this board won't open.");
    const socket = new WebSocketImpl(address);
    socket.binaryType = "arraybuffer";
    const filter = createStreamFilter();
    const me = { socket, mode, status: "connecting", note: null };
    terminal = me;
    socket.onopen = () => {
      // The hello proves this board holds the install key the ticket was issued under.
      const timestamp = now();
      const proof = sign(null, Buffer.from(helloSigningString({ ticket: ticket.ticket, timestamp, mode })), installPrivateKey().privateKey);
      socket.send(JSON.stringify({ type: "hello", ticket: ticket.ticket, cols: size(cols, 80), rows: size(rows, 24), mode, ts: String(timestamp), sig: b64u(proof) }));
    };
    socket.onmessage = (event) => {
      if (terminal !== me) return;
      if (typeof event.data === "string") {
        let m;
        try {
          m = JSON.parse(event.data);
        } catch {
          return;
        }
        if (m.type === "ready") {
          // The mode is the one this board asked for. A relay that says another one is not trusted: closed, not believed.
          if (m.mode !== mode) {
            me.note = "The relay opened the terminal in a different mode than asked, so it was closed.";
            closeTerminal(me.note);
            return;
          }
          me.status = "open";
          announce();
        } else if (m.type === "cut" || m.type === "error") {
          me.status = "cut";
          me.note = String(m.reason ?? m.message ?? "The terminal was closed.").slice(0, 200);
          announce();
        } else if (m.type === "exit") {
          me.note = "The shell on your computer ended. Connect again for a new one.";
          announce();
        }
        return;
      }
      const bytes = filter.push(new Uint8Array(event.data));
      if (bytes.length > 0) onTerminal({ type: "data", bytes });
    };
    socket.onclose = () => {
      if (terminal === me) {
        terminal = null;
        onTerminal({ type: "state", terminal: { open: false, mode: null, status: "closed", note: me.note ?? "The terminal closed." } });
      }
    };
    socket.onerror = () => {
      if (terminal === me && me.status === "connecting") me.note = "Couldn't reach the terminal relay.";
    };
    announce();
    return terminalView();
  }

  /** Keystrokes: only a control terminal forwards them. A view terminal drops them here, and the relay and the machine drop them again. */
  function terminalInput(data) {
    if (!terminal || terminal.mode !== "control" || terminal.status !== "open" || typeof data !== "string" || data.length === 0 || data.length > MAX_INPUT) return false;
    terminal.socket.send(JSON.stringify({ type: "input", data }));
    return true;
  }
  function terminalResize(cols, rows) {
    if (!terminal || terminal.mode !== "control" || terminal.status !== "open" || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 500 || rows > 500) return false;
    terminal.socket.send(JSON.stringify({ type: "resize", cols, rows }));
    return true;
  }

  /** What a window may know. Never a token or the key. */
  function view() {
    const state = getState() ?? {};
    return {
      enabled: enabled(),
      connected: Boolean(state.connected) && Boolean(tokens()),
      connectedAt: state.connectedAt ?? null,
      keyring: secrets.available(),
      terminal: terminalView(),
    };
  }

  return { enabled, view, connect, disconnect, credits, computer, startComputer, stopComputer, openTerminal, closeTerminal, terminalInput, terminalResize };
}

export { CloudError };

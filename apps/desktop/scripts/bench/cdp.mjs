/**
 * A small Chrome DevTools Protocol client over Node's own WebSocket: one
 * connection per target (a page, or the main process's inspector). No
 * dependencies, nothing leaves 127.0.0.1.
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.next = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message}${msg.error.data ? `: ${msg.error.data}` : ""}`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params);
      }
    });
    ws.addEventListener("close", () => {
      for (const { reject } of this.pending.values()) reject(new Error("the target closed"));
      this.pending.clear();
    });
  }

  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => resolve(new Cdp(ws)), { once: true });
      ws.addEventListener("error", () => reject(new Error(`could not connect to ${url}`)), { once: true });
    });
  }

  send(method, params = {}) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  /** Evaluate an expression (awaiting promises) and return its value. */
  async eval(expression, { timeout = 120_000 } = {}) {
    const run = this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, allowUnsafeEvalBlockedByCSP: true });
    const r = await Promise.race([run, sleep(timeout).then(() => ({ timedOut: true }))]);
    if (r.timedOut) throw new Error(`evaluation timed out: ${expression.slice(0, 80)}`);
    if (r.exceptionDetails) {
      throw new Error(`page error: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    }
    return r.result.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

/** The DevTools targets on a local debugging port. */
export async function listTargets(port) {
  const r = await fetch(`http://127.0.0.1:${port}/json/list`);
  return r.json();
}

/** Wait until a target matching `match` exists, and connect to it. */
export async function waitForTarget(port, match, { timeout = 60_000, every = 20 } = {}) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    try {
      const target = (await listTargets(port)).find(match);
      if (target) return { target, cdp: await Cdp.connect(target.webSocketDebuggerUrl) };
    } catch {
      // the port is not listening yet
    }
    await sleep(every);
  }
  throw new Error("timed out waiting for a DevTools target");
}

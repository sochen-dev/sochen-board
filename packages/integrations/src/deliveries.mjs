/**
 * Posts that are never sent twice.
 *
 * A post can be cut short anywhere: the app crashes after the service took
 * it but before we wrote that down, or the answer never comes. So every
 * post has a key, and two receipts in the local store (the `receipts`
 * table) say what is known about it:
 *
 *   delivery-intent:<key>  written, and committed, before the request goes
 *   delivery:<key>         written once the service said it was done
 *
 * A post that finds its own intent but no receipt may have gone out. It
 * then asks the service first, where the service can be asked: GitHub and
 * HubSpot posts carry a marker we look for, a Linear comment's id is
 * derived from the key, a Slack bot post carries the key's tag in its
 * metadata. Where it cannot be asked (a Slack webhook), the post is not
 * repeated and is reported as "may not have been sent": a missed line is
 * better than the same line twice. An error that proves nothing was sent
 * (a 4xx, a rate limit, no connection) clears the intent, so a later try
 * posts normally.
 */

const json = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
};

export class Deliveries {
  /**
   * @param {object} o
   * @param {{ sql(text: string): { get(...a: unknown[]): any, run(...a: unknown[]): any } }} o.store
   * @param {() => number} [o.now]
   */
  constructor({ store, now = Date.now }) {
    this.store = store;
    this.now = now;
  }

  read(id) {
    const row = this.store.sql("SELECT result, created_at FROM receipts WHERE request_id = ?").get(id);
    return row ? { result: json(row.result), at: row.created_at } : null;
  }

  write(id, scope, result) {
    this.store.sql("INSERT OR IGNORE INTO receipts (request_id, scope, result, created_at) VALUES (?, ?, ?, ?)").run(
      id, scope, JSON.stringify(result ?? {}), new Date(this.now()).toISOString(),
    );
  }

  /** What is known about a key: "sent", "uncertain" (may have gone out) or null. */
  status(key) {
    const done = this.read(`delivery:${key}`);
    if (done) return done.result.uncertain ? "uncertain" : "sent";
    return this.read(`delivery-intent:${key}`) ? "uncertain" : null;
  }

  /**
   * Send once.
   * @param {object} o
   * @param {string} o.key the post's idempotency key
   * @param {"marker"|"id"|"metadata"|"natural"|"none"} o.dedupe whether the service can be asked
   * @param {(o: { check: boolean, since: string }) => Promise<object>} o.send performs the post;
   *   with `check`, it looks for an earlier one first
   * @returns {Promise<object>} the post's result, with `already` when it was there
   *   before and `uncertain` when it may or may not have gone out
   */
  async deliver({ key, dedupe, send }) {
    const done = this.read(`delivery:${key}`);
    if (done) return { ...done.result, already: true };
    const intent = this.read(`delivery-intent:${key}`);
    if (intent && dedupe === "none") {
      const result = { uncertain: true };
      this.write(`delivery:${key}`, "delivery", result);
      return result;
    }
    const since = intent?.at ?? new Date(this.now()).toISOString();
    if (!intent) this.write(`delivery-intent:${key}`, "delivery.intent", { at: since });
    let result;
    try {
      result = (await send({ check: Boolean(intent), since })) ?? {};
    } catch (err) {
      if (err?.notSent === true) this.store.sql("DELETE FROM receipts WHERE request_id = ?").run(`delivery-intent:${key}`);
      throw err;
    }
    this.write(`delivery:${key}`, "delivery", result);
    return result;
  }
}

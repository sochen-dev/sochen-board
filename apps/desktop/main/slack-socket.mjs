/**
 * The Socket Mode listener: one WebSocket to Slack, opened from the main
 * process with the app-level token, so a desktop app needs no public
 * address. Slack sends each event as an envelope that must be acknowledged;
 * the board acknowledges first, then looks at it.
 *
 * One listener per Slack app: Slack shares events among every open socket
 * of an app, so two boards on one app would each get a random share of the
 * mentions. Slack's `hello` says how many sockets are open (including
 * this one); above one, this board disconnects, stays off, and says why in
 * Settings (ANOTHER_BOARD). The same count can briefly read two when this
 * board reconnects itself, so a reconnect gets one more look before it is
 * refused.
 *
 * Nothing is kept for later: events while the board is closed, or while
 * this socket is down, are not replayed.
 */
import { ANOTHER_BOARD, ackFor, disconnectIn, editIn, helloIn, mentionIn, parseFrame, socketUrl } from "@sochen/integrations";

const OPEN = 1;
const BACKOFF = [1_000, 2_000, 5_000, 15_000, 30_000, 60_000];

/**
 * @param {object} o
 * @param {() => Promise<string>} o.open  a fresh socket address from Slack (apps.connections.open)
 * @param {(mention: object) => unknown} o.onMention
 * @param {(edit: { channel: string, ts: string }) => unknown} [o.onEdit]
 * @param {() => void} [o.onChange]  the state shown in Settings changed
 * @param {new (url: string) => WebSocket} [o.WebSocketImpl]  Node's own WebSocket unless a test gives one
 */
export function createSlackSocket({ open, onMention, onEdit = () => {}, onChange = () => {}, WebSocketImpl = globalThis.WebSocket, timers = { set: setTimeout, clear: clearTimeout }, random = Math.random, log = () => {} }) {
  let running = false;
  let ws = null;
  let timer = null;
  let attempt = 0; // failed tries in a row, for the backoff
  let reconnects = 0; // sockets opened since start(), the first one aside
  let looked = false; // a reconnect already got its second look at the connection count
  let state = { status: "off", reason: null, connections: null, since: null };

  const set = (patch) => {
    state = { ...state, ...patch };
    onChange();
  };
  const wait = (ms) => {
    timers.clear(timer);
    timer = timers.set(connect, ms);
  };
  const drop = () => {
    const old = ws;
    ws = null;
    if (!old) return;
    old.onmessage = old.onclose = old.onerror = old.onopen = null;
    try {
      old.close();
    } catch {
      // already closed
    }
  };
  const backoff = () => {
    const base = BACKOFF[Math.min(attempt, BACKOFF.length - 1)];
    attempt += 1;
    return Math.round(base * (0.75 + random() * 0.5));
  };

  async function connect() {
    timer = null;
    if (!running) return;
    if (typeof WebSocketImpl !== "function") {
      running = false;
      return set({ status: "error", reason: "this build has no WebSocket, so Slack mentions cannot listen" });
    }
    set({ status: "connecting", reason: null });
    let url;
    try {
      url = socketUrl(await open());
      if (!url) throw new Error("Slack gave an address that is not its own");
    } catch (err) {
      if (!running) return;
      set({ status: "error", reason: String(err.message ?? err) });
      return wait(backoff());
    }
    if (!running) return;
    drop();
    const socket = new WebSocketImpl(url);
    ws = socket;
    socket.onmessage = (event) => received(socket, event.data);
    socket.onerror = () => log("slack socket: an error on the connection");
    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      if (!running) return;
      set({ status: "error", reason: "the connection closed; reconnecting" });
      reconnects += 1;
      wait(backoff());
    };
  }

  function received(socket, raw) {
    if (ws !== socket) return;
    const frame = parseFrame(typeof raw === "string" || Buffer.isBuffer(raw) ? raw : String(raw));
    if (!frame) return;
    // Acknowledged first, whatever it is: an envelope left alone is sent again.
    const ack = ackFor(frame);
    if (ack && socket.readyState === OPEN) socket.send(ack);
    const hello = helloIn(frame);
    if (hello) {
      if (hello.tooMany) {
        // After our own reconnect the old socket may not be gone from Slack's count yet: look once more.
        if (reconnects > 0 && !looked) {
          looked = true;
          drop();
          return wait(3_000);
        }
        stop();
        return set({ status: "refused", reason: ANOTHER_BOARD, connections: hello.connections });
      }
      attempt = 0;
      looked = false;
      return set({ status: "connected", reason: null, connections: hello.connections, since: new Date().toISOString() });
    }
    if (disconnectIn(frame)) {
      // Slack is rotating the socket: open the next one at once, after this one is closed.
      drop();
      reconnects += 1;
      return wait(500);
    }
    const mention = mentionIn(frame);
    const edit = mention ? null : editIn(frame);
    const task = mention ? () => onMention(mention) : edit ? () => onEdit(edit) : null;
    if (!task) return;
    Promise.resolve()
      .then(task)
      .catch((err) => log(`slack mention: ${String(err.message ?? err)}`));
  }

  function stop() {
    running = false;
    timers.clear(timer);
    timer = null;
    drop();
  }

  return {
    start() {
      if (running) return;
      running = true;
      attempt = 0;
      reconnects = 0;
      looked = false;
      set({ status: "connecting", reason: null, connections: null });
      connect();
    },
    stop() {
      stop();
      set({ status: "off", reason: null, connections: null, since: null });
    },
    state: () => ({ ...state }),
  };
}

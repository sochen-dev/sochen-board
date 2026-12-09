/**
 * What comes out of a cloud computer's terminal is the computer's own say-so, and so is treated as
 * untrusted (security review C10.1). This filter runs in the main process on the raw bytes, before any
 * window sees them, and keeps a terminal to drawing text:
 *
 *   - every OSC string is dropped, whole: clipboard writes (OSC 52), window and icon titles (0, 1, 2),
 *     hyperlinks whose shown text and real address differ (8), colour and cwd reports, shell marks. The
 *     pane makes links itself from the plain addresses it can see, and shows the real address first.
 *   - DCS, APC, PM and SOS strings are dropped, whole (sixel, graphics, terminal-info queries).
 *   - window operations (CSI ... t: title stack, resizing, reports) are dropped.
 *   - the 8-bit forms of those introducers (U+0080 to U+009F) are dropped, in every state: whatever
 *     bytes leave this filter, a C2 followed by 80..9F never does (every output byte goes through emit).
 *
 * A string ends where a real terminal ends it: BEL (OSC only), ST (ESC \ or the 8-bit form), CAN or SUB,
 * and, for an OSC, a newline (which is kept, so the text after it is drawn). One that never ends is given
 * up on after MAX_STRING bytes (4 KB) instead of hiding the output after it. The screen (screen.js) ends
 * its strings by the same rules, so the two agree on what is hidden.
 *
 * It keeps its place between chunks, so a sequence split across two reads is still removed.
 * Everything else, including colours, cursor movement and screen modes, passes through unchanged.
 * Device reports, mode queries, bracketed paste, focus and mouse modes pass the filter too, and are safe
 * only because the screen implements none of them and answers nothing. If the screen is ever replaced by
 * a full emulator, this filter must first drop those (security review, "what must hold").
 */

const ESC = 0x1b;
const BEL = 0x07;
const CAN = 0x18;
const SUB = 0x1a;
export const MAX_STRING = 4 * 1024;
const MAX_CSI = 128;

export function createStreamFilter() {
  let state = "normal"; // normal | esc | csi | osc | osc-esc | str | str-esc
  let held = []; // bytes of an escape or CSI sequence not yet known to be safe
  let length = 0; // bytes swallowed by the string in progress
  let c2 = false; // the last byte seen in a string was C2 (so 9C next is the 8-bit ST)
  let pendingC2 = false; // a C2 was seen and not yet emitted: it may start U+0080..U+009F

  /** @param {Uint8Array} chunk @returns {Uint8Array} */
  function push(chunk) {
    const out = [];
    /** The only way a byte leaves the filter. */
    const emit = (b) => {
      if (pendingC2) {
        pendingC2 = false;
        if (b >= 0x80 && b <= 0x9f) return; // C2 80..9F: dropped, with the C2 held back
        out.push(0xc2);
      }
      if (b === 0xc2) pendingC2 = true;
      else out.push(b);
    };
    const emitHeld = () => {
      for (const b of held) emit(b);
      held = [];
    };
    const startString = (kind) => {
      state = kind;
      length = 0;
      c2 = false;
      held = [];
    };
    for (let i = 0; i < chunk.length; i += 1) {
      const b = chunk[i];
      switch (state) {
        case "normal":
          if (b === ESC) {
            state = "esc";
            held = [b];
          } else {
            emit(b);
          }
          break;
        case "esc":
          if (b === 0x5d) {
            startString("osc"); // ESC ]
          } else if (b === 0x50 || b === 0x5f || b === 0x5e || b === 0x58) {
            startString("str"); // ESC P, _, ^, X
          } else if (b === 0x5b) {
            state = "csi";
            held.push(b);
          } else if (b >= 0x20 && b <= 0x2f) {
            held.push(b); // an intermediate: ESC ( B and the like; the final comes next
            if (held.length > 8) {
              state = "normal";
              held = [];
            }
          } else if (b === ESC) {
            held = [b]; // a second ESC restarts it
          } else {
            // ESC followed by the final byte (or by C2: the emit guard sees what follows it).
            emitHeld();
            state = "normal";
            emit(b);
          }
          break;
        case "csi":
          held.push(b);
          if (b >= 0x40 && b <= 0x7e) {
            // The final byte: window operations are dropped, the rest passes.
            if (b !== 0x74) emitHeld();
            held = [];
            state = "normal";
          } else if (b === ESC) {
            held = [b];
            state = "esc";
          } else if (held.length > MAX_CSI || b < 0x20 || b > 0x3f) {
            // Not a CSI we know (a control byte inside, a byte above 7E, or far too long): drop what was held.
            held = [];
            state = "normal";
            if (b === 0xc2) pendingC2 = true;
          }
          break;
        case "osc":
        case "str":
          length += 1;
          if (b === BEL && state === "osc") {
            state = "normal";
          } else if (b === CAN || b === SUB || (b === 0x9c && c2)) {
            state = "normal"; // cancelled, or the 8-bit ST (C2 9C)
          } else if (b === 0x0a && state === "osc") {
            state = "normal";
            emit(b); // an OSC doesn't run across lines; the newline is drawn
          } else if (b === ESC) {
            state = state === "osc" ? "osc-esc" : "str-esc";
          } else if (length > MAX_STRING) {
            state = "normal";
          }
          c2 = b === 0xc2;
          break;
        case "osc-esc":
        case "str-esc":
          if (b === 0x5c) {
            state = "normal"; // ST
          } else if (b === ESC) {
            // stay: another ESC
          } else {
            // ESC followed by something else ends the string and starts a new sequence.
            state = "esc";
            held = [ESC];
            i -= 1;
          }
          break;
        default:
          state = "normal";
      }
    }
    return Uint8Array.from(out);
  }

  return { push };
}

/** For a test or a one-shot string. */
export function stripControlStrings(bytes) {
  return createStreamFilter().push(bytes);
}

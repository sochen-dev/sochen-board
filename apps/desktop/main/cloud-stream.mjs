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
 *   - the 8-bit forms of those introducers (U+0080 to U+009F) are dropped.
 *
 * It keeps its place between chunks, so a sequence split across two reads is still removed, and a string
 * that never ends is given up on after MAX_STRING bytes instead of hiding everything after it.
 * Everything else, including colours, cursor movement and screen modes, passes through unchanged.
 */

const ESC = 0x1b;
const BEL = 0x07;
export const MAX_STRING = 16 * 1024;
const MAX_CSI = 128;

export function createStreamFilter() {
  let state = "normal"; // normal | esc | csi | osc | osc-esc | str | str-esc | c1
  let held = []; // bytes of an escape or CSI sequence not yet known to be safe
  let length = 0; // bytes swallowed by the string in progress

  /** @param {Uint8Array} chunk @returns {Uint8Array} */
  function push(chunk) {
    const out = [];
    for (let i = 0; i < chunk.length; i += 1) {
      const b = chunk[i];
      switch (state) {
        case "normal":
          if (b === ESC) {
            state = "esc";
            held = [b];
          } else if (b === 0xc2) {
            state = "c1"; // possibly U+0080..U+009F (C2 80..C2 9F)
          } else {
            out.push(b);
          }
          break;
        case "c1":
          state = "normal";
          if (b >= 0x80 && b <= 0x9f) break; // dropped
          out.push(0xc2);
          if (b === ESC) {
            state = "esc";
            held = [b];
          } else if (b === 0xc2) {
            state = "c1";
          } else {
            out.push(b);
          }
          break;
        case "esc":
          if (b === 0x5d) {
            state = "osc"; // ESC ]
            length = 0;
            held = [];
          } else if (b === 0x50 || b === 0x5f || b === 0x5e || b === 0x58) {
            state = "str"; // ESC P, _, ^, X
            length = 0;
            held = [];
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
            out.push(...held, b);
            held = [];
            state = "normal";
          }
          break;
        case "csi":
          held.push(b);
          if (b >= 0x40 && b <= 0x7e) {
            // The final byte: window operations are dropped, the rest passes.
            if (b !== 0x74) out.push(...held);
            held = [];
            state = "normal";
          } else if (b === ESC) {
            held = [b];
            state = "esc";
          } else if (held.length > MAX_CSI || b < 0x20 || b > 0x3f) {
            // Not a CSI we know (a control byte inside, or far too long): drop what was held.
            held = [];
            state = "normal";
            if (b === ESC) state = "esc";
          }
          break;
        case "osc":
        case "str":
          length += 1;
          if (b === BEL && state === "osc") {
            state = "normal";
          } else if (b === ESC) {
            state = state === "osc" ? "osc-esc" : "str-esc";
          } else if (length > MAX_STRING) {
            state = "normal";
          }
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

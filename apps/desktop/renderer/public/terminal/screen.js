/*
 * A small terminal screen, for the cloud terminal pane. It only draws what it is given: it has no
 * network, no clipboard, no title and no links of its own, and it never answers a query (no device
 * reports go back to the computer). OSC, DCS, APC, PM and SOS strings are swallowed whole, as a second
 * line behind the main process's filter (main/cloud-stream.mjs). A classic script, not a module, because
 * the pane runs in a sandboxed frame with no origin (terminal.html).
 *
 * Handles: printing with wrap, C0 controls, cursor movement and positioning, erase in display and line,
 * insert and delete of lines and characters, scroll regions and scrolling, save and restore cursor, the
 * alternate screen, cursor visibility, and SGR colours (16, 256 and truecolour) with bold, dim, italic,
 * underline, inverse and strikethrough. Wide characters are drawn one cell wide.
 */
(function (root) {
  "use strict";

  function blank(width, attr) {
    var row = new Array(width);
    for (var i = 0; i < width; i += 1) row[i] = { ch: " ", a: attr };
    return row;
  }
  // The longest string (OSC, DCS, ...) the screen waits through before giving up on it.
  var MAX_STRING = 4096;
  var DEFAULT = Object.freeze({ fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false, strike: false });

  function Screen(cols, rows, scrollbackMax) {
    this.cols = Math.max(2, cols | 0);
    this.rows = Math.max(2, rows | 0);
    this.scrollbackMax = scrollbackMax == null ? 2000 : scrollbackMax;
    this.scrollback = [];
    this.attr = DEFAULT;
    this.main = this.fresh();
    this.alt = null;
    this.grid = this.main;
    this.x = 0;
    this.y = 0;
    this.pending = false; // the cursor is past the last column, wrap before the next character
    this.saved = null;
    this.top = 0;
    this.bottom = this.rows - 1;
    this.cursorVisible = true;
    this.autowrap = true;
    this.state = "ground"; // ground | esc | csi | string | string-esc | charset
    this.params = "";
    this.stringKind = ""; // "osc" or "other" (DCS, APC, PM, SOS)
    this.stringLength = 0;
    this.stringC2 = false;
    this.leftover = "";
    this.dirty = true;
  }

  Screen.prototype.fresh = function () {
    var g = [];
    for (var i = 0; i < this.rows; i += 1) g.push(blank(this.cols, DEFAULT));
    return g;
  };

  Screen.prototype.resize = function (cols, rows) {
    cols = Math.max(2, cols | 0);
    rows = Math.max(2, rows | 0);
    var self = this;
    function fit(grid) {
      while (grid.length > rows) {
        var gone = grid.shift();
        if (grid === self.main) self.pushScrollback(gone);
        self.y = Math.max(0, self.y - 1);
      }
      while (grid.length < rows) grid.push(blank(cols, DEFAULT));
      for (var r = 0; r < grid.length; r += 1) {
        var row = grid[r];
        if (row.length > cols) row.length = cols;
        while (row.length < cols) row.push({ ch: " ", a: DEFAULT });
      }
    }
    this.cols = cols;
    this.rows = rows;
    fit(this.main);
    if (this.alt) fit(this.alt);
    this.top = 0;
    this.bottom = rows - 1;
    this.x = Math.min(this.x, cols - 1);
    this.y = Math.min(this.y, rows - 1);
    this.pending = false;
    this.dirty = true;
  };

  Screen.prototype.pushScrollback = function (row) {
    this.scrollback.push(row);
    if (this.scrollback.length > this.scrollbackMax) this.scrollback.shift();
  };

  // Every count that comes from the stream is clamped to the screen before it is used as a loop bound
  // (security review M7: ESC [ 99999999999999 S used to hold this script for minutes).
  Screen.prototype.scrollUp = function (n) {
    n = Math.min(n, this.bottom - this.top + 1);
    for (var i = 0; i < n; i += 1) {
      var gone = this.grid.splice(this.top, 1)[0];
      if (this.grid === this.main && this.top === 0) this.pushScrollback(gone);
      this.grid.splice(this.bottom, 0, blank(this.cols, this.attr));
    }
  };
  Screen.prototype.scrollDown = function (n) {
    n = Math.min(n, this.bottom - this.top + 1);
    for (var i = 0; i < n; i += 1) {
      this.grid.splice(this.bottom, 1);
      this.grid.splice(this.top, 0, blank(this.cols, this.attr));
    }
  };

  Screen.prototype.lineFeed = function () {
    if (this.y === this.bottom) this.scrollUp(1);
    else if (this.y < this.rows - 1) this.y += 1;
  };

  Screen.prototype.put = function (ch) {
    if (this.pending && this.autowrap) {
      this.x = 0;
      this.lineFeed();
    }
    this.pending = false;
    this.grid[this.y][this.x] = { ch: ch, a: this.attr };
    if (this.x === this.cols - 1) this.pending = true;
    else this.x += 1;
  };

  function num(text, fallback) {
    var n = parseInt(text, 10);
    return isNaN(n) ? fallback : n;
  }

  Screen.prototype.write = function (text) {
    text = this.leftover + text;
    this.leftover = "";
    for (var i = 0; i < text.length; i += 1) {
      var c = text[i];
      var code = c.charCodeAt(0);
      switch (this.state) {
        case "string":
          // Ends where a terminal ends it (and where main/cloud-stream.mjs does): BEL (OSC only), ST,
          // CAN, SUB, a newline in an OSC, or after MAX_STRING characters. Never hides more than that.
          this.stringLength += 1;
          if ((code === 7 && this.stringKind === "osc") || code === 0x18 || code === 0x1a || code === 0x9c || (code === 0x0a && this.stringKind === "osc")) this.state = "ground";
          else if (code === 0x1b) this.state = "string-esc";
          else if (this.stringLength > MAX_STRING) this.state = "ground";
          break;
        case "string-esc":
          if (code === 0x5c) this.state = "ground";
          else if (code === 0x1b) this.state = "string-esc";
          else {
            // ESC then something else ends the string and starts a new sequence.
            this.state = "esc";
            i -= 1;
          }
          break;
        case "charset":
          this.state = "ground"; // the designator after ESC ( or ESC ): ignored
          break;
        case "esc":
          this.state = "ground";
          if (c === "[") {
            this.state = "csi";
            this.params = "";
          } else if (c === "]" || c === "P" || c === "_" || c === "^" || c === "X") {
            this.state = "string";
            this.stringKind = c === "]" ? "osc" : "other";
            this.stringLength = 0;
          }
          else if (c === "(" || c === ")" || c === "*" || c === "+" || c === "#") this.state = "charset";
          else if (c === "7") this.save();
          else if (c === "8") this.restore();
          else if (c === "D") this.lineFeed();
          else if (c === "E") {
            this.x = 0;
            this.pending = false;
            this.lineFeed();
          } else if (c === "M") {
            if (this.y === this.top) this.scrollDown(1);
            else if (this.y > 0) this.y -= 1;
          } else if (c === "c") this.reset();
          break;
        case "csi":
          if (code >= 0x40 && code <= 0x7e) {
            this.state = "ground";
            this.csi(c, this.params);
          } else if (code === 0x1b) {
            this.state = "esc";
          } else if (this.params.length < 64) {
            this.params += c;
          } else {
            this.state = "ground";
          }
          break;
        default: // ground
          if (code === 0x1b) this.state = "esc";
          else if (code === 0x0d) {
            this.x = 0;
            this.pending = false;
          } else if (code === 0x0a || code === 0x0b || code === 0x0c) {
            this.lineFeed();
          } else if (code === 0x08) {
            if (this.x > 0) this.x -= 1;
            this.pending = false;
          } else if (code === 0x09) {
            this.x = Math.min(this.cols - 1, (this.x & ~7) + 8);
            this.pending = false;
          } else if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
            // BEL, SO, SI and the rest of C0 and C1: nothing to draw
          } else {
            // A surrogate pair is one character: keep both halves together.
            if (code >= 0xd800 && code <= 0xdbff) {
              if (i + 1 >= text.length) {
                this.leftover = c;
                break;
              }
              c += text[i + 1];
              i += 1;
            }
            this.put(c);
          }
      }
    }
    this.dirty = true;
  };

  Screen.prototype.save = function () {
    this.saved = { x: this.x, y: this.y, attr: this.attr, pending: this.pending };
  };
  Screen.prototype.restore = function () {
    if (!this.saved) return;
    this.x = Math.min(this.saved.x, this.cols - 1);
    this.y = Math.min(this.saved.y, this.rows - 1);
    this.attr = this.saved.attr;
    this.pending = this.saved.pending;
  };
  Screen.prototype.reset = function () {
    this.attr = DEFAULT;
    this.main = this.fresh();
    this.alt = null;
    this.grid = this.main;
    this.x = this.y = 0;
    this.top = 0;
    this.bottom = this.rows - 1;
    this.pending = false;
    this.cursorVisible = true;
    this.autowrap = true;
  };

  Screen.prototype.eraseRow = function (y, from, to) {
    var row = this.grid[y];
    for (var x = from; x <= to && x < this.cols; x += 1) row[x] = { ch: " ", a: this.attr.bg || this.attr.inverse ? { fg: null, bg: this.attr.bg, bold: false, dim: false, italic: false, underline: false, inverse: false, strike: false } : DEFAULT };
  };

  Screen.prototype.csi = function (final, raw) {
    var priv = /^[?<=>]/.test(raw) ? raw[0] : "";
    var body = priv ? raw.slice(1) : raw;
    var p = body.split(";");
    var n = num(p[0], 0);
    // A count is never larger than the screen: the largest any operation can use is one more than a full row or column.
    var one = Math.min(n || 1, Math.max(this.rows, this.cols) + 1);
    this.pending = final === "m" || final === "h" || final === "l" ? this.pending : false;
    switch (final) {
      case "A": this.y = Math.max(this.top > this.y ? 0 : this.top, this.y - one); break;
      case "B": this.y = Math.min(this.y > this.bottom ? this.rows - 1 : this.bottom, this.y + one); break;
      case "C": this.x = Math.min(this.cols - 1, this.x + one); break;
      case "D": this.x = Math.max(0, this.x - one); break;
      case "E": this.x = 0; this.y = Math.min(this.rows - 1, this.y + one); break;
      case "F": this.x = 0; this.y = Math.max(0, this.y - one); break;
      case "G": this.x = Math.min(this.cols - 1, one - 1); break;
      case "H": case "f":
        this.y = Math.min(this.rows - 1, Math.max(0, num(p[0], 1) - 1));
        this.x = Math.min(this.cols - 1, Math.max(0, num(p[1], 1) - 1));
        break;
      case "d": this.y = Math.min(this.rows - 1, one - 1); break;
      case "J":
        if (n === 0) { this.eraseRow(this.y, this.x, this.cols - 1); for (var r = this.y + 1; r < this.rows; r += 1) this.eraseRow(r, 0, this.cols - 1); }
        else if (n === 1) { for (var r1 = 0; r1 < this.y; r1 += 1) this.eraseRow(r1, 0, this.cols - 1); this.eraseRow(this.y, 0, this.x); }
        else if (n === 2) { for (var r2 = 0; r2 < this.rows; r2 += 1) this.eraseRow(r2, 0, this.cols - 1); }
        else if (n === 3) this.scrollback = [];
        break;
      case "K":
        if (n === 0) this.eraseRow(this.y, this.x, this.cols - 1);
        else if (n === 1) this.eraseRow(this.y, 0, this.x);
        else if (n === 2) this.eraseRow(this.y, 0, this.cols - 1);
        break;
      case "L": if (this.y >= this.top && this.y <= this.bottom) { var t = this.top; this.top = this.y; this.scrollDown(Math.min(one, this.bottom - this.y + 1)); this.top = t; } break;
      case "M": if (this.y >= this.top && this.y <= this.bottom) { this.deleteLines(Math.min(one, this.bottom - this.y + 1)); } break;
      case "P": { var row = this.grid[this.y]; var cut = Math.min(one, this.cols - this.x); row.splice(this.x, cut); for (var k = 0; k < cut; k += 1) row.push({ ch: " ", a: DEFAULT }); break; }
      case "@": { var row2 = this.grid[this.y]; var add = Math.min(one, this.cols - this.x); for (var m = 0; m < add; m += 1) row2.splice(this.x, 0, { ch: " ", a: DEFAULT }); row2.length = this.cols; break; }
      case "X": this.eraseRow(this.y, this.x, this.x + one - 1); break;
      case "S": this.scrollUp(one); break;
      case "T": this.scrollDown(one); break;
      case "r": {
        var top = num(p[0], 1) - 1;
        var bottom = num(p[1], this.rows) - 1;
        if (top >= 0 && bottom > top && bottom < this.rows) { this.top = top; this.bottom = bottom; } else { this.top = 0; this.bottom = this.rows - 1; }
        this.x = 0; this.y = 0;
        break;
      }
      case "s": this.save(); break;
      case "u": this.restore(); break;
      case "m": this.sgr(p); break;
      case "h": case "l": if (priv === "?") this.mode(p, final === "h"); break;
      default: break; // reports, window operations, cursor style: nothing, and never an answer
    }
  };

  Screen.prototype.deleteLines = function (n) {
    for (var i = 0; i < n; i += 1) {
      this.grid.splice(this.y, 1);
      this.grid.splice(this.bottom, 0, blank(this.cols, this.attr));
    }
  };

  Screen.prototype.mode = function (list, on) {
    for (var i = 0; i < list.length; i += 1) {
      var m = num(list[i], 0);
      if (m === 25) this.cursorVisible = on;
      else if (m === 7) this.autowrap = on;
      else if (m === 1049 || m === 47 || m === 1047) this.useAlt(on, m === 1049);
    }
  };

  Screen.prototype.useAlt = function (on, keepCursor) {
    if (on && !this.alt) {
      if (keepCursor) this.save();
      this.alt = this.fresh();
      this.grid = this.alt;
      this.top = 0;
      this.bottom = this.rows - 1;
    } else if (!on && this.alt) {
      this.alt = null;
      this.grid = this.main;
      this.top = 0;
      this.bottom = this.rows - 1;
      if (keepCursor) this.restore();
    }
  };

  var BASIC = ["#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5", "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff"];
  function color256(n) {
    if (n < 16) return BASIC[n];
    if (n >= 232) { var v = 8 + (n - 232) * 10; return "rgb(" + v + "," + v + "," + v + ")"; }
    n -= 16;
    var lvl = [0, 95, 135, 175, 215, 255];
    return "rgb(" + lvl[Math.floor(n / 36)] + "," + lvl[Math.floor(n / 6) % 6] + "," + lvl[n % 6] + ")";
  }
  function clamp255(v) { return Math.max(0, Math.min(255, num(v, 0))); }

  Screen.prototype.sgr = function (p) {
    var a = Object.assign({}, this.attr);
    for (var i = 0; i < p.length; i += 1) {
      var n = p[i] === "" ? 0 : num(p[i], 0);
      if (n === 0) a = Object.assign({}, DEFAULT);
      else if (n === 1) a.bold = true;
      else if (n === 2) a.dim = true;
      else if (n === 3) a.italic = true;
      else if (n === 4) a.underline = true;
      else if (n === 7) a.inverse = true;
      else if (n === 9) a.strike = true;
      else if (n === 22) { a.bold = false; a.dim = false; }
      else if (n === 23) a.italic = false;
      else if (n === 24) a.underline = false;
      else if (n === 27) a.inverse = false;
      else if (n === 29) a.strike = false;
      else if (n >= 30 && n <= 37) a.fg = BASIC[n - 30];
      else if (n === 39) a.fg = null;
      else if (n >= 40 && n <= 47) a.bg = BASIC[n - 40];
      else if (n === 49) a.bg = null;
      else if (n >= 90 && n <= 97) a.fg = BASIC[n - 90 + 8];
      else if (n >= 100 && n <= 107) a.bg = BASIC[n - 100 + 8];
      else if (n === 38 || n === 48) {
        var target = n === 38 ? "fg" : "bg";
        if (p[i + 1] === "5") { a[target] = color256(clamp255(p[i + 2])); i += 2; }
        else if (p[i + 1] === "2") { a[target] = "rgb(" + clamp255(p[i + 2]) + "," + clamp255(p[i + 3]) + "," + clamp255(p[i + 4]) + ")"; i += 4; }
      }
    }
    this.attr = Object.freeze(a);
  };

  /** The visible rows as plain text, trailing spaces trimmed: for tests and for copying. */
  Screen.prototype.text = function () {
    return this.grid.map(function (row) { return row.map(function (c) { return c.ch; }).join("").replace(/\s+$/, ""); });
  };

  /**
   * Pasted text made safe to send: control characters other than tab and newline are removed (ESC, DEL,
   * NUL, the C1 range, line and paragraph separators), and CR or CRLF become a newline. So a paste can't
   * carry an escape sequence or a hidden control to the shell.
   */
  Screen.cleanPaste = function (text) {
    return String(text).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, "");
  };

  root.SochenScreen = Screen;
  if (typeof module !== "undefined" && module.exports) module.exports = Screen;
})(typeof globalThis !== "undefined" ? globalThis : this);

/*
 * The cloud terminal's screen, inside a sandboxed frame. It receives terminal bytes from the page around
 * it, draws them (screen.js), and sends back only three things: what the person typed (in control mode),
 * the size of the screen, and the address of a link they clicked. Remote text is only ever put on the page
 * as text, never as markup. A link is made from an address that is itself visible in the text, and its
 * real address is shown at the bottom before anything opens; the page around it asks before opening.
 */
(function () {
  "use strict";
  var screenEl = document.getElementById("screen");
  var statusEl = document.getElementById("status");
  var probe = document.getElementById("probe");
  var screen = new SochenScreen(80, 24, 2000);
  var decoder = new TextDecoder("utf-8", { fatal: false });
  var mode = "view";
  var scheduled = false;
  // A paste with a newline waits here until the person says yes (Enter) or no (anything else).
  var pendingPaste = null;
  // What the main process sent that has not been drawn yet. At most CHUNK characters are drawn at a time,
  // so one burst of output (or one hostile sequence) can't hold this frame; the rest follows on the next turn.
  var backlog = "";
  var pumping = false;
  var CHUNK = 32 * 1024;
  var BACKLOG_MAX = 4 * 1024 * 1024;
  var URL_RE = /https?:\/\/[^\s<>"'`\\^{|}]+/g;

  function post(message) {
    message.sochenTerminal = true;
    window.parent.postMessage(message, "*");
  }

  function say(text, notice) {
    statusEl.textContent = text;
    statusEl.className = notice ? "notice" : "";
  }
  function idle() {
    if (pendingPaste !== null) return;
    say(mode === "control" ? "You are in control: what you type goes to your Sochen computer." : "View only: nothing you type is sent.", false);
  }

  function runKey(cell, link) {
    var a = cell.a;
    return [a.fg, a.bg, a.bold, a.dim, a.italic, a.underline, a.inverse, a.strike, link || ""].join("|");
  }

  function render() {
    scheduled = false;
    var frag = document.createDocumentFragment();
    screen.grid.forEach(function (row, y) {
      var line = document.createElement("div");
      var text = row.map(function (c) { return c.ch; }).join("");
      var linkAt = new Array(row.length).fill("");
      var m;
      URL_RE.lastIndex = 0;
      while ((m = URL_RE.exec(text))) {
        var url = m[0].replace(/[.,;:!?)\]]+$/, "");
        for (var i = m.index; i < m.index + url.length; i += 1) linkAt[i] = url;
      }
      var start = 0;
      while (start < row.length) {
        var cursor = screen.cursorVisible && y === screen.y && start === screen.x;
        var key = runKey(row[start], linkAt[start]);
        var end = start + 1;
        while (end < row.length && !(screen.cursorVisible && y === screen.y && end === screen.x) && runKey(row[end], linkAt[end]) === key) end += 1;
        var cell = row[start];
        var el = document.createElement(linkAt[start] ? "a" : "span");
        el.textContent = text.slice(start, end);
        var a = cell.a;
        var fg = a.inverse ? a.bg || "#0f0d0b" : a.fg;
        var bg = a.inverse ? a.fg || "#e5e5e5" : a.bg;
        if (fg) el.style.color = fg;
        if (bg) el.style.backgroundColor = bg;
        if (a.bold) el.style.fontWeight = "700";
        if (a.dim) el.style.opacity = "0.6";
        if (a.italic) el.style.fontStyle = "italic";
        if (a.underline || a.strike) el.style.textDecoration = (a.underline ? "underline " : "") + (a.strike ? "line-through" : "");
        if (linkAt[start]) {
          el.className = "link";
          el.dataset.url = linkAt[start];
        }
        if (cursor) el.className = (el.className + " cur").trim();
        line.appendChild(el);
        start = end;
      }
      if (!line.firstChild) line.textContent = " ";
      frag.appendChild(line);
    });
    screenEl.replaceChildren(frag);
  }
  function later() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(render);
  }

  function pump() {
    if (pumping) return;
    pumping = true;
    var turn = function () {
      var piece = backlog.slice(0, CHUNK);
      backlog = backlog.slice(piece.length);
      // Don't cut a surrogate pair in two.
      var last = piece.charCodeAt(piece.length - 1);
      if (backlog.length > 0 && last >= 0xd800 && last <= 0xdbff) {
        backlog = piece.slice(-1) + backlog;
        piece = piece.slice(0, -1);
      }
      screen.write(piece);
      later();
      if (backlog.length > 0) setTimeout(turn, 0);
      else pumping = false;
    };
    turn();
  }

  function fit() {
    var box = probe.getBoundingClientRect();
    var cw = box.width / 10 || 8;
    var ch = box.height || 16;
    var area = screenEl.getBoundingClientRect();
    var cols = Math.max(20, Math.floor((area.width - 16) / cw));
    var rows = Math.max(5, Math.floor((area.height - 12) / ch));
    if (cols !== screen.cols || rows !== screen.rows) {
      screen.resize(cols, rows);
      post({ type: "resize", cols: cols, rows: rows });
      later();
    }
  }

  var KEYS = { Enter: "\r", Backspace: "\x7f", Tab: "\t", Escape: "\x1b", ArrowUp: "\x1b[A", ArrowDown: "\x1b[B", ArrowRight: "\x1b[C", ArrowLeft: "\x1b[D", Home: "\x1b[H", End: "\x1b[F", Delete: "\x1b[3~", PageUp: "\x1b[5~", PageDown: "\x1b[6~" };

  function cancelPaste() {
    pendingPaste = null;
    idle();
  }

  screenEl.addEventListener("keydown", function (event) {
    if (pendingPaste !== null) {
      // The question is open: Enter says yes, anything else says no, and no key reaches the computer meanwhile.
      event.preventDefault();
      var text = pendingPaste;
      pendingPaste = null;
      idle();
      if (event.key === "Enter" && mode === "control") post({ type: "input", data: text });
      return;
    }
    if (mode !== "control") return;
    var data = null;
    if (event.ctrlKey && !event.altKey && !event.metaKey && /^[a-zA-Z]$/.test(event.key)) data = String.fromCharCode(event.key.toUpperCase().charCodeAt(0) - 64);
    else if (KEYS[event.key]) data = KEYS[event.key];
    else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey) data = event.altKey ? "\x1b" + event.key : event.key;
    if (data === null) return;
    event.preventDefault();
    post({ type: "input", data: data });
  });
  screenEl.addEventListener("paste", function (event) {
    event.preventDefault();
    if (mode !== "control") return;
    var raw = (event.clipboardData && event.clipboardData.getData("text/plain")) || "";
    // No escape or other control character goes to the shell from a paste, and a paste that would press
    // Enter (a newline) is shown first and sent only when the person says yes.
    var text = SochenScreen.cleanPaste(raw).slice(0, 16000);
    if (!text) return;
    if (text.indexOf("\n") >= 0) {
      pendingPaste = text;
      var lines = text.split("\n").length;
      var first = text.split("\n")[0].slice(0, 40);
      say("Paste " + lines + " lines, starting \u201c" + first + "\u201d, and run them? Enter pastes, anything else cancels.", true);
      return;
    }
    post({ type: "input", data: text });
  });
  screenEl.addEventListener("blur", function () {
    if (pendingPaste !== null) cancelPaste();
  });
  screenEl.addEventListener("click", function (event) {
    var target = event.target;
    if (target && target.dataset && target.dataset.url) {
      event.preventDefault();
      post({ type: "open", url: target.dataset.url });
    } else {
      screenEl.focus();
    }
  });
  screenEl.addEventListener("mouseover", function (event) {
    var url = event.target && event.target.dataset && event.target.dataset.url;
    if (url) say("Opens " + url, true);
  });
  screenEl.addEventListener("mouseout", idle);
  window.addEventListener("resize", fit);

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var m = event.data;
    if (!m || m.sochenTerminal !== true) return;
    if (m.type === "data" && m.bytes instanceof ArrayBuffer) {
      backlog += decoder.decode(m.bytes, { stream: true });
      if (backlog.length > BACKLOG_MAX) {
        // Far behind: skip to the newest output rather than fall further back.
        backlog = backlog.slice(backlog.length - CHUNK);
        screen.state = "ground";
        screen.params = "";
      }
      pump();
    } else if (m.type === "mode" && (m.mode === "view" || m.mode === "control")) {
      mode = m.mode;
      pendingPaste = null;
      idle();
      if (mode === "control") screenEl.focus();
    } else if (m.type === "reset") {
      backlog = "";
      pendingPaste = null;
      screen = new SochenScreen(screen.cols, screen.rows, 2000);
      decoder = new TextDecoder("utf-8", { fatal: false });
      later();
    } else if (m.type === "notice" && typeof m.text === "string") {
      say(m.text.slice(0, 300), true);
    }
  });

  fit();
  idle();
  later();
  post({ type: "ready" });
})();

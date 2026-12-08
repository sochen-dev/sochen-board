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

  screenEl.addEventListener("keydown", function (event) {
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
    var text = (event.clipboardData && event.clipboardData.getData("text/plain")) || "";
    if (text) post({ type: "input", data: text.slice(0, 16000) });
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
      screen.write(decoder.decode(m.bytes, { stream: true }));
      later();
    } else if (m.type === "mode" && (m.mode === "view" || m.mode === "control")) {
      mode = m.mode;
      idle();
      if (mode === "control") screenEl.focus();
    } else if (m.type === "reset") {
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

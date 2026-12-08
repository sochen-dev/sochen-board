/**
 * The two fixed scripts the agent browser runs inside a page, and nothing
 * else: one that reads it (a snapshot), one that finds a thing the agent
 * named and says where it is. They run in an isolated world: their own
 * JavaScript globals, so the page cannot see them, replace what they use, or
 * read what they keep (the list of elements behind each ref). They never take
 * code from an agent or a page; only numbers and a short string go in.
 *
 * The snapshot is one pass: the text a person could see (hidden text is
 * left out and counted), and the things that can be clicked or typed into,
 * numbered. The numbers are valid for that snapshot only.
 */

/** The isolated world's name: the debugger (in this process, no port) runs these scripts only in a world of this name. */
export const WORLD_NAME = "sochen-agent";

/**
 * Installed in every agent tab before any script of the page runs (by
 * Page.addScriptToEvaluateOnNewDocument into the isolated world). It holds
 * what the other scripts share and, above all, the check that runs INSIDE
 * each input event: while an action is armed (one element, from one read,
 * for a few seconds), a capture listener on the window looks at the real
 * target of every trusted pointer, key and text event before the page's own
 * listeners see it, and stops the event if the target is not that element,
 * or the element's label or link is no longer what the agent was shown.
 * Main reads violation afterwards and tells the agent nothing was done.
 */
export const DOC_START = `(() => {
  if (globalThis.__sochen) return;
  const S = (globalThis.__sochen = { snap: 0, els: [], meta: [], armed: null, violation: null, ever: new WeakSet() });
  // A field that is, or ever was, a password box stays masked, even if a "show" button turned it into plain text.
  const mark = (root) => { for (const i of (root.querySelectorAll ? root.querySelectorAll("input") : [])) if (i.type === "password") S.ever.add(i); };
  const watch = () => {
    mark(document);
    new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === "attributes" && r.oldValue === "password") S.ever.add(r.target);
        for (const n of r.addedNodes) if (n.nodeType === 1) { if (n.tagName === "INPUT" && n.type === "password") S.ever.add(n); mark(n); }
      }
      mark(document);
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["type"], attributeOldValue: true });
  };
  if (document.documentElement) watch(); else document.addEventListener("readystatechange", watch, { once: true });
  S.nameOf = (el) => {
    const byId = (ids) => ids.split(/\\s+/).map((i) => document.getElementById(i)?.textContent || "").join(" ");
    let n = el.getAttribute("aria-label") || (el.getAttribute("aria-labelledby") ? byId(el.getAttribute("aria-labelledby")) : "");
    if (!n && el.labels && el.labels.length) n = [...el.labels].map((l) => l.textContent).join(" ");
    if (!n && el.tagName === "INPUT" && /^(button|submit|reset)$/.test(el.type)) n = el.value;
    if (!n && el.tagName === "IMG") n = el.alt;
    if (!n) n = el.innerText || el.textContent || "";
    if (!n) { const img = el.querySelector && el.querySelector("img[alt]"); if (img) n = img.alt; }
    if (!n) n = el.getAttribute("title") || el.getAttribute("placeholder") || el.getAttribute("name") || "";
    return n.replace(/\\s+/g, " ").trim().slice(0, 120);
  };
  // Fields whose content an agent is never shown or given to type into: passwords, one-time codes, card numbers.
  S.masked = (el) => {
    if (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA" && !el.isContentEditable) return false;
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (el.type === "password" || S.ever.has(el) || /current-password|new-password|one-time-code|cc-/.test(ac)) return true;
    const ts = getComputedStyle(el).getPropertyValue("-webkit-text-security");
    if (ts && ts !== "none") return true;
    return /otp|2fa|totp|cvv|cvc|iban|card.?(num|no)|security.?code|verification.?code/i.test([el.name, el.id, el.getAttribute("aria-label"), S.nameOf(el)].join(" "));
  };
  const guard = (e) => {
    const a = S.armed;
    if (!a || !e.isTrusted) return;
    if (Date.now() > a.until) { S.armed = null; return; }
    const el = S.els[a.ref];
    const path = e.composedPath();
    const typing = /^(key|before|input)/.test(e.type);
    let why = null;
    // Enter in a field makes the page's own default button click itself (a click with no pointer, "detail" 0). That is the field's own form being sent, not a click somewhere else.
    const implicit = e.type === "click" && e.detail === 0 && el && el.form && path[0] && path[0].form === el.form && /^(BUTTON|INPUT)$/.test(path[0].tagName) && /^(submit|image)$/.test(path[0].type || "submit");
    if (!el || !el.isConnected || S.snap !== a.snap) why = "the element is gone";
    else if (implicit) why = null;
    else if (typing ? !(path[0] === el || el.contains(path[0])) : !path.includes(el)) why = (typing ? "the keys would go to a different element" : "the click would land on a different element") + " (" + String((path[0] && path[0].tagName) || "?").toLowerCase() + " at " + Math.round(e.clientX || 0) + "," + Math.round(e.clientY || 0) + ", viewport " + innerWidth + "x" + innerHeight + ")";
    else {
      const m = S.meta[a.ref] || {};
      if (S.nameOf(el) !== m.name || (m.href !== undefined && el.href !== m.href) || (m.form !== undefined && (!el.form || el.form.action !== m.form))) why = "the element's label or link changed after it was read";
      else if (typing && S.masked(el)) why = "that field is masked";
    }
    if (why) { S.violation = why; e.stopImmediatePropagation(); e.preventDefault(); }
  };
  for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "auxclick", "dblclick", "keydown", "keypress", "keyup", "beforeinput", "input"]) window.addEventListener(t, guard, true);
  // No file chooser opens from an agent's tab, whoever asks for it (a label, a script's click on a hidden file box).
  window.addEventListener("click", (e) => { const t = e.target; if (t && t.tagName === "INPUT" && t.type === "file") { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
})()`;

/** Reads the page. Returns { snap, url, title, text, hidden, cut, frames, elements: [...] } as plain data. */
export const SNAPSHOT = `(() => {
  const S = globalThis.__sochen;
  if (!S) return { error: "not ready" };
  const MAX_TEXT = 24000, MAX_ELEMENTS = 150;
  S.snap += 1;
  S.els = [];
  S.meta = [];
  S.armed = null;
  S.violation = null;
  const hiddenCache = new WeakMap();
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "IFRAME", "FRAME", "OBJECT", "EMBED", "CANVAS", "SVG", "TITLE", "META", "LINK"]);
  const BLOCK = /^(block|flex|grid|list-item|table|table-row|table-caption|flow-root)/;
  // An element a person cannot see: not drawn, invisible, see-through, hidden from assistive tech on purpose, or shrunk to nothing.
  const hiddenSelf = (el) => {
    if (hiddenCache.has(el)) return hiddenCache.get(el);
    let h = false;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse" || Number(cs.opacity) === 0 || el.hidden || el.getAttribute("aria-hidden") === "true") h = true;
    else if (parseFloat(cs.fontSize) < 2 || (cs.clip && /rect\\(\\s*0(px)?[ ,]+0(px)?[ ,]+0(px)?[ ,]+0(px)?\\s*\\)/.test(cs.clip)) || cs.clipPath === "inset(100%)") h = true;
    else if (el !== document.body && el !== document.documentElement) {
      const r = el.getBoundingClientRect();
      const small = r.width <= 1 && r.height <= 1 && cs.overflow !== "visible";
      const gone = r.right + scrollX <= 0 || r.bottom + scrollY <= 0;
      if (small || gone) h = true;
    }
    hiddenCache.set(el, h);
    return h;
  };
  const visible = (el) => {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement || (n.getRootNode && n.getRootNode().host)) if (hiddenSelf(n)) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  let text = "", hidden = 0, cut = false, frames = 0;
  const push = (s) => { if (text.length < MAX_TEXT) text += s; else cut = true; };
  const textOf = (node) => {
    if (cut && text.length >= MAX_TEXT) return;
    if (node.nodeType === 3) {
      const t = node.nodeValue.replace(/\\s+/g, " ");
      if (!t.trim()) { if (t && !/\\s$/.test(text)) push(" "); return; }
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = [...range.getClientRects()];
      if (!rects.length || rects.every((r) => (r.width <= 0 && r.height <= 0) || r.right + scrollX <= 0 || r.bottom + scrollY <= 0)) { hidden += t.length; return; }
      push(t);
      return;
    }
    if (node.nodeType !== 1) return;
    if (node.tagName === "IFRAME" || node.tagName === "FRAME") { frames += 1; return; }
    if (SKIP.has(node.tagName.toUpperCase())) return;
    if (hiddenSelf(node)) { hidden += (node.textContent || "").length; return; }
    if (node.tagName === "INPUT" || node.tagName === "TEXTAREA" || node.tagName === "SELECT") return;
    const cs = getComputedStyle(node);
    const ts = cs.getPropertyValue("-webkit-text-security");
    if (ts && ts !== "none") { push("(hidden)"); return; }
    const block = BLOCK.test(cs.display) || node.tagName === "BR";
    if (block) push("\\n");
    for (const child of node.childNodes) textOf(child);
    if (node.shadowRoot) for (const child of node.shadowRoot.childNodes) textOf(child);
    if (block) push("\\n");
  };
  if (document.body) textOf(document.body);
  text = text.replace(/[ \\t]+\\n/g, "\\n").replace(/\\n[ \\t]+/g, "\\n").replace(/\\n{3,}/g, "\\n\\n").replace(/[ \\t]{2,}/g, " ").trim();

  const roleOf = (el) => {
    const r = el.getAttribute("role");
    const t = el.tagName;
    if (t === "A") return "link";
    if (t === "BUTTON" || (t === "INPUT" && /^(button|submit|reset|image)$/.test(el.type))) return "button";
    if (t === "SELECT") return "select";
    if (t === "TEXTAREA") return "textbox";
    if (t === "INPUT") return el.type === "checkbox" ? "checkbox" : el.type === "radio" ? "radio" : el.type === "search" ? "searchbox" : "textbox";
    if (t === "SUMMARY") return "button";
    if (el.isContentEditable) return "textbox";
    return r || "button";
  };
  const passwords = [];
  const elements = [];
  const found = document.querySelectorAll("a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=checkbox], [role=radio], [role=tab], [role=menuitem], [role=switch], [role=option], [contenteditable=''], [contenteditable=true]");
  for (const el of found) {
    const masked = S.masked(el);
    if (masked) passwords.push(el.name || el.id || "");
    if (elements.length >= MAX_ELEMENTS) break;
    if (!visible(el)) continue;
    const ref = S.els.length;
    S.els.push(el);
    const name = S.nameOf(el);
    S.meta.push({ name, href: el.tagName === "A" ? el.href : undefined, form: el.form ? el.form.action : undefined });
    const item = { ref, role: roleOf(el), name, disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true") };
    if (masked) { item.masked = true; item.filled = String(el.value ?? el.textContent ?? "").length > 0; }
    if (el.tagName === "A") item.href = el.href;
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      item.type = el.tagName === "TEXTAREA" ? "textarea" : el.type;
      if (!masked && !/^(checkbox|radio|button|submit|reset|file|image)$/.test(el.type)) item.value = String(el.value || "").slice(0, 120);
      if (el.type === "checkbox" || el.type === "radio") item.checked = el.checked;
    }
    if (el.tagName === "SELECT") item.options = [...el.options].slice(0, 30).map((o) => (o.label || o.textContent || o.value).trim().slice(0, 60));
    elements.push(item);
  }
  return { snap: S.snap, url: location.href, title: document.title, text, hidden, cut, frames, elements, passwords: passwords.filter(Boolean).slice(0, 20) };
})()`;

/**
 * PROPOSE: finds element `ref` of snapshot `snap`, scrolls it into view and
 * reports where it is, whether anything covers it, and whether it may be
 * used for `mode` ("click" | "type" | "select"). Takes only numbers, the
 * mode, and for "select" the option asked for. It changes nothing but the
 * scroll. (A select box is changed by chooseOption, after this.)
 */
export const locate = (ref, snap, mode, value = "") => `((ref, snap, mode, value) => {
  const S = globalThis.__sochen;
  if (!S || S.snap !== snap) return { error: "stale" };
  const el = S.els[ref];
  if (!el || !el.isConnected) return { error: "gone" };
  if (S.nameOf(el) !== (S.meta[ref] || {}).name) return { error: "changed" };
  if (el.disabled || el.getAttribute("aria-disabled") === "true") return { error: "disabled" };
  if (el.tagName === "INPUT" && el.type === "file") return { error: "file" };
  if (mode === "type" && S.masked(el)) return { error: "masked" };
  if (mode === "select") {
    if (el.tagName !== "SELECT") return { error: "notselect" };
    const want = String(value).trim().toLowerCase();
    const opts = [...el.options];
    const hit = opts.find((o) => o.value.toLowerCase() === want) || opts.find((o) => (o.label || o.textContent).trim().toLowerCase() === want);
    if (!hit) return { error: "nooption", options: opts.slice(0, 30).map((o) => (o.label || o.textContent).trim().slice(0, 60)) };
    return { ok: true, chose: (hit.label || hit.textContent).trim().slice(0, 60), name: S.meta[ref].name, tag: "select", form: el.form ? el.form.action : undefined };
  }
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return { error: "hidden" };
  const x = Math.round(Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1));
  const y = Math.round(Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1));
  const top = document.elementFromPoint(x, y);
  const covered = !(top && (top === el || el.contains(top) || top.contains(el) || (el.labels && [...el.labels].some((l) => l.contains(top)))));
  if (mode === "type") {
    const editable = el.isContentEditable || el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !/^(checkbox|radio|button|submit|reset|image|range|color)$/.test(el.type));
    if (!editable) return { error: "notfield" };
  }
  // What the board shows the person before it acts: what the element is called, where a link or a form would go (all as read, which is what the check inside the event holds the element to).
  return { ok: true, x, y, covered, coveredBy: covered && top ? top.tagName.toLowerCase() : null, tag: el.tagName.toLowerCase(), type: el.tagName === "INPUT" ? el.type : "", role: el.getAttribute("role") || "", name: S.meta[ref].name, href: S.meta[ref].href, form: S.meta[ref].form, masked: S.masked(el) };
})(${Number(ref)}, ${Number(snap)}, ${JSON.stringify(String(mode))}, ${JSON.stringify(String(value))})`;

/**
 * PERFORM for a select box: in one step of the page's thread, check again that this is the element that was read (same
 * snapshot, still on the page, same label, enabled, not masked, still has the option), and only then choose it.
 * Returns { ok, chose } or { error } with the same words locate uses.
 */
export const chooseOption = (ref, snap, value) => `((ref, snap, value) => {
  const S = globalThis.__sochen;
  if (!S || S.snap !== snap) return { error: "stale" };
  const el = S.els[ref];
  if (!el || !el.isConnected) return { error: "gone" };
  if (S.nameOf(el) !== (S.meta[ref] || {}).name) return { error: "changed" };
  if (el.disabled || el.getAttribute("aria-disabled") === "true") return { error: "disabled" };
  if (el.tagName !== "SELECT") return { error: "notselect" };
  const want = String(value).trim().toLowerCase();
  const opts = [...el.options];
  const hit = opts.find((o) => o.value.toLowerCase() === want) || opts.find((o) => (o.label || o.textContent).trim().toLowerCase() === want);
  if (!hit) return { error: "nooption", options: opts.slice(0, 30).map((o) => (o.label || o.textContent).trim().slice(0, 60)) };
  el.focus();
  el.value = hit.value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true, chose: (hit.label || hit.textContent).trim().slice(0, 60) };
})(${Number(ref)}, ${Number(snap)}, ${JSON.stringify(String(value))})`;

/**
 * Before a picture of the page: whether anything in view must not be pictured. A masked field in view
 * (a password, a code, a card number, whatever its value) or a frame of another origin in view (payment
 * boxes usually live in one; the page cannot read into it and neither can this) means no picture.
 */
export const SHOT_CHECK = `(() => {
  const S = globalThis.__sochen;
  if (!S) return { masked: 0, frames: 0 };
  const inView = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth; };
  let masked = 0, frames = 0;
  for (const el of document.querySelectorAll("input, textarea, [contenteditable]")) if (S.masked(el) && inView(el)) masked += 1;
  for (const f of document.querySelectorAll("iframe, frame, object, embed")) {
    if (!inView(f)) continue;
    let same = false;
    try { same = Boolean(f.contentDocument); } catch { same = false; }
    if (!same) frames += 1;
  }
  return { masked, frames };
})()`;

/** PERFORM, step one: arm the check inside the page's input events for this one element, for a few seconds. */
export const arm = (ref, snap) => `(() => { const S = globalThis.__sochen; if (!S || S.snap !== ${Number(snap)}) return false; S.violation = null; S.armed = { ref: ${Number(ref)}, snap: ${Number(snap)}, until: Date.now() + 5000 }; return true; })()`;

/** PERFORM, last step: disarm, and say whether any event was stopped, and why. */
export const DISARM = `(() => { const S = globalThis.__sochen; if (!S) return null; S.armed = null; const v = S.violation; S.violation = null; return v; })()`;

/** Selects the whole content of element `ref`, so typing replaces it. Run after a real click focused it. */
export const selectContents = (ref, snap) => `((ref, snap) => {
  const S = globalThis.__sochen;
  const el = S && S.snap === snap ? S.els[ref] : null;
  if (!el) return false;
  if (el.isContentEditable) { getSelection().selectAllChildren(el); return true; }
  if (typeof el.select === "function") { el.select(); return true; }
  return false;
})(${Number(ref)}, ${Number(snap)})`;

/** Moves the page to its top or bottom. */
export const scrollEdge = (edge) => `window.scrollTo({ top: ${edge === "top" ? 0 : "document.documentElement.scrollHeight"}, behavior: "instant" })`;

/** How far and where the page is scrolled, for the answer to a scroll. */
export const SCROLL_STATE = `({ y: Math.round(scrollY), max: Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight)), height: innerHeight, width: innerWidth })`;

/** Whether an event was stopped so far, and why (null: none), without disarming. */
export const PEEK = `(() => { const S = globalThis.__sochen; return S ? S.violation : null; })()`;

/**
 * What the board asks a handed-over page, in one pass: where it is, whether a masked field is in view or in focus
 * (a sign-in page: the handover pauses), and the start of its text, for the never-list's wording tests.
 */
export const HANDOVER_STATE = `(() => {
  const S = globalThis.__sochen;
  if (!S) return null;
  let passwordField = false;
  for (const el of document.querySelectorAll("input, textarea, [contenteditable]")) {
    if (!S.masked(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) { passwordField = true; break; }
  }
  const a = document.activeElement;
  const text = document.body ? String(document.body.innerText || "").slice(0, 600) : "";
  return { url: location.href, title: document.title, passwordField, maskedFocus: Boolean(a && S.masked(a)), text };
})()`;

/** The page's own sign-out links, for the offer at the end: up to ten, as { href, text }. */
export const SIGN_OUT_LINKS = `(() => {
  const out = [];
  for (const a of document.querySelectorAll("a[href]")) {
    const text = (a.innerText || a.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim().slice(0, 40);
    if (/^(sign|log)\\s*-?\\s*out$/i.test(text) || /(^|\\/)(log-?out|sign-?out|signout)(\\/|$)/i.test(a.pathname)) out.push({ href: a.href, text });
    if (out.length >= 10) break;
  }
  return out;
})()`;

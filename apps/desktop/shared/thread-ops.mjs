/**
 * A task's thread as the page holds it, and the changes the main process
 * sends it (main/thread-feed.mjs). Shared by both sides: the main process
 * tests what it sends against the very function the page applies.
 *
 * A thread is the last cells of a task (`offset` is the index of the
 * first), with a sequence number. Each message from the main process
 * names the sequence it follows (`base`) and the one it brings (`seq`);
 * a message that does not follow what the page has is a gap, and the page
 * asks for the whole thread again instead of drawing a wrong one.
 *
 * Ops, applied in order:
 *   { op: "cell", index, cell }                  a new cell, or one replaced whole
 *   { op: "parts", index, from, parts }          parts appended to a cell (from = their first index)
 *   { op: "part", index, part, value }           one part replaced
 *   { op: "text", index, part, append }          text appended to a text part
 *   { op: "stop", index, stopReason }            how the cell's turn ended
 *   { op: "drop", before }                       cells before this index leave the window
 */

/** Apply one message to a thread. Returns the new thread, or null on a gap (ask for it again). */
export function applyThread(thread, msg) {
  if (!thread || msg.id !== thread.id || msg.base !== thread.seq) return null;
  let { offset } = thread;
  const cells = [...thread.cells];
  const touched = new Set(); // cells copied once in this message, so earlier ones keep their identity
  const cellAt = (index) => {
    const i = index - offset;
    if (i < 0 || i >= cells.length) throw new Error(`no cell ${index}`);
    if (!touched.has(i)) {
      cells[i] = { ...cells[i], parts: [...cells[i].parts] };
      touched.add(i);
    }
    return cells[i];
  };
  try {
    for (const o of msg.ops) {
      if (o.op === "cell") {
        const i = o.index - offset;
        const cell = { ...o.cell, parts: [...o.cell.parts] };
        if (i === cells.length) cells.push(cell);
        else if (i >= 0 && i < cells.length) cells[i] = cell;
        else return null;
        touched.add(i);
      } else if (o.op === "parts") {
        const c = cellAt(o.index);
        if (o.from !== c.parts.length) return null;
        c.parts.push(...o.parts);
      } else if (o.op === "part") {
        const c = cellAt(o.index);
        if (o.part >= c.parts.length) return null;
        c.parts[o.part] = o.value;
      } else if (o.op === "text") {
        const c = cellAt(o.index);
        const p = c.parts[o.part];
        if (!p || typeof p.text !== "string") return null;
        c.parts[o.part] = { ...p, text: p.text + o.append };
      } else if (o.op === "stop") {
        const c = cellAt(o.index);
        if (o.stopReason) c.stopReason = o.stopReason;
        else delete c.stopReason;
      } else if (o.op === "drop") {
        const n = Math.max(0, o.before - offset);
        cells.splice(0, n);
        // Indexes of copied cells shift with the drop.
        const moved = [...touched].map((i) => i - n).filter((i) => i >= 0);
        touched.clear();
        for (const i of moved) touched.add(i);
        offset += n;
      } else return null;
    }
  } catch {
    return null;
  }
  return {
    ...thread,
    seq: msg.seq,
    offset,
    cells,
    total: msg.total ?? thread.total,
    ...("plan" in msg ? { plan: msg.plan } : {}),
    ...("model" in msg ? { model: msg.model } : {}),
  };
}

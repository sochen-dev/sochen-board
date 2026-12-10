/**
 * A card in a task's thread: something the board itself put there, among
 * the agent's words and tool calls (the desktop app's show_ui and
 * ask_person tools make them; main/cards.mjs).
 *
 * It arrives as a frame from the session, `{type:"card", card}`, so the
 * recording holds it and a replay shows it where it was. The engine does
 * not read a card: it has an `id`, and may name the card it takes the
 * place of (`replaces`), as an answered form does.
 */

/**
 * Put `card` into the thread: in place of the card it replaces when that
 * one is still held, otherwise as a new part of the turn under way.
 *   cells  the builder's cells
 *   cell   () => the cell a new part goes into (the builder's own cell(at))
 */
export function placeCard(cells, cell, card, at) {
  if (!card || typeof card !== "object" || typeof card.id !== "string") return;
  if (card.replaces) {
    for (let i = cells.length - 1; i >= 0; i--) {
      const j = cells[i].parts.findIndex((p) => p.kind === "card" && p.card.id === card.replaces);
      if (j === -1) continue;
      cells[i].parts[j] = { kind: "card", card, at: cells[i].parts[j].at };
      return;
    }
  }
  cell().parts.push({ kind: "card", card, at });
}

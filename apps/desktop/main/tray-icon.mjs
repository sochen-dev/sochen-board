/**
 * The tray icon: the Sochen Board glyph (main/mark.mjs) in the taskbar's
 * own ink, with one status mark on the now line.
 *
 * Drawing the pixels here keeps every state crisp at 16 px and 32 px
 * without shipping a folder of PNGs, and lets the ink follow the
 * taskbar's light or dark theme. States: quiet, working (a ring), needs
 * (a gold dot), red (a coral triangle), paused (dimmed, with a slash).
 */
import { renderMark } from "./mark.mjs";

/**
 * Raw BGRA pixels for one state, `size` px square, for nativeImage.
 * @param {"quiet"|"working"|"needs"|"red"|"paused"} state
 * @param {{ size?: number, dark?: boolean }} opts  dark: the taskbar is dark, so the ink is light
 */
export function trayPixels(state, { size = 32, dark = true } = {}) {
  return renderMark("tray", { size, state, dark, order: "bgra" });
}

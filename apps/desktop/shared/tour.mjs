/**
 * The tour: an 88-second video of the app on demo data with stand-in
 * agents, no sound. It ships with the app (renderer/public/tour/) and is
 * served by the pages' own server, so nothing is fetched from anywhere
 * else; the player asks for it only when it opens.
 *
 * The chapters are the text alternative: what each part of the video
 * shows, with where it starts, so the player can also jump there.
 */

/** Paths relative to the page, as the renderer build copies them. */
export const TOUR = {
  video: "./tour/sochen-board-tour.mp4",
  poster: "./tour/sochen-board-tour-poster.webp",
  seconds: 88,
};

/** What the video shows, in order: `at` is where it starts, in seconds. */
export const TOUR_CHAPTERS = [
  { at: 3, title: "Timeline", text: "Every agent's work on one timeline." },
  { at: 6, title: "A new task with Claude Code", text: "Ctrl N, say what to change, pick the agent. Its thread streams and its plan ticks off." },
  { at: 22, title: "Tests checked by Sochen Board", text: "After the turn Sochen Board runs the repo's tests itself, outside the agent: 3 of 3 green." },
  { at: 26, title: "Codex side by side", text: "A second task on Codex runs next to the first, in its own worktree." },
  { at: 44, title: "Needs you", text: "Agents never approve their own asks. You allow or deny each one in Needs you." },
  { at: 50, title: "Ctrl K", text: "Jump to any task from the switcher." },
  { at: 55, title: "Merge as one commit", text: "The task's change goes into main as one commit, confirmed by you." },
  { at: 64, title: "Factory", text: "Issues in, merged fixes out, with limits, quiet hours and a stop rule." },
  { at: 70, title: "Workflows", text: "Implement, test, review, you, merge." },
  { at: 75, title: "Teams", text: "Teammates on one board, end-to-end encrypted." },
  { at: 79, title: "Agents", text: "Each agent with its own sign-in, its own billing, and what it may do." },
];

/** "1:04" for 64 seconds. */
export function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * What a key does in the player dialog: Escape closes it ("close"), any
 * other key is the video's or the page's own (null), so Space and the
 * arrows still play and seek.
 */
export function dialogKey({ key, isComposing = false }) {
  return key === "Escape" && !isComposing ? "close" : null;
}

/**
 * The dialog keeps the keyboard: a focus guard sits before and after its
 * controls, and Tab onto one goes round to the other end. Which control
 * (index among `count`) a guard sends focus to.
 */
export function wrapFocus(guard, count) {
  if (count < 1) return -1;
  return guard === "start" ? count - 1 : 0;
}

/**
 * The conflict radar: two live tasks, yours or a teammate's, in the same
 * repo that touched the same files. Each task gets the others it overlaps
 * with and the paths they share, so both rows can say so.
 *
 * Tasks are `{ key, owner, mine, title, agent, repo, paths, status }`;
 * `repo` is whatever identifies the repo on both sides (a tag from
 * team-share.mjs), `paths` are repo-relative.
 */
import { LIVE } from "./team-share.mjs";

const clean = (p) => String(p).replace(/\\/g, "/").replace(/^\.\//, "");

/** @returns {Map<string, { key: string, owner: string, mine: boolean, title: string, agent: string, paths: string[] }[]>} */
export function overlaps(tasks) {
  const live = tasks.filter((t) => t.repo && LIVE.has(t.status) && Array.isArray(t.paths) && t.paths.length);
  const sets = new Map(live.map((t) => [t.key, new Set(t.paths.map(clean))]));
  const out = new Map();
  const add = (a, b, paths) => {
    if (!out.has(a.key)) out.set(a.key, []);
    out.get(a.key).push({ key: b.key, owner: b.owner, mine: Boolean(b.mine), title: b.title, agent: b.agent, paths });
  };
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i];
      const b = live[j];
      if (a.repo !== b.repo || a.key === b.key) continue;
      const theirs = sets.get(b.key);
      const shared = [...sets.get(a.key)].filter((p) => theirs.has(p)).sort();
      if (!shared.length) continue;
      add(a, b, shared);
      add(b, a, shared);
    }
  }
  return out;
}

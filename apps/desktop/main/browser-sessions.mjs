/**
 * Every network session a browser tab may be on, by kind: the person's own
 * browser ("person"), one task's agent tabs ("task-agent"), and later a
 * tab handed over to an agent ("handover"). Each kind has an owner that
 * knows which WebContents it made.
 *
 * The audit asks one question of every new WebContents, whatever made it:
 * does it sit where its owner put it? A window on a browser-kind session
 * that the owner of that session did not make is closed; a tab on a session
 * of a kind other than its owner's, or on the app's own session, is wrong
 * too. Nothing here knows about windows or Electron beyond `contents.session`.
 */
export function createBrowserSessions({ defaultSession }) {
  /** @type {{ ses: any, kind: string, owns: (id: number) => boolean }[]} */
  const entries = [];

  return {
    /** Register a session before its first tab loads. `owns(contentsId)` says whether the owner made that WebContents. */
    register(ses, kind, owns) {
      if (!entries.some((e) => e.ses === ses)) entries.push({ ses, kind, owns });
      return ses;
    },
    /** Forget a session that was destroyed. */
    unregister(ses) {
      const i = entries.findIndex((e) => e.ses === ses);
      if (i >= 0) entries.splice(i, 1);
    },
    /** The kind of a session, or null when it is none of the browsers'. */
    kindOf: (ses) => entries.find((e) => e.ses === ses)?.kind ?? null,
    /** A sentence about what is wrong with where `contents` is, or null. */
    violation(contents) {
      const here = entries.find((e) => e.ses === contents.session);
      const owner = entries.find((e) => e.owns(contents.id));
      if (owner && contents.session === defaultSession) return `a ${owner.kind} browser tab is on the app's own session`;
      if (owner && here !== owner) return `a ${owner.kind} browser tab is not on its own session`;
      if (here && !owner) return `a window outside the ${here.kind} browser is on its session`;
      return null;
    },
    /** Check a new WebContents once the tab that made it has had a chance to register; a wrong one is closed. */
    audit(contents, log = () => {}) {
      setImmediate(() => {
        if (contents.isDestroyed()) return;
        const why = this.violation(contents);
        if (why) {
          log(`browser: ${why}; closing it`);
          contents.close();
        }
      });
    },
    kinds: () => entries.map((e) => e.kind),
  };
}

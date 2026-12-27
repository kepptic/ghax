/**
 * Find the page Target.createTarget just made, by target id. Split out of
 * daemon.ts so the matching rule is testable without a browser.
 */

export interface TargetPageSource<P> {
  /** Every page the context knows right now. */
  pages(): P[];
  /** The page's CDP target id; null when the browser won't say. */
  targetIdOf(page: P): Promise<string | null>;
  /** Resolves on the next page event or after `ms`, whichever comes first. */
  nextPage(ms: number): Promise<unknown>;
}

/**
 * The page whose target id is `targetId`. Playwright may surface it before or
 * after createTarget answers, so scan what is there, then wait for more page
 * events in short slices: a page that lands between a scan and the wait is
 * caught by the next scan. Another agent's (or the user's) new tab arriving in
 * the same moment never matches.
 */
export async function waitForTargetPage<P>(
  src: TargetPageSource<P>, targetId: string, timeoutMs: number, sliceMs = 250,
): Promise<P> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (const p of src.pages()) {
      if ((await src.targetIdOf(p)) === targetId) return p;
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new Error(`new tab ${targetId} did not appear within ${timeoutMs} ms; it may still be opening. Run 'ghax tabs' to find it.`);
    }
    await src.nextPage(Math.min(left, sliceMs)).catch(() => undefined);
  }
}

/** Which page the daemon drives, or why it must not pick one. */
export type ActivePick<P> =
  | { kind: 'page'; page: P; id: string }
  /** The driven tab is no longer among the open pages. */
  | { kind: 'gone' }
  /** A page did not give its id, so the driven tab may still be there. */
  | { kind: 'unknown' };

/**
 * Find the page with id `activeId`. With no id yet (nothing driven since
 * attach) that is the first page. Once a tab is driven, another one is never
 * a substitute: it is the user's or another agent's, and a `goto` or `click`
 * meant for the driven tab would land there.
 */
export async function pickActivePage<P>(
  pages: P[], activeId: string | null, targetIdOf: (page: P) => Promise<string | null>,
): Promise<ActivePick<P>> {
  if (activeId === null) {
    if (pages.length === 0) return { kind: 'gone' };
    const id = await targetIdOf(pages[0]);
    return id === null ? { kind: 'unknown' } : { kind: 'page', page: pages[0], id };
  }
  let unread = false;
  for (const page of pages) {
    const id = await targetIdOf(page);
    if (id === activeId) return { kind: 'page', page, id };
    if (id === null) unread = true;
  }
  return unread ? { kind: 'unknown' } : { kind: 'gone' };
}

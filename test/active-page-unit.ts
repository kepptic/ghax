/**
 * Over CDP, a driven tab that is gone must never be replaced by another tab:
 * that one is the user's or another agent's. No browser.
 * Run: npm run test:active-page
 */
import { pickActivePage } from '../src/target-match';

/** `active` null = nothing driven yet; the page 'stuck' never gives its id. */
const cases: Array<{ why: string; pages: string[]; active: string | null; want: string }> = [
  { why: 'finds the driven tab', pages: ['users', 'mine'], active: 'mine', want: 'mine' },
  { why: 'closed from outside: no substitute', pages: ['users', 'other'], active: 'mine', want: 'gone' },
  { why: 'a page without an id may be the driven one', pages: ['stuck', 'users'], active: 'mine', want: 'unknown' },
  { why: 'a stuck page does not hide the driven tab', pages: ['stuck', 'mine'], active: 'mine', want: 'mine' },
  { why: 'nothing driven yet: the first tab', pages: ['users', 'other'], active: null, want: 'users' },
  { why: 'first tab without an id: do not drive it blind', pages: ['stuck', 'users'], active: null, want: 'unknown' },
];

let failed = 0;
for (const { why, pages, active, want } of cases) {
  const pick = await pickActivePage(pages, active, async (p) => (p === 'stuck' ? null : p));
  const got = pick.kind === 'page' ? pick.page : pick.kind;
  if (got !== want) failed++;
  console.log(got === want ? `✓ ${why}` : `✗ ${why}: expected ${want}, got ${got}`);
}
process.exit(failed ? 1 : 0);

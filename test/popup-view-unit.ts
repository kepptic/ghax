/**
 * Unit checks for extension/popup-view.js: the bridge popup must not rebuild
 * its list (and wipe a text selection) on every 1 s status poll.
 */
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const src = readFileSync(new URL('../extension/popup-view.js', import.meta.url), 'utf8');
const mod: { exports: Record<string, unknown> } = { exports: {} };
runInNewContext(src, { module: mod });
const { popupViewKey, shouldRender, liveConnections } = mod.exports as {
  popupViewKey: (s: unknown) => string;
  shouldRender: (a: string | null, b: string, sel: boolean) => boolean;
  liveConnections: (s: unknown) => unknown[];
};

let failed = 0;
function check(name: string, ok: boolean): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) failed++;
}

const conn = { port: 9226, connected: true, role: 'active', controlledTabId: 42, attached: true };
const status = { connections: [conn, { port: 9227, connected: false }], transport: 'ws', basePort: 9223, portRange: 40 };
const key = popupViewKey(status);

check('first poll renders', shouldRender(null, key, false));
check('identical poll does not re-render', !shouldRender(key, popupViewKey(structuredClone(status)), false));
check('fields the view ignores do not re-render',
  !shouldRender(key, popupViewKey({ ...status, connections: [{ ...conn, lastSeen: Date.now() }] }), false));
const moved = popupViewKey({ ...status, connections: [{ ...conn, controlledTabId: 43 }] });
check('tab change re-renders', shouldRender(key, moved, false));
check('tab change waits while text is selected', !shouldRender(key, moved, true));
check('dead ports are hidden', liveConnections(status).length === 1);
check('missing status is safe', liveConnections(undefined).length === 0 && typeof popupViewKey(undefined) === 'string');

if (failed) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
console.log('popup-view: all checks passed');

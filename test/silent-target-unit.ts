/**
 * A target that accepts the connection and never answers must not hang the
 * verbs that read many targets. Real CdpPool against stand-in CDP sockets;
 * no browser. Run: npm run test:silent-target
 */
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'net';
import { CdpPool, type CdpTargetInfo } from '../src/cdp-client';
import { readManifest } from '../src/ext-manifest';
import { resolveTabSelector, type TabIdentity } from '../src/tab-identity';
import { within } from '../src/time-limit';

let failed = 0;
async function test(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`✓ ${name}`);
  } catch (err) {
    failed++;
    console.log(`✗ ${name}: ${(err as Error).message}`);
  }
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/** A CDP target; `manifest` null means it never answers anything. */
async function fakeTarget(id: string, type: CdpTargetInfo['type'], manifest: { n: string; v: string } | null) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => ws.on('message', (raw) => {
    if (!manifest) return;
    const { id: callId } = JSON.parse(String(raw)) as { id: number };
    ws.send(JSON.stringify({ id: callId, result: { result: { value: JSON.stringify(manifest) } } }));
  }));
  const info: CdpTargetInfo = {
    id, type, title: id, url: `chrome-extension://${id}/x`,
    webSocketDebuggerUrl: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
  };
  return { info, close: () => { for (const c of wss.clients) c.terminate(); wss.close(); } };
}

const pool = new CdpPool('http://127.0.0.1:1');
const good = await fakeTarget('good', 'service_worker', { n: 'Good', v: '1.2.3' });
const silent = await fakeTarget('silent', 'service_worker', null);
const page = await fakeTarget('page', 'page', { n: 'Page', v: '9' });

await test('an extension that answers gives name and version, no note', async () => {
  const m = await readManifest(pool, [page.info, good.info], 2000);
  assert(m.name === 'Good' && m.version === '1.2.3' && !('note' in m), JSON.stringify(m));
});

await test('a silent worker is given up on in time and says so', async () => {
  const t0 = Date.now();
  const [s, g] = await Promise.all([readManifest(pool, [silent.info], 200), readManifest(pool, [good.info], 2000)]);
  assert(Date.now() - t0 < 1900, `took ${Date.now() - t0} ms`);
  assert(s.name === '' && /service worker did not answer within 200 ms/.test(s.note ?? ''), JSON.stringify(s));
  assert(g.name === 'Good', `the other extension is unaffected: ${JSON.stringify(g)}`);
});

await test('within passes the answer and the original error through', async () => {
  assert(await within(Promise.resolve(7), 50, 'x') === 7, 'answer');
  const err = await within(Promise.reject(new Error('boom')), 50, 'x').catch((e: Error) => e.message);
  assert(err === 'boom', `error: ${String(err)}`);
});

await test('a row listed without an id is refused, not matched to another silent tab', async () => {
  const row = (index: number, id: string): TabIdentity => ({
    index, id, chromeTabId: null, browser: 'Edge', profile: '—', windowId: null, url: `https://${index}.example`, title: '', active: false,
  });
  const last = [row(1, 'A'), row(2, ''), row(3, '')];
  for (const current of [last, [row(1, 'A'), row(2, 'B'), row(3, 'C')]]) {
    let said = '';
    try { resolveTabSelector('#3', current, last); } catch (err) { said = (err as Error).message; }
    assert(/#3 was not answering/.test(said), `expected a refusal, got: ${said || 'a match'}`);
  }
});

pool.close();
for (const t of [good, silent, page]) t.close();
console.log(failed ? `✗ ${failed} failed` : '✓ all passed');
process.exit(failed ? 1 : 0);

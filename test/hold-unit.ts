/**
 * Unit checks for extension/hold.js: the silent stream must end by itself, a
 * short hold must not cut a long one, and the page gets self-contained code.
 */
export {};

interface FakeContext { state: string; resumed: number; closed: number }
const made: FakeContext[] = [];
let autoplay = true;
const node = { gain: { value: 1 }, connect: (n: unknown) => n, start: () => undefined };
class AudioContextFake implements FakeContext {
  state = autoplay ? 'running' : 'suspended';
  resumed = 0;
  closed = 0;
  destination = {};
  constructor() { made.push(this); }
  createGain() { return { ...node, gain: { value: 1 } }; }
  createOscillator() { return { ...node }; }
  async resume() { this.resumed++; if (autoplay) this.state = 'running'; }
  async close() { this.closed++; this.state = 'closed'; }
}
const g = globalThis as Record<string, unknown>;
g.AudioContext = AudioContextFake;

const { holdExpression, createRenewer, RENEW_MS } = await import(
  /* a plain browser module, outside the tsconfig include */
  new URL('../extension/hold.js', import.meta.url).href
) as {
  holdExpression: (ms: number) => string;
  createRenewer: (clock: () => number) => { due(k: string, ms: number): boolean; forget(k: string): void };
  RENEW_MS: number;
};

let failed = 0;
function check(name: string, ok: boolean): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) failed++;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** What the page runs: the source text alone, with nothing from the module. */
// oxlint-disable-next-line no-eval -- the injected expression is what is under test
const inPage = (ms: number) => (0, eval)(holdExpression(ms)) as string;

check('starts a running stream', inPage(60) === 'running' && made.length === 1);
inPage(200);
inPage(10);
check('renewing does not start a second stream', made.length === 1);
await sleep(110);
check('a shorter hold does not cut a longer one', made[0]!.closed === 0);
await sleep(200);
check('ends by itself at the deadline', made[0]!.closed === 1 && g.__ghaxHold === undefined);

let ended = 0;
g.__ghaxHoldEnded = () => { ended++; };
inPage(5000);
check('starts again after it ended', made.length === 2);
check('a zero hold ends it at once and reports it', inPage(0) === 'closed' && made[1]!.closed === 1 && ended === 1);
check('a zero hold with nothing running is harmless', inPage(0) === 'closed' && made.length === 2);

autoplay = false;
check('refused autoplay is reported, not thrown', inPage(1000) === 'suspended');
autoplay = true;
inPage(1000);
await sleep(0);
check('a refused stream is retried on the next hold', made.length === 3 && made[2]!.state === 'running');
inPage(0);

let now = 0;
const r = createRenewer(() => now);
check('first hold is due', r.due('a', 60_000));
check('not due again right away', !r.due('a', 60_000));
check('a much longer hold is due right away', r.due('a', 300_000));
check('a shorter one after it is not', !r.due('a', 60_000));
check('keys are independent', r.due('b', 60_000));
now = RENEW_MS;
check('due again after RENEW_MS', r.due('a', 300_000));
r.forget('a');
check('due after forget', r.due('a', 300_000));

if (failed) { console.error(`${failed} failed`); process.exit(1); }

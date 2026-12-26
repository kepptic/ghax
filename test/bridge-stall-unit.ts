/**
 * The real extension/background.js with a page that does not answer (starved,
 * or behind a dialog) and two agents on one browser. GHAX_TEST_EXTENSION points
 * it at another copy of the extension.
 */
export {};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Msg = Record<string, any>;
type Fn = (...args: any[]) => unknown;

const event = () => {
  const fns = new Set<Fn>();
  return { addListener: (f: Fn) => void fns.add(f), removeListener: (f: Fn) => void fns.delete(f), fire: (...a: unknown[]) => { for (const f of fns) f(...a); } };
};
const area = () => {
  const data: Record<string, unknown> = {};
  return {
    data,
    async get(keys: string | string[]) { return structuredClone(Object.fromEntries([keys].flat().filter((k) => k in data).map((k) => [k, data[k]]))); },
    async set(values: object) { Object.assign(data, structuredClone(values)); },
    async remove() { /* nothing here is read back */ },
  };
};

/** `${tabId} ${method}` → calls that never answer until released. */
const hung = new Map<string, (() => void)[]>();
const hang = (key: string) => hung.set(key, []);
const release = (key: string) => { const waiting = hung.get(key) ?? []; hung.delete(key); for (const f of waiting) f(); };
const calls: string[] = [];
const attached = new Set<number>();
const urls = new Map<number, string>();
const session = area();
const onEvent = event();
const alarm = event();
const wait = (key: string) => (hung.has(key) ? new Promise<void>((resolve) => hung.get(key)!.push(resolve)) : Promise.resolve());

const g = globalThis as Record<string, unknown>;
g.self = globalThis;
g.chrome = {
  runtime: {
    id: 'x', getManifest: () => ({ version: '1' }), getURL: (p: string) => p,
    getPlatformInfo: async () => ({ os: 'mac' }), sendMessage: async () => 'running',
    connectNative() { throw new Error('no native host'); },
    onMessage: event(), onStartup: event(), onInstalled: event(),
  },
  storage: { local: area(), session, onChanged: event() },
  alarms: { create: () => undefined, onAlarm: alarm },
  offscreen: { createDocument: async () => undefined },
  debugger: {
    async attach({ tabId }: { tabId: number }) {
      if (attached.has(tabId)) throw new Error('Another debugger is already attached');
      attached.add(tabId);
    },
    async detach({ tabId }: { tabId: number }) { attached.delete(tabId); },
    async sendCommand({ tabId }: { tabId: number }, method: string) {
      calls.push(`${tabId} ${method}`);
      await wait(`${tabId} ${method}`);
      return {};
    },
    onEvent, onDetach: event(),
  },
  tabs: {
    get: async (id: number) => ({ id, active: true, windowId: 1, url: urls.get(id) ?? 'https://example.com/' }),
    query: async () => [], onUpdated: event(), onRemoved: event(),
    async update(id: number, p: { url?: string }) { if (p.url) urls.set(id, p.url); },
    async remove(id: number) { calls.push(`${id} removed`); attached.delete(id); },
  },
  windows: { onRemoved: event() },
};

const agents = new Map<string, FakeSocket>();
class FakeSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readyState = 0;
  replies: Msg[] = [];
  private listeners: Record<string, Fn[]> = {};
  constructor(url: string) {
    const name = url.endsWith(':9223') ? 'A' : url.endsWith(':9224') ? 'B' : null;
    setTimeout(() => {
      this.readyState = name ? 1 : 3;
      if (name) agents.set(name, this);
      this.emit(name ? 'open' : 'close', {});
    }, 1);
  }
  addEventListener(type: string, fn: Fn) { (this.listeners[type] ??= []).push(fn); }
  emit(type: string, e: unknown) { for (const fn of this.listeners[type] ?? []) fn(e); }
  close() { this.readyState = 3; this.emit('close', {}); }
  say(m: Msg) { this.emit('message', { data: JSON.stringify(m) }); }
  send(raw: string) {
    const m = JSON.parse(raw) as Msg;
    if (m.type === 'hello') setImmediate(() => this.say({ type: 'hello-ack', role: 'bound', daemonId: this === agents.get('A') ? 'DA' : 'DB', sessionToken: 't' }));
    else this.replies.push(m);
  }
}
g.WebSocket = FakeSocket;

let seq = 100;
/** Send and wait: the reply, or null after `ms`. */
async function ask(who: string, m: Msg, ms = 1000): Promise<Msg | null> {
  const id = ++seq;
  const sock = agents.get(who)!;
  sock.say({ id, ...m });
  for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) {
    const r = sock.replies.find((x) => x.id === id);
    if (r) return r;
  }
  return null;
}
const control = (who: string, action: string, extra: Msg = {}, ms?: number) => ask(who, { type: 'control', action, ...extra }, ms);
const cdp = (who: string, method: string, ms?: number) => ask(who, { method, params: {} }, ms);
const count = (call: string) => calls.filter((c) => c === call).length;
const gestured = async (...tabs: number[]) => session.set({ ghaxOpened: { windows: {}, tabs, gestured: tabs, daemons: ['DA', 'DB'] } });
const prompt = async (tabId: number) => {
  const before = count(`${tabId} Page.handleJavaScriptDialog`);
  onEvent.fire({ tabId }, 'Page.javascriptDialogOpening', { type: 'beforeunload' });
  await sleep(20);
  return count(`${tabId} Page.handleJavaScriptDialog`) > before;
};
/** Drop A's connection and wait for the next one. */
const reconnect = async () => {
  const old = agents.get('A')!;
  old.close();
  for (let i = 0; i < 400 && agents.get('A') === old; i++) { if (i % 40 === 39) alarm.fire({ name: 'ghax-bridge-keepalive' }); await sleep(10); }
  if (agents.get('A') === old) throw new Error('A did not reconnect');
  await sleep(50);
};

let failed = 0;
const check = (ok: unknown, name: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) failed++; };

await import(new URL('background.js', process.env.GHAX_TEST_EXTENSION ? `file://${process.env.GHAX_TEST_EXTENSION}/` : new URL('../extension/', import.meta.url)).href);
await sleep(100);
const FOCUS = 'Emulation.setFocusEmulationEnabled';

// 1. The page hangs while the role is applied: other commands still answer.
await control('A', 'control-tab', { tabId: 7 });
const role = (name: string, extra: Msg = {}) => agents.get('A')!.say({ type: 'role', role: name, daemonId: 'DA', ...extra });
role('parked'); // lets go of the page, so 'bound' has to attach again
await sleep(50);
hang(`7 ${FOCUS}`);
role('bound');
check(await control('A', 'list-tabs', {}, 2000), 'list-tabs answers while the controlled page hangs');
check(await cdp('A', 'Page.handleJavaScriptDialog'), 'a dialog can be answered while the page hangs');
release(`7 ${FOCUS}`);
await sleep(50);

// 2. A command whose connection ended while it waited is not run by the next one.
{
  const set = async (v: object) => { Object.assign(session.data, structuredClone(v)); };
  let go: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { go = resolve; });
  let first = true;
  session.set = async (v: object) => { if (first && 'ghaxSessionToken' in v) { first = false; await gate; } await set(v); };
  role('bound', { sessionToken: 't2' });
  agents.get('A')!.say({ id: ++seq, method: 'Input.dispatchMouseEvent', params: {} });
  await sleep(20);
  await reconnect();
  go();
  await sleep(100);
  check(!first && count('7 Input.dispatchMouseEvent') === 0, 'a click held back for the role is dropped with its connection');
  session.set = set;
}

// 3. close-tab on a page that does not answer stays inside the daemon's 10 s.
await gestured(8);
hang('8 Page.enable');
const t = Date.now();
const closing = control('A', 'close-tab', { tabId: 8 }, 9000);
await sleep(100);
const taken = await control('B', 'control-tab', { tabId: 8 });
check(taken?.ok === false, 'another agent cannot take a tab that is being closed');
check((await closing)?.ok && count('8 removed') === 1, `close-tab finishes on a hung page (${Date.now() - t} ms)`);
release('8 Page.enable');

// 4. A debugger session that is not ours survives our close-tab attempt.
attached.add(9);
await gestured(9);
(g.chrome as any).tabs.remove = async () => { throw new Error('No tab with id: 9.'); };
await control('A', 'close-tab', { tabId: 9 }, 9000);
check(attached.has(9), 'a session close-tab did not open is left attached');
check((await control('B', 'control-tab', { tabId: 9 }))?.ok, 'a failed close gives the tab back');

{
  (g.chrome as any).tabs.remove = () => new Promise(() => undefined); // someone chose to stay
  await gestured();
  const r = await control('A', 'close-tab', { tabId: 11 }, 9000);
  check(r?.ok === false, 'close-tab reports a tab that stays open');
  check((await control('B', 'control-tab', { tabId: 11 }))?.ok, 'and lets others use it');
}

// The daemon asks for another tab than the one being restored.
for (const [attachMs, storageMs] of [[0, 1], [1, 5], [5, 1], [20, 2]] as const) {
  const { attach, sendCommand } = (g.chrome as any).debugger;
  const set = async (v: object) => { Object.assign(session.data, structuredClone(v)); };
  await control('A', 'control-tab', { tabId: 7 });
  role('parked');
  await sleep(50);
  (g.chrome as any).debugger.attach = async (t: { tabId: number }) => { await sleep(attachMs); return attach(t); };
  (g.chrome as any).debugger.sendCommand = async (t: { tabId: number }, m: string) => {
    if (!attached.has(t.tabId)) throw new Error(`Debugger is not attached to the tab with id: ${t.tabId}.`);
    return sendCommand(t, m);
  };
  session.set = async (v: object) => { await sleep(storageMs); return set(v); };
  role('bound');
  const switched = await control('A', 'control-tab', { tabId: 10 });
  const evaluated = await cdp('A', 'DOM.getDocument');
  check(switched?.ok && evaluated?.result && attached.has(10) && !attached.has(7), `switch right behind the role, attach ${attachMs} ms, storage ${storageMs} ms`);
  Object.assign((g.chrome as any).debugger, { attach, sendCommand });
  session.set = set;
}
await control('A', 'control-tab', { tabId: 7 });

// 5. "Leave site?": accepted while a command runs, not for ever, not on the next page.
await gestured(7);
hang('7 Runtime.evaluate');
void cdp('A', 'Runtime.evaluate', 10);
await sleep(20);
check(await prompt(7), 'prompt accepted while a command runs');
const now = Date.now;
Date.now = () => now() + 31_000;
check(!(await prompt(7)), 'prompt left alone 31 s into a command that never ends');
Date.now = now;
onEvent.fire({ tabId: 7 }, 'Page.frameNavigated', { frame: { id: 'child', parentId: 'top' } });
check(await prompt(7), 'a frame inside the page loading changes nothing');
onEvent.fire({ tabId: 7 }, 'Page.frameNavigated', { frame: { id: 'top' } });
check(!(await prompt(7)), 'the next page\'s prompt is left alone');

process.exit(failed ? 1 : 0);

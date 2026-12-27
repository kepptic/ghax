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
    async remove(id: number) { await wait(`${id} remove`); calls.push(`${id} removed`); attached.delete(id); },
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

// 3. A tab being closed is taken; one that did not close is free again, and
// the answer comes inside the daemon's 10 s.
hang('8 remove');
const closing = control('A', 'close-tab', { tabId: 8 }, 9000);
await sleep(100);
check((await control('B', 'control-tab', { tabId: 8 }))?.ok === false, 'another agent cannot take a tab that is being closed');
release('8 remove');
check((await closing)?.ok && count('8 removed') === 1, 'close-tab finishes');
{
  const { remove } = (g.chrome as any).tabs;
  (g.chrome as any).tabs.remove = async () => { throw new Error('No tab with id: 9.'); };
  await control('A', 'close-tab', { tabId: 9 }, 9000);
  check((await control('B', 'control-tab', { tabId: 9 }))?.ok, 'a failed close gives the tab back');
  (g.chrome as any).tabs.remove = remove;
}
{
  hang('11 remove'); // someone chose to stay
  const r = await control('A', 'close-tab', { tabId: 11 }, 9000);
  check(r?.ok === false, 'close-tab reports a tab that stays open');
  await control('B', 'control-tab', { tabId: 20 });
  check((await control('B', 'control-tab', { tabId: 11 }))?.ok === false, 'it may still close, so others are refused');
  check(attached.has(20), 'and a refused agent keeps the tab it had');
  release('11 remove');
  await sleep(50);
  check(count('11 removed') === 1 && (await control('B', 'control-tab', { tabId: 11 }))?.ok, 'free once the close has settled');
}

// 4. The daemon asks for another tab than the one being restored.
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

// 5. A page with another extension's frame refuses the attach, and does not
// answer the script that removes the frame: nothing waits for it for long.
{
  await control('A', 'control-tab', { tabId: 7 });
  role('parked');
  await sleep(50);
  const { attach } = (g.chrome as any).debugger;
  (g.chrome as any).debugger.attach = async (t: { tabId: number }) => {
    if (t.tabId === 7) throw new Error('Cannot access a chrome-extension:// URL of different extension');
    return attach(t);
  };
  (g.chrome as any).scripting = { executeScript: () => new Promise(() => undefined) };
  let reloaded = false;
  (g.chrome as any).runtime.reload = () => { reloaded = true; };
  role('bound');
  await sleep(50);
  check((await control('A', 'reload'))?.ok, 'reload answers at once while the page hangs');
  await sleep(100);
  check(reloaded, 'and reloads');
  check((await control('A', 'list-tabs', {}, 6000))?.ok, 'list-tabs answers while the page hangs');
  check((await control('A', 'control-tab', { tabId: 12 }, 9000))?.ok, 'another tab can be taken while the page hangs');
  (g.chrome as any).debugger.attach = attach;
}

// 6. The attach for the role takes longer than commands wait, and settles after
// the agent has moved on to another tab: the newer choice stands.
for (const fails of [false, true]) {
  await control('A', 'control-tab', { tabId: 7 });
  role('parked');
  await sleep(50);
  const { attach } = (g.chrome as any).debugger;
  let settle: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { settle = resolve; });
  (g.chrome as any).debugger.attach = async (t: { tabId: number }) => {
    if (t.tabId === 7) { await gate; if (fails) throw new Error('No tab with id: 7.'); }
    return attach(t);
  };
  role('bound');
  const moved = await control('A', 'control-tab', { tabId: 13 }, 9000);
  settle();
  await sleep(100);
  const refused = (await control('B', 'control-tab', { tabId: 13 }))?.ok === false;
  check(moved?.ok && refused && attached.has(13) && !attached.has(7), `a late attach that ${fails ? 'fails' : 'succeeds'} does not undo a newer switch`);
  (g.chrome as any).debugger.attach = attach;
}

// 7. A switch fails late. By then the agent has moved on, or another agent has
// taken the tab it came from: the rollback touches neither.
for (const movedOn of [true, false]) {
  await control('B', 'stop');
  await control('A', 'control-tab', { tabId: 14 });
  const { attach } = (g.chrome as any).debugger;
  let settle: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { settle = resolve; });
  (g.chrome as any).debugger.attach = async (t: { tabId: number }) => {
    if (t.tabId === 7) { await gate; throw new Error('No tab with id: 7.'); }
    return attach(t);
  };
  const late = control('A', 'control-tab', { tabId: 7 }, 9000);
  await sleep(50);
  const next = await control(movedOn ? 'A' : 'B', 'control-tab', { tabId: movedOn ? 15 : 14 });
  settle();
  const failed7 = (await late)?.ok === false;
  await sleep(50);
  const other = movedOn ? 'B' : 'A';
  const kept = (await control(other, 'control-tab', { tabId: movedOn ? 15 : 14 }))?.ok === false;
  check(next?.ok && failed7 && kept, movedOn ? 'a switch that fails late leaves a newer switch alone' : 'and does not take back a tab another agent has claimed');
  (g.chrome as any).debugger.attach = attach;
}

// 8. The daemon parks this browser, or the connection drops, during a slow
// attach: the agent still has its tab afterwards.
for (const how of ['parked', 'reconnect']) {
  await control('B', 'stop');
  await control('A', 'control-tab', { tabId: 7 });
  role('parked');
  await sleep(50);
  const { attach } = (g.chrome as any).debugger;
  let settle: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { settle = resolve; });
  let first = true;
  (g.chrome as any).debugger.attach = async (t: { tabId: number }) => {
    if (first) { first = false; await gate; }
    return attach(t);
  };
  role('bound');
  await sleep(50);
  if (how === 'parked') role('parked');
  else await reconnect();
  await sleep(50);
  settle();
  await sleep(50);
  if (how === 'parked') role('bound');
  await sleep(600);
  check((await cdp('A', 'DOM.getDocument'))?.error === undefined && attached.has(7), `the tab is still the agent's after a slow attach and ${how}`);
  (g.chrome as any).debugger.attach = attach;
}

// 9. A's port is dropped during a slow attach (last: A is gone afterwards).
// GHAX_TEST_SWITCH=1 covers a slow switch instead of the attach for a role.
{
  await control('B', 'stop');
  await control('A', 'control-tab', { tabId: 7 });
  const { attach } = (g.chrome as any).debugger;
  let settle: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { settle = resolve; });
  let first = true;
  const slow = async (t: { tabId: number }) => {
    if (first) { first = false; await gate; }
    return attach(t);
  };
  if (process.env.GHAX_TEST_SWITCH) {
    (g.chrome as any).debugger.attach = slow;
    void control('A', 'control-tab', { tabId: 14 }, 50);
  } else {
    role('parked');
    await sleep(50);
    (g.chrome as any).debugger.attach = slow;
    role('bound');
  }
  await sleep(50);
  await (g.chrome as any).storage.local.set({ bridgePort: 9224 });
  alarm.fire({ name: 'ghax-bridge-keepalive' });
  await sleep(100);
  settle();
  await sleep(1000);
  check((await control('B', 'control-tab', { tabId: 7 }))?.ok, 'an agent that is gone does not take its tab back');
}

process.exit(failed ? 1 : 0);

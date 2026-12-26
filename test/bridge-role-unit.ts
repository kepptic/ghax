/**
 * Loads the real extension/background.js against a fake `chrome` and socket.
 * The daemon sends its control target right behind the role. If applying the
 * role is still waiting on storage, that target must wait, not be refused:
 * a refusal leaves every command queued during a dropped connection stuck.
 */
export {};

const STORAGE_DELAYS_MS = [0, 1, 5];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// One background.js per process, so each delay runs in a child.
if (process.argv[2] === undefined) {
  const { spawnSync } = await import('node:child_process');
  let failed = 0;
  for (const ms of STORAGE_DELAYS_MS) {
    const r = spawnSync(process.execPath, [...process.execArgv, process.argv[1]!, String(ms)], { encoding: 'utf8', timeout: 30_000 });
    const acks = (r.stdout.match(/^ack .*$/gm) ?? []);
    const ok = r.status === 0 && acks.length === 2 && acks.every((a) => a === 'ack true');
    console.log(`${ok ? 'ok  ' : 'FAIL'} control behind the role, first connection and reconnect, storage ${ms} ms${ok ? '' : `: ${acks.join(' | ')} ${r.stderr.slice(0, 300)}`}`);
    if (!ok) failed++;
  }
  process.exit(failed ? 1 : 0);
}

const delay = Number(process.argv[2]);
const event = () => ({ addListener: () => undefined, removeListener: () => undefined });
const area = () => {
  const data: Record<string, unknown> = {};
  return {
    async get(keys: string | string[]) {
      await sleep(delay);
      return structuredClone(Object.fromEntries([keys].flat().filter((k) => k in data).map((k) => [k, data[k]])));
    },
    async set(values: object) { await sleep(delay); Object.assign(data, structuredClone(values)); },
    async remove() { await sleep(delay); },
  };
};
const g = globalThis as Record<string, unknown>;
g.self = globalThis;
g.chrome = {
  runtime: {
    id: 'x', getManifest: () => ({ version: '1' }), getURL: (p: string) => p,
    getPlatformInfo: async () => ({ os: 'mac' }), sendMessage: async () => 'running',
    connectNative() { throw new Error('no native host'); },
    onMessage: event(), onStartup: event(), onInstalled: event(),
  },
  storage: { local: area(), session: area(), onChanged: event() },
  alarms: { create: () => undefined, onAlarm: event() },
  offscreen: { createDocument: async () => undefined },
  debugger: { attach: async () => undefined, detach: async () => undefined, sendCommand: async () => ({}), onEvent: event(), onDetach: event() },
  tabs: {
    get: async (id: number) => ({ id, active: true, windowId: 1, url: 'https://example.com/' }),
    query: async () => [], onUpdated: event(), onRemoved: event(),
  },
  windows: { onRemoved: event() },
};

let dropConnection: () => void = () => undefined;
let onAck: () => void = () => undefined;
class FakeSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readyState = 0;
  private listeners: Record<string, ((e: unknown) => void)[]> = {};
  constructor(url: string) {
    const daemon = url.endsWith(':9223');
    setTimeout(() => {
      this.readyState = daemon ? 1 : 3;
      if (daemon) dropConnection = () => this.close();
      this.emit(daemon ? 'open' : 'close', {});
    }, 1);
  }
  addEventListener(type: string, fn: (e: unknown) => void) { (this.listeners[type] ??= []).push(fn); }
  emit(type: string, e: unknown) { for (const fn of this.listeners[type] ?? []) fn(e); }
  close() { this.readyState = 3; this.emit('close', {}); }
  send(raw: string) {
    const msg = JSON.parse(raw) as { type?: string; ok?: boolean; error?: string };
    const reply = (m: object) => this.emit('message', { data: JSON.stringify(m) });
    if (msg.type === 'hello') {
      setImmediate(() => {
        reply({ type: 'hello-ack', role: 'bound', daemonId: 'D', sessionToken: 't' });
        setImmediate(() => reply({ type: 'control', id: 1, action: 'control-tab', tabId: 7, focus: false, resume: true }));
      });
    }
    if (msg.type === 'control-ack') { console.log(`ack ${msg.ok}${msg.ok ? '' : ` ${msg.error}`}`); onAck(); }
  }
}
g.WebSocket = FakeSocket;

const acked = () => Promise.race([new Promise<void>((resolve) => { onAck = resolve; }), sleep(10_000)]);
const first = acked();
await import(new URL('../extension/background.js', import.meta.url).href);
await first;
const second = acked();
dropConnection();
await second;
process.exit(0);

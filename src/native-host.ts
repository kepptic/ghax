/**
 * ghax-native-host — the browser-side end of the native messaging transport
 * (docs/design/plan/12-native-messaging.md).
 *
 * Two modes:
 *   ghax-native-host chrome-extension://<id>/   started by the browser for
 *       `chrome.runtime.connectNative('com.kepptic.ghax')`. Speaks the 4-byte
 *       length-prefixed JSON protocol on stdin/stdout until stdin closes.
 *   ghax-native-host --install [--extension-id ID]... [--extension-dir DIR]...
 *       writes the launcher and the host manifests (install-link.sh runs this).
 *   ghax-native-host --uninstall [--launcher PATH]
 *       removes the host manifests and the launcher.
 *
 * Wire protocol with the extension (one channel per browser instance):
 *   host → ext  {type:'host-hello', protocol:1, version}
 *               {type:'daemons', daemons:[{port,pid}]}     on start and on change
 *               {type:'open', port, sid}                    ws to the daemon is up
 *               {type:'message', port, sid, data, chunk?}   one daemon frame (or piece)
 *               {type:'closed', port, sid}                  ws gone (or never opened)
 *   ext → host  {type:'connect', port, sid} | {type:'send', sid, data} | {type:'close', sid}
 *
 * `sid` is a relay id the extension picks per dial, so a superseded relay still
 * closing can't deliver its `closed` to the replacement on the same port.
 *
 * The host only connects to ports listed in the registry, so the channel can't
 * be pointed at arbitrary local services. Before it reports `open` (after which
 * the extension sends its hello, pairToken included) it sends the daemon a
 * random `native-challenge` and needs back HMAC(bridgeNonce, challenge), the
 * nonce being in the 0600 registry entry. A process that took a dead daemon's
 * port fails that and never sees a hello. stdout carries frames only; every
 * diagnostic goes to stderr, which the browser discards or logs.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureRegistryDir } from './config';
import {
  FrameDecoder,
  NATIVE_CHALLENGE,
  NATIVE_PROOF,
  chunkFrame,
  encodeFrame,
  extensionIdFromPath,
  installHostManifests,
  listLiveDaemons,
  registryDir,
  uninstallHostManifests,
  verifyNativeProof,
  type RegistryEntry,
} from './native-messaging';
import { bridgeExtensionIds } from './browser-profiles';
import { BUILD_INFO } from './build-info';

const PROTOCOL = 1;
const POLL_MS = 1000;
/** How long a daemon has to answer the nonce challenge before the relay is dropped. */
const PROOF_TIMEOUT_MS = 3000;

function logErr(msg: string): void {
  try {
    process.stderr.write(`ghax-native-host: ${msg}\n`);
  } catch {
    /* stderr closed */
  }
}

function runHost(): void {
  const dir = registryDir();
  const out = process.stdout;
  // sid (the extension's relay id) → the daemon socket it relays.
  const sockets = new Map<number, { port: number; ws: WebSocket; verified: boolean }>();
  let known: RegistryEntry[] = [];
  let lastSig = '';

  const write = (msg: unknown) => {
    out.write(encodeFrame(msg));
  };

  const refresh = () => {
    known = listLiveDaemons(dir);
    const sig = known.map((d) => `${d.port}/${d.pid}`).join(',');
    if (sig === lastSig) return;
    lastSig = sig;
    write({ type: 'daemons', daemons: known.map((d) => ({ port: d.port, pid: d.pid })) });
    // A daemon that left the registry is gone: drop its relays too.
    const live = new Set(known.map((d) => d.port));
    for (const r of sockets.values()) if (!live.has(r.port)) r.ws.close();
  };

  const connect = (port: number, sid: number) => {
    if (sockets.has(sid)) return;
    if (!known.some((d) => d.port === port)) refresh();
    const entry = known.find((d) => d.port === port);
    if (!entry) {
      write({ type: 'closed', port, sid });
      return;
    }
    let ws: WebSocket;
    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}`);
    } catch {
      write({ type: 'closed', port, sid });
      return;
    }
    const relay = { port, ws, verified: false };
    sockets.set(sid, relay);
    const challenge = crypto.randomBytes(32).toString('hex');
    let proofTimer: ReturnType<typeof setTimeout> | null = null;
    ws.addEventListener('open', () => {
      if (sockets.get(sid) !== relay) return;
      ws.send(JSON.stringify({ type: NATIVE_CHALLENGE, challenge }));
      proofTimer = setTimeout(() => {
        logErr(`port ${port}: no proof from the daemon in ${PROOF_TIMEOUT_MS} ms; dropping`);
        ws.close();
      }, PROOF_TIMEOUT_MS);
    });
    ws.addEventListener('message', (ev) => {
      if (sockets.get(sid) !== relay) return;
      const data = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8');
      if (!relay.verified) {
        // Nothing reaches the extension, and nothing from it reaches the
        // listener, until the listener proves it is the registered daemon.
        let m: { type?: string; proof?: unknown } | null = null;
        try { m = JSON.parse(data); } catch { /* not a proof */ }
        if (m?.type !== NATIVE_PROOF) return;
        if (proofTimer) clearTimeout(proofTimer);
        if (!verifyNativeProof(entry.nonce, challenge, m.proof)) {
          logErr(`port ${port}: listener failed the nonce check (not daemon pid ${entry.pid}); dropping`);
          ws.close();
          return;
        }
        relay.verified = true;
        write({ type: 'open', port, sid });
        return;
      }
      for (const f of chunkFrame(port, sid, data)) write(f);
    });
    ws.addEventListener('close', () => {
      if (proofTimer) clearTimeout(proofTimer);
      if (sockets.get(sid) !== relay) return;
      sockets.delete(sid);
      write({ type: 'closed', port, sid });
    });
    ws.addEventListener('error', () => undefined);
  };

  const onMessage = (msg: unknown) => {
    const m = msg as { type?: string; port?: number; sid?: number; data?: unknown };
    const port = Number(m?.port);
    const sid = Number(m?.sid);
    if (!Number.isInteger(sid)) return;
    if (m?.type === 'connect' && Number.isInteger(port)) connect(port, sid);
    else if (m?.type === 'send' && typeof m.data === 'string') {
      const r = sockets.get(sid);
      if (r?.verified && r.ws.readyState === WebSocket.OPEN) r.ws.send(m.data);
    } else if (m?.type === 'close') {
      const r = sockets.get(sid);
      if (r) r.ws.close();
      else write({ type: 'closed', sid });
    }
  };

  write({ type: 'host-hello', protocol: PROTOCOL, version: BUILD_INFO.version });
  refresh();
  try {
    ensureRegistryDir(dir);
    fs.watch(dir, { persistent: false }, () => refresh());
  } catch (e) {
    logErr(`watching ${dir} failed (${String(e)}); polling only`);
  }
  // fs.watch drops events on some filesystems; the poll is the floor, and it
  // also catches a SIGKILLed daemon whose file never got removed.
  const poll = setInterval(refresh, POLL_MS);

  const decoder = new FrameDecoder();
  process.stdin.on('data', (chunk: Buffer) => {
    let msgs: unknown[];
    try {
      msgs = decoder.push(chunk);
    } catch (e) {
      logErr(`bad frame from browser: ${String(e)}`);
      process.exit(1);
    }
    for (const m of msgs) onMessage(m);
  });
  // The browser closes stdin when the extension's port disconnects (or the
  // browser quits). Nothing to relay for after that.
  process.stdin.on('end', () => {
    clearInterval(poll);
    for (const r of sockets.values()) r.ws.close();
    process.exit(0);
  });
}

function argValues(argv: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && argv[i + 1]) out.push(argv[++i]!);
    else if (argv[i]!.startsWith(`${flag}=`)) out.push(argv[i]!.slice(flag.length + 1));
  }
  return out;
}

function runInstall(argv: string[]): number {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = path.join(here, path.basename(fileURLToPath(import.meta.url)));
  const launcher = argValues(argv, '--launcher')[0] ?? path.join(here, 'ghax-native-host');
  // The browser starts the host with a GUI app's PATH (/usr/bin:/bin on
  // macOS), where a Homebrew or nvm node is not found. Bake in this node.
  fs.writeFileSync(
    launcher,
    `#!/bin/sh\n# Written by ghax-native-host --install. The browser runs this for com.kepptic.ghax.\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o755 },
  );
  fs.chmodSync(launcher, 0o755);

  const ids = new Set(argValues(argv, '--extension-id'));
  for (const d of argValues(argv, '--extension-dir')) {
    let real = d;
    try { real = fs.realpathSync(d); } catch { /* not there: hash as given */ }
    ids.add(extensionIdFromPath(real.replace(/\/+$/, '')));
  }
  for (const found of bridgeExtensionIds()) ids.add(found.id);

  const r = installHostManifests(launcher, [...ids]);
  console.log(`launcher   ${launcher}`);
  console.log(`extension  ${r.extensionIds.join(', ') || '(none found)'}`);
  for (const w of r.written) console.log(`manifest   ${w.browser}: ${w.file}`);
  if (r.written.length === 0) {
    console.log('no manifest written; the extension will keep using the port scan');
    for (const s of r.skipped) if (s.reason !== 'browser not installed') console.log(`  ${s.browser}: ${s.reason}`);
  }
  return 0;
}

function runUninstall(argv: string[]): number {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const launcher = argValues(argv, '--launcher')[0] ?? path.join(here, 'ghax-native-host');
  for (const f of uninstallHostManifests()) console.log(`removed    ${f}`);
  try {
    // Only a launcher we wrote: never delete some other file at that path.
    if (fs.readFileSync(launcher, 'utf8').includes('Written by ghax-native-host --install')) {
      fs.unlinkSync(launcher);
      console.log(`removed    ${launcher}`);
    }
  } catch {
    /* no launcher there */
  }
  return 0;
}

const argv = process.argv.slice(2);
if (argv[0] === '--install') process.exit(runInstall(argv.slice(1)));
else if (argv[0] === '--uninstall') process.exit(runUninstall(argv.slice(1)));
else if (argv[0] === '--version') console.log(BUILD_INFO.version);
else runHost();

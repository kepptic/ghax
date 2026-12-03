/**
 * Native messaging transport for the bridge (docs/design/plan/12-native-messaging.md).
 *
 * The extension used to find daemons by dialling every port in 9223-9262.
 * With native messaging it calls `chrome.runtime.connectNative('com.kepptic.ghax')`
 * instead; the browser starts `ghax-native-host`, which reads the daemon
 * registry below and relays each daemon's WebSocket frames over stdio. The
 * daemon-side protocol (hello, pairing, dispositions) is unchanged: every
 * daemon still sees one WebSocket per browser instance.
 *
 * This module holds the pieces that need no browser and no socket, so they can
 * be unit-tested: stdio framing, frame chunking, the registry, and the host
 * manifest installer.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { daemonRegistryDir, registryDirProblem } from './config';

export const NATIVE_HOST_NAME = 'com.kepptic.ghax';

/**
 * Chrome caps one host→extension message at 1 MiB. A CDP screenshot or a big
 * DOM snapshot is larger, so daemon frames are cut into pieces whose `data`
 * costs at most this many bytes once JSON-escaped and UTF-8 encoded. The
 * other ~512 KiB is headroom for the envelope (`type`, `port`, `sid`, `chunk`).
 */
export const CHUNK_BYTES = 512 * 1024;
/** Chrome's own limit on a host→extension message, in bytes. */
export const MAX_HOST_MESSAGE_BYTES = 1024 * 1024;
/** Chrome's limit on extension→host messages is 64 MiB; refuse anything above. */
export const MAX_INBOUND_MESSAGE_BYTES = 64 * 1024 * 1024;

// ─── stdio framing ─────────────────────────────────────────────

/** One native message: a 4-byte little-endian length, then UTF-8 JSON. */
export function encodeFrame(msg: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

/**
 * Incremental decoder for the stdin side. stdin delivers arbitrary slices, so a
 * frame can span reads and one read can hold several frames.
 */
export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);

  constructor(private readonly maxBytes = MAX_INBOUND_MESSAGE_BYTES) {}

  /** Feed bytes; returns every complete message. Throws on an oversized or non-JSON frame. */
  push(chunk: Buffer): unknown[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: unknown[] = [];
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32LE(0);
      if (len > this.maxBytes) throw new Error(`native message of ${len} bytes is over the ${this.maxBytes}-byte limit`);
      if (this.buf.length < 4 + len) break;
      const body = this.buf.subarray(4, 4 + len).toString('utf8');
      this.buf = this.buf.subarray(4 + len);
      out.push(JSON.parse(body));
    }
    return out;
  }
}

// ─── chunking (host → extension) ───────────────────────────────

/** A daemon frame relayed to the extension, possibly in pieces. */
export interface RelayFrame {
  type: 'message';
  port: number;
  /** The extension's relay id for this socket. */
  sid: number;
  data: string;
  /** Present when the frame was split: id groups the pieces, i/n order them. */
  chunk?: { id: number; i: number; n: number };
}

let chunkSeq = 0;

/**
 * Bytes one UTF-16 unit (or surrogate pair) of `data` costs inside the JSON
 * frame: JSON.stringify escapes `"`, `\\` and C0 controls, and lone surrogates
 * become `\\udxxx`; everything else is its UTF-8 length.
 */
function jsonUtf8Cost(data: string, at: number): { units: number; bytes: number } {
  const c = data.charCodeAt(at);
  if (c >= 0xd800 && c <= 0xdbff && at + 1 < data.length) {
    const d = data.charCodeAt(at + 1);
    if (d >= 0xdc00 && d <= 0xdfff) return { units: 2, bytes: 4 };
  }
  if (c >= 0xd800 && c <= 0xdfff) return { units: 1, bytes: 6 };
  if (c === 0x22 || c === 0x5c) return { units: 1, bytes: 2 };
  // \b \t \n \f \r are 2 bytes, the rest of C0 is \u00XX; 6 is the safe bound.
  if (c < 0x20) return { units: 1, bytes: 6 };
  if (c < 0x80) return { units: 1, bytes: 1 };
  if (c < 0x800) return { units: 1, bytes: 2 };
  return { units: 1, bytes: 3 };
}

/**
 * Cut one daemon frame into messages that each fit Chrome's 1 MiB cap,
 * measured in encoded bytes (a CJK or control-heavy frame is 3-6x its UTF-16
 * length). Slices never split a surrogate pair: a lone half would not survive
 * the UTF-8 round trip through stdio.
 */
export function chunkFrame(port: number, sid: number, data: string, maxBytes = CHUNK_BYTES): RelayFrame[] {
  // Fast path: even at 6 bytes a unit it fits.
  if (data.length * 6 <= maxBytes) return [{ type: 'message', port, sid, data }];
  const pieces: string[] = [];
  let start = 0;
  let bytes = 0;
  for (let at = 0; at < data.length;) {
    const { units, bytes: b } = jsonUtf8Cost(data, at);
    if (bytes + b > maxBytes && at > start) {
      pieces.push(data.slice(start, at));
      start = at;
      bytes = 0;
    }
    bytes += b;
    at += units;
  }
  pieces.push(data.slice(start));
  if (pieces.length === 1) return [{ type: 'message', port, sid, data }];
  const id = ++chunkSeq;
  const n = pieces.length;
  return pieces.map((p, i) => ({ type: 'message', port, sid, data: p, chunk: { id, i, n } }));
}

/**
 * The reassembly side, as the extension runs it (extension/background.js
 * keeps a copy; this one is what the tests exercise). Pieces of one frame
 * arrive in order on one channel, but frames from several ports interleave.
 */
export class ChunkAssembler {
  private pending = new Map<string, string[]>();

  /** Returns the whole frame once its last piece lands, else null. */
  push(f: RelayFrame): string | null {
    if (!f.chunk) return f.data;
    const key = `${f.sid}:${f.chunk.id}`;
    const parts = this.pending.get(key) ?? [];
    parts[f.chunk.i] = f.data;
    this.pending.set(key, parts);
    if (parts.filter((p) => p !== undefined).length < f.chunk.n) return null;
    this.pending.delete(key);
    return parts.join('');
  }

  /** Drop half-received frames for a relay whose socket closed. */
  dropSid(sid: number): void {
    for (const k of this.pending.keys()) if (k.startsWith(`${sid}:`)) this.pending.delete(k);
  }

  get size(): number {
    return this.pending.size;
  }
}

// ─── daemon registry ───────────────────────────────────────────

/**
 * One bridge daemon, read from the daemon registry every daemon already
 * writes (`~/.ghax/daemons/<pid>.json`, src/config.ts registerDaemon). Only
 * entries with a `bridgePort` are bridge daemons; the host relays to those.
 */
export interface RegistryEntry {
  port: number;
  pid: number;
  stateFile: string;
  /** The daemon's bridgeNonce: what it must prove before the host relays a hello. */
  nonce: string;
}

/** First frame the host sends a daemon: prove you hold the registry nonce. */
export const NATIVE_CHALLENGE = 'native-challenge';
/** The daemon's answer: `{type:'native-proof', proof}`. */
export const NATIVE_PROOF = 'native-proof';

/** HMAC-SHA256(nonce, challenge), hex. The daemon computes it, the host compares. */
export function nativeProof(nonce: string, challenge: string): string {
  return crypto.createHmac('sha256', nonce).update(challenge).digest('hex');
}

/** Constant-time check of a daemon's proof. */
export function verifyNativeProof(nonce: string, challenge: string, proof: unknown): boolean {
  if (typeof proof !== 'string') return false;
  const want = Buffer.from(nativeProof(nonce, challenge), 'utf8');
  const got = Buffer.from(proof, 'utf8');
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/** The registry dir: `~/.ghax/daemons`, or GHAX_DAEMON_REGISTRY (tests). */
export function registryDir(env: NodeJS.ProcessEnv = process.env): string {
  return daemonRegistryDir(env);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: alive but owned by someone else. Not ours, but not stale either.
    return (e as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function parseEntry(text: string, fileName: string): RegistryEntry | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  const e = v as { pid?: unknown; bridgePort?: unknown; stateFile?: unknown; bridgeNonce?: unknown } | null;
  if (!e || typeof e !== 'object') return null;
  const port = Number(e.bridgePort);
  const pid = Number(e.pid);
  if (e.bridgePort == null || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!Number.isInteger(pid) || pid < 1) return null;
  // No nonce, no way to tell the daemon from whatever took its port: skip.
  if (typeof e.bridgeNonce !== 'string' || e.bridgeNonce.length < 32) return null;
  // The file name is the pid; a mismatch is a copied or hand-edited file.
  if (fileName !== `${pid}.json`) return null;
  return { port, pid, stateFile: typeof e.stateFile === 'string' ? e.stateFile : '', nonce: e.bridgeNonce };
}

/**
 * Every live bridge daemon in the registry, sorted by port. Read-only: dead
 * pids are skipped, and pruning stays with the CLI (crates/cli/src/state.rs).
 * Non-bridge daemons, temp files and unparseable files are skipped. A registry
 * dir that is a symlink or someone else's lists nothing.
 */
export function listLiveDaemons(
  dir = registryDir(),
  alive: (pid: number) => boolean = pidAlive,
): RegistryEntry[] {
  if (registryDirProblem(dir)) return [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: RegistryEntry[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let text: string;
    try {
      text = fs.readFileSync(path.join(dir, name), 'utf8');
    } catch {
      continue;
    }
    const entry = parseEntry(text, name);
    if (entry && alive(entry.pid)) out.push(entry);
  }
  return out.sort((a, b) => a.port - b.port);
}

// ─── host manifest install ─────────────────────────────────────

/** NativeMessagingHosts dirs for the browsers ghax supports, per platform. */
export function hostManifestDirs(
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): { browser: string; root: string; dir: string }[] {
  let roots: [string, string][];
  if (platform === 'darwin') {
    const base = path.join(home, 'Library', 'Application Support');
    roots = [
      ['chrome', path.join(base, 'Google', 'Chrome')],
      ['chrome-beta', path.join(base, 'Google', 'Chrome Beta')],
      ['chrome-canary', path.join(base, 'Google', 'Chrome Canary')],
      ['edge', path.join(base, 'Microsoft Edge')],
      ['edge-beta', path.join(base, 'Microsoft Edge Beta')],
      ['edge-dev', path.join(base, 'Microsoft Edge Dev')],
      ['chromium', path.join(base, 'Chromium')],
    ];
  } else if (platform === 'linux') {
    const base = env.XDG_CONFIG_HOME || path.join(home, '.config');
    roots = [
      ['chrome', path.join(base, 'google-chrome')],
      ['chrome-beta', path.join(base, 'google-chrome-beta')],
      ['edge', path.join(base, 'microsoft-edge')],
      ['edge-beta', path.join(base, 'microsoft-edge-beta')],
      ['chromium', path.join(base, 'chromium')],
    ];
  } else {
    // shortcut: Windows registers hosts in the registry (HKCU\Software\...\NativeMessagingHosts),
    // not a directory; unsupported here, so the extension falls back to the port
    // scan. Upgrade trigger: a Windows user of the bridge.
    roots = [];
  }
  return roots.map(([browser, root]) => ({ browser, root, dir: path.join(root, 'NativeMessagingHosts') }));
}

/**
 * The id Chrome gives an unpacked extension loaded from `dir`: the first 128
 * bits of SHA-256 over the absolute path, hex digits mapped 0-f → a-p.
 * Chrome hashes the path as it stored it, so pass the real path (no trailing
 * slash, symlinks resolved).
 */
export function extensionIdFromPath(dir: string): string {
  const hex = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 32);
  return hex.replace(/./g, (c) => String.fromCharCode('a'.charCodeAt(0) + parseInt(c, 16)));
}

const EXTENSION_ID = /^[a-p]{32}$/;

export function isExtensionId(id: string): boolean {
  return EXTENSION_ID.test(id);
}

export interface HostManifest {
  name: string;
  description: string;
  path: string;
  type: 'stdio';
  allowed_origins: string[];
}

export function buildHostManifest(launcher: string, extensionIds: string[]): HostManifest {
  const ids = [...new Set(extensionIds.filter(isExtensionId))].sort();
  return {
    name: NATIVE_HOST_NAME,
    description: 'ghax bridge native host: relays the ghax bridge extension to local ghax daemons',
    path: launcher,
    type: 'stdio',
    allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
  };
}

/** Extension ids already allowed by an installed manifest (so a reinstall never drops one). */
export function readAllowedIds(file: string): string[] {
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<HostManifest>;
    return (m.allowed_origins ?? [])
      .map((o) => /^chrome-extension:\/\/([a-p]{32})\/$/.exec(String(o))?.[1] ?? '')
      .filter(Boolean);
  } catch {
    return [];
  }
}

export interface InstallResult {
  written: { browser: string; file: string }[];
  skipped: { browser: string; reason: string }[];
  extensionIds: string[];
}

/**
 * Write the host manifest into every supported browser's NativeMessagingHosts
 * dir whose browser data root exists. Ids already in an installed manifest are
 * kept, so installing from a second checkout adds an id rather than replacing.
 */
export function installHostManifests(
  launcher: string,
  extensionIds: string[],
  dirs = hostManifestDirs(),
): InstallResult {
  const result: InstallResult = { written: [], skipped: [], extensionIds: [] };
  const all = new Set(extensionIds.filter(isExtensionId));
  for (const d of dirs) for (const id of readAllowedIds(path.join(d.dir, `${NATIVE_HOST_NAME}.json`))) all.add(id);
  result.extensionIds = [...all].sort();
  if (result.extensionIds.length === 0) {
    for (const d of dirs) result.skipped.push({ browser: d.browser, reason: 'no extension id known' });
    return result;
  }
  const manifest = JSON.stringify(buildHostManifest(launcher, result.extensionIds), null, 2) + '\n';
  for (const d of dirs) {
    if (!fs.existsSync(d.root)) {
      result.skipped.push({ browser: d.browser, reason: 'browser not installed' });
      continue;
    }
    const file = path.join(d.dir, `${NATIVE_HOST_NAME}.json`);
    try {
      fs.mkdirSync(d.dir, { recursive: true });
      fs.writeFileSync(file, manifest, { mode: 0o644 });
      result.written.push({ browser: d.browser, file });
    } catch (e) {
      result.skipped.push({ browser: d.browser, reason: String((e as Error).message ?? e) });
    }
  }
  return result;
}

/**
 * Remove our host manifest from every browser dir. Other hosts' manifests and
 * the dirs themselves stay.
 */
export function uninstallHostManifests(dirs = hostManifestDirs()): string[] {
  const removed: string[] = [];
  for (const d of dirs) {
    const file = path.join(d.dir, `${NATIVE_HOST_NAME}.json`);
    try {
      fs.unlinkSync(file);
      removed.push(file);
    } catch {
      /* not installed there */
    }
  }
  return removed;
}

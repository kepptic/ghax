/**
 * Unit checks for the native messaging transport pieces that need no browser:
 * stdio framing, frame chunking, the registry reader, and the host manifest
 * installer (src/native-messaging.ts). The end-to-end relay through a real
 * host process lives in test/bridge-multi-sim.ts.
 *
 * Run: tsx test/native-messaging-unit.ts   (or `npm run test:native-messaging`)
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ChunkAssembler,
  FrameDecoder,
  NATIVE_HOST_NAME,
  buildHostManifest,
  chunkFrame,
  encodeFrame,
  extensionIdFromPath,
  installHostManifests,
  listLiveDaemons,
  nativeProof,
  readAllowedIds,
  uninstallHostManifests,
  verifyNativeProof,
} from '../src/native-messaging';
import { ensureRegistryDir, registerDaemon } from '../src/config';

const NONCE = 'n'.repeat(64);

let checks = 0;
let failures = 0;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function c(name: string, fn: () => void): void {
  checks++;
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (e) {
    failures++;
    console.error(`  FAIL ${name}: ${(e as Error).message}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ghax-nm-'));

c('encodeFrame writes a 4-byte little-endian length then UTF-8 JSON', () => {
  const f = encodeFrame({ a: 'é' });
  const body = JSON.stringify({ a: 'é' });
  assert(f.readUInt32LE(0) === Buffer.byteLength(body), `len ${f.readUInt32LE(0)}`);
  assert(f.subarray(4).toString('utf8') === body, 'body');
});

c('FrameDecoder handles frames split across reads and several frames in one read', () => {
  const d = new FrameDecoder();
  const all = Buffer.concat([encodeFrame({ n: 1 }), encodeFrame({ n: 2 }), encodeFrame({ n: 3 })]);
  const got: unknown[] = [];
  for (let i = 0; i < all.length; i += 3) got.push(...d.push(all.subarray(i, i + 3)));
  assert(JSON.stringify(got) === '[{"n":1},{"n":2},{"n":3}]', JSON.stringify(got));
});

c('FrameDecoder refuses a frame over its size limit', () => {
  const d = new FrameDecoder(16);
  const head = Buffer.alloc(4);
  head.writeUInt32LE(17, 0);
  let threw = false;
  try { d.push(head); } catch { threw = true; }
  assert(threw, 'oversized frame must throw');
});

c('chunkFrame leaves a small frame whole', () => {
  const f = chunkFrame(9300, 4, 'hello', 8);
  assert(f.length === 1 && !f[0]!.chunk && f[0]!.data === 'hello' && f[0]!.sid === 4, JSON.stringify(f));
});

c('chunkFrame + ChunkAssembler round-trip a big frame, interleaved with another relay', () => {
  const big = 'x'.repeat(2500) + '{"id":1}';
  const a = chunkFrame(9300, 1, big, 1000);
  const b = chunkFrame(9301, 2, 'y'.repeat(1500), 1000);
  assert(a.length === 3 && b.length === 2, `${a.length}/${b.length}`);
  const asm = new ChunkAssembler();
  const out: string[] = [];
  for (const f of [a[0]!, b[0]!, a[1]!, b[1]!, a[2]!]) {
    const whole = asm.push(f);
    if (whole !== null) out.push(whole);
  }
  assert(out.length === 2 && out[0] === 'y'.repeat(1500) && out[1] === big, `${out.map((s) => s.length)}`);
  assert(asm.size === 0, 'nothing left pending');
});

c('chunkFrame never splits a surrogate pair, and every piece fits under 1 MiB encoded', () => {
  const s = 'a' + '😀'.repeat(10);
  const parts = chunkFrame(1, 1, s, 8);
  for (const p of parts) {
    const last = p.data.charCodeAt(p.data.length - 1);
    assert(!(last >= 0xd800 && last <= 0xdbff), `piece ends in a high surrogate: ${JSON.stringify(p.data)}`);
  }
  assert(parts.length > 1 && parts.map((p) => p.data).join('') === s, 'reassembles');
  const huge = chunkFrame(1, 1, '"'.repeat(3 * 1024 * 1024));
  for (const p of huge) assert(encodeFrame(p).length < 1024 * 1024, `piece is ${encodeFrame(p).length} bytes`);
});

c('chunkFrame sizes pieces by encoded UTF-8 bytes: control chars and CJK stay under 1 MiB', () => {
  const MiB = 1024 * 1024;
  // 2 Mi UTF-16 units each: well over 1 MiB once escaped (\u0001 = 6 bytes) or
  // encoded (CJK = 3 bytes). A char-count cut would emit ~1.5-3 MiB pieces.
  const payloads = {
    control: '\u0001\u001f\n\t'.repeat(512 * 1024),
    cjk: '漢字テスト'.repeat(400 * 1024),
    mixed: ('a"\\\u0000漢😀').repeat(300 * 1024),
  };
  for (const [name, data] of Object.entries(payloads)) {
    const parts = chunkFrame(9300, 1, data);
    assert(parts.length > 1, `${name}: split`);
    for (const p of parts) {
      const n = encodeFrame(p).length;
      assert(n < MiB, `${name}: piece is ${n} bytes`);
    }
    const asm = new ChunkAssembler();
    let whole: string | null = null;
    for (const p of parts) whole = asm.push(p) ?? whole;
    assert(whole === data, `${name}: reassembles byte-identical`);
  }
});

c('listLiveDaemons returns only live bridge daemons, sorted by port', () => {
  const dir = path.join(tmp, 'daemons');
  const base = { cwd: '/', browserKind: 'chrome', startedAt: new Date().toISOString() };
  registerDaemon({ ...base, pid: process.pid, port: 1, stateFile: '/a.json', bridgePort: 50001, bridgeNonce: NONCE }, dir);
  registerDaemon({ ...base, pid: 999_999_1, port: 2, stateFile: '/b.json', bridgePort: 50000, bridgeNonce: NONCE }, dir);
  // A bridge entry without a nonce can't be verified, so it isn't listed.
  fs.writeFileSync(path.join(dir, `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, bridgePort: 50003 }));
  fs.writeFileSync(path.join(dir, '12345.json'), 'not json');
  fs.writeFileSync(path.join(dir, '777.json'), JSON.stringify({ pid: 778, bridgePort: 50002, bridgeNonce: NONCE }));
  const alive = (pid: number) => pid === process.pid || pid === 778 || pid === process.ppid;
  const got = listLiveDaemons(dir, alive);
  assert(got.length === 1 && got[0]!.port === 50001 && got[0]!.pid === process.pid && got[0]!.stateFile === '/a.json' && got[0]!.nonce === NONCE, JSON.stringify(got));
  assert(listLiveDaemons(path.join(tmp, 'missing')).length === 0, 'missing dir is empty');
});

c('extensionIdFromPath gives a 32-char a-p id, stable per path', () => {
  const id = extensionIdFromPath('/Users/someone/ghax/extension');
  assert(/^[a-p]{32}$/.test(id), id);
  assert(id === extensionIdFromPath('/Users/someone/ghax/extension'), 'stable');
  assert(id !== extensionIdFromPath('/Users/someone/ghax2/extension'), 'path-dependent');
});

c('installHostManifests writes only where the browser exists and keeps ids already allowed', () => {
  const chromeRoot = path.join(tmp, 'Chrome');
  fs.mkdirSync(chromeRoot);
  const dirs = [
    { browser: 'chrome', root: chromeRoot, dir: path.join(chromeRoot, 'NativeMessagingHosts') },
    { browser: 'edge', root: path.join(tmp, 'Edge'), dir: path.join(tmp, 'Edge', 'NativeMessagingHosts') },
  ];
  const idA = 'a'.repeat(32);
  const idB = 'b'.repeat(32);
  const r1 = installHostManifests('/opt/ghax-native-host', [idA, 'not-an-id'], dirs);
  assert(r1.written.length === 1 && r1.written[0]!.browser === 'chrome', JSON.stringify(r1));
  assert(r1.skipped.some((s) => s.browser === 'edge' && s.reason === 'browser not installed'), JSON.stringify(r1.skipped));
  const r2 = installHostManifests('/opt/ghax-native-host', [idB], dirs);
  const file = path.join(dirs[0]!.dir, `${NATIVE_HOST_NAME}.json`);
  assert(JSON.stringify(readAllowedIds(file)) === JSON.stringify([idA, idB]), JSON.stringify(readAllowedIds(file)));
  const m = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert(m.name === NATIVE_HOST_NAME && m.type === 'stdio' && m.path === '/opt/ghax-native-host', JSON.stringify(m));
  assert(r2.extensionIds.length === 2, 'both ids');
  const removed = uninstallHostManifests(dirs);
  assert(removed.length === 1 && removed[0] === file && !fs.existsSync(file), JSON.stringify(removed));
  assert(uninstallHostManifests(dirs).length === 0, 'second uninstall is a no-op');
});

c('nonce proof: HMAC over the challenge, wrong nonce or proof rejected', () => {
  const p = nativeProof(NONCE, 'chal');
  assert(verifyNativeProof(NONCE, 'chal', p), 'right proof');
  assert(!verifyNativeProof('m'.repeat(64), 'chal', p), 'other nonce');
  assert(!verifyNativeProof(NONCE, 'other', p), 'other challenge');
  assert(!verifyNativeProof(NONCE, 'chal', undefined), 'missing proof');
});

c('registry dir: refused when a symlink, tightened to 0700 when loose', () => {
  const real = path.join(tmp, 'reg-real');
  fs.mkdirSync(real, { mode: 0o755 });
  fs.chmodSync(real, 0o755);
  ensureRegistryDir(real);
  assert((fs.statSync(real).mode & 0o777) === 0o700, `mode ${(fs.statSync(real).mode & 0o777).toString(8)}`);
  const link = path.join(tmp, 'reg-link');
  fs.symlinkSync(real, link);
  let threw = false;
  try { ensureRegistryDir(link); } catch { threw = true; }
  assert(threw, 'symlink refused');
  const base = { cwd: '/', browserKind: 'chrome', startedAt: new Date().toISOString() };
  registerDaemon({ ...base, pid: process.pid, port: 1, stateFile: '/a.json', bridgePort: 50001, bridgeNonce: NONCE }, real);
  assert(listLiveDaemons(real).length === 1, 'real dir lists');
  assert(listLiveDaemons(link).length === 0, 'symlinked dir lists nothing');
});

c('installHostManifests writes nothing when no extension id is known', () => {
  const root = path.join(tmp, 'Chromium');
  fs.mkdirSync(root);
  const r = installHostManifests('/x', [], [{ browser: 'chromium', root, dir: path.join(root, 'NativeMessagingHosts') }]);
  assert(r.written.length === 0 && r.skipped[0]!.reason === 'no extension id known', JSON.stringify(r));
});

c('buildHostManifest dedupes, sorts and formats origins', () => {
  const m = buildHostManifest('/x', ['b'.repeat(32), 'a'.repeat(32), 'b'.repeat(32)]);
  assert(JSON.stringify(m.allowed_origins) === JSON.stringify([`chrome-extension://${'a'.repeat(32)}/`, `chrome-extension://${'b'.repeat(32)}/`]), JSON.stringify(m));
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log();
if (failures) {
  console.error(`✗ ${failures}/${checks} checks failed`);
  process.exit(1);
}
console.log(`✓ ${checks}/${checks} checks passed`);

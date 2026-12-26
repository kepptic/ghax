/**
 * Automatic profile names for bridge instances.
 *
 * The extension mints a UUID (`ghaxInstanceId`) into its own
 * chrome.storage.local, which the browser keeps as LevelDB files under
 * `<User Data>/<profile dir>/Local Extension Settings/<extension id>/`. Finding
 * the one profile dir whose files contain that UUID tells us which profile the
 * extension runs in, and `Local State` `.profile.info_cache[<dir>].name` is the
 * name the browser shows for it ("DAG Tech"). So an instance gets a real
 * profile name without anyone typing one into the popup.
 *
 * Rules:
 * - Byte search on raw files (`Buffer.indexOf`), never a locale-dependent text
 *   read. `.log` files are plain; `.ldb` blocks may be Snappy-compressed, but a
 *   UUID is stored as a literal run there unless it repeats inside one block,
 *   so a miss on `.ldb` is possible and simply means "no name".
 * - Exactly one profile dir must match across every searched root. Zero or
 *   several is no name ('—' upstream): never a guess.
 * - Only `.name` is read from `Local State`. Never `user_name`, email, or any
 *   other account field.
 * - Only regular files are read (`lstat`, opened O_NOFOLLOW|O_NONBLOCK and
 *   re-checked with `fstat`): a symlink or FIFO planted in a profile dir is
 *   skipped, never followed or blocked on. Every read is size-bounded.
 * - No scan without the extension's own id ([a-p]{32} from hello): walking
 *   every extension's storage of every profile is not worth a name.
 * - Async and off the hello path: the hello binds at once, the name lands
 *   when the scan does. Hits are cached for the daemon's life, misses for
 *   MISS_TTL_MS, keyed on instanceId+brand+extensionId, at most CACHE_MAX.
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

export interface ProfileMatch {
  /** User Data root the profile lives in. */
  root: string;
  /** Profile directory name ("Profile 1", "Default"). */
  dir: string;
  /** Display name from Local State; '' when it has none. */
  name: string;
}

export interface ProfileLookupOptions {
  /** Brand from hello ("edge", "chrome", ...); '' searches every known root. */
  brand?: string;
  /** chrome.runtime.id from hello; narrows the search to that extension's dir. */
  extensionId?: string;
  /** Override the User Data roots (tests, and GHAX_BROWSER_PROFILE_ROOTS). */
  roots?: string[];
}

/**
 * LevelDB files bigger than this are skipped. A ghax storage file is a few KB;
 * LevelDB rolls `.log` at its 4 MB write buffer and `.ldb` tables are ~2 MB.
 */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** `Local State` is a few hundred KB even with many profiles. */
export const MAX_LOCAL_STATE_BYTES = 8 * 1024 * 1024;
/** How long "no profile found" is remembered before a hello may scan again. */
export const MISS_TTL_MS = 60_000;
/** Cache entries kept; the oldest goes first. */
export const CACHE_MAX = 64;

const EXTENSION_ID = /^[a-p]{32}$/;

const UUIDISH = /^[0-9a-zA-Z-]{16,64}$/;

type Brand = 'edge' | 'chrome' | 'chromium' | 'brave';

/** Brand → User Data roots, relative to the platform's base directory. */
const MAC: Record<Brand, string[]> = {
  edge: ['Microsoft Edge', 'Microsoft Edge Beta', 'Microsoft Edge Dev', 'Microsoft Edge Canary'],
  chrome: ['Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Dev', 'Google/Chrome Canary'],
  chromium: ['Chromium'],
  brave: ['BraveSoftware/Brave-Browser'],
};
const LINUX: Record<Brand, string[]> = {
  edge: ['microsoft-edge', 'microsoft-edge-beta', 'microsoft-edge-dev'],
  chrome: ['google-chrome', 'google-chrome-beta', 'google-chrome-unstable'],
  chromium: ['chromium'],
  brave: ['BraveSoftware/Brave-Browser'],
};
const WINDOWS: Record<Brand, string[]> = {
  edge: ['Microsoft/Edge/User Data', 'Microsoft/Edge Beta/User Data', 'Microsoft/Edge Dev/User Data', 'Microsoft/Edge SxS/User Data'],
  chrome: ['Google/Chrome/User Data', 'Google/Chrome Beta/User Data', 'Google/Chrome SxS/User Data'],
  chromium: ['Chromium/User Data'],
  brave: ['BraveSoftware/Brave-Browser/User Data'],
};

function brandsFor(brand: string): Brand[] {
  const b = brand.trim().toLowerCase();
  if (b === 'edge' || b === 'chrome' || b === 'chromium' || b === 'brave') return [b];
  return ['edge', 'chrome', 'chromium', 'brave'];
}

/** True under WSL, where the browser usually runs on the Windows side. */
function isWsl(env: NodeJS.ProcessEnv): boolean {
  if (env.WSL_DISTRO_NAME) return true;
  try {
    return /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8'));
  } catch {
    return false;
  }
}

/** Windows `%LOCALAPPDATA%` dirs reachable from WSL (best effort). */
function wslLocalAppData(): string[] {
  const users = '/mnt/c/Users';
  let names: string[] = [];
  try {
    names = fs.readdirSync(users);
  } catch {
    return [];
  }
  return names
    .filter((n) => !['Public', 'Default', 'Default User', 'All Users'].includes(n))
    .map((n) => path.join(users, n, 'AppData', 'Local'))
    .filter((p) => fs.existsSync(p));
}

/** Every User Data root for `brand` on this machine (existing or not). */
export function profileRoots(
  brand = '',
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string[] {
  const override = env.GHAX_BROWSER_PROFILE_ROOTS;
  if (override !== undefined) return override.split(path.delimiter).filter(Boolean);
  const brands = brandsFor(brand);
  const pick = (table: Record<Brand, string[]>) => brands.flatMap((b) => table[b]);
  if (platform === 'darwin') {
    const base = path.join(home, 'Library', 'Application Support');
    return pick(MAC).map((r) => path.join(base, r));
  }
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return pick(WINDOWS).map((r) => path.join(base, r));
  }
  const base = env.XDG_CONFIG_HOME || path.join(home, '.config');
  const roots = pick(LINUX).map((r) => path.join(base, r));
  if (platform === 'linux' && isWsl(env)) {
    for (const local of wslLocalAppData()) roots.push(...pick(WINDOWS).map((r) => path.join(local, r)));
  }
  return roots;
}

async function listDir(p: string): Promise<string[]> {
  try {
    return await fsp.readdir(p);
  } catch {
    return [];
  }
}

const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

/**
 * The whole file, or null when it is not a regular file (symlink, FIFO,
 * device, dir), is bigger than `max`, or can't be read. `lstat` first so a
 * symlink is never followed; O_NOFOLLOW + `fstat` close the swap race.
 */
export async function readRegularFile(file: string, max: number): Promise<Buffer | null> {
  try {
    const st = await fsp.lstat(file);
    if (!st.isFile() || st.size > max) return null;
    const fh = await fsp.open(file, OPEN_FLAGS);
    try {
      const fst = await fh.stat();
      if (!fst.isFile() || fst.size > max) return null;
      const buf = Buffer.alloc(fst.size);
      const { bytesRead } = await fh.read(buf, 0, fst.size, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  } catch {
    // Unreadable or vanished mid-scan (LevelDB compaction): no data.
    return null;
  }
}

/** True when any `.log`/`.ldb` file directly in `dir` contains `needle`. */
async function dirContains(dir: string, needle: Buffer): Promise<boolean> {
  for (const f of await listDir(dir)) {
    if (!f.endsWith('.log') && !f.endsWith('.ldb')) continue;
    const data = await readRegularFile(path.join(dir, f), MAX_FILE_BYTES);
    if (data && data.indexOf(needle) !== -1) return true;
  }
  return false;
}

/** The profile dirs under `root` whose storage for `extensionId` holds `needle`. */
async function matchingDirs(root: string, needle: Buffer, extensionId: string): Promise<string[]> {
  const hits: string[] = [];
  for (const dir of await listDir(root)) {
    if (await dirContains(path.join(root, dir, 'Local Extension Settings', extensionId), needle)) hits.push(dir);
  }
  return hits;
}

/** `Local State` `.profile.info_cache[dir].name`, '' when absent. Reads nothing else. */
export async function readProfileName(root: string, dir: string): Promise<string> {
  const raw = await readRegularFile(path.join(root, 'Local State'), MAX_LOCAL_STATE_BYTES);
  if (!raw) return '';
  try {
    const name = JSON.parse(raw.toString('utf8'))?.profile?.info_cache?.[dir]?.name;
    return typeof name === 'string' ? name : '';
  } catch {
    return '';
  }
}

/**
 * The single profile whose ghax storage holds `instanceId`, or null when none
 * or more than one does, or when there is no valid `extensionId` to narrow
 * the scan to. Uncached; see `lookupProfileName`.
 */
export async function findProfile(instanceId: string, opts: ProfileLookupOptions = {}): Promise<ProfileMatch | null> {
  if (!UUIDISH.test(instanceId)) return null;
  const extensionId = opts.extensionId ?? '';
  if (!EXTENSION_ID.test(extensionId)) return null;
  const roots = opts.roots ?? profileRoots(opts.brand ?? '');
  const needle = Buffer.from(instanceId, 'latin1');
  const found: Array<{ root: string; dir: string }> = [];
  for (const root of roots) {
    const st = await fsp.lstat(path.join(root, 'Local State')).catch(() => null);
    if (!st?.isFile()) continue;
    for (const dir of await matchingDirs(root, needle, extensionId)) found.push({ root, dir });
    if (found.length > 1) return null;
  }
  if (found.length !== 1) return null;
  const [{ root, dir }] = found;
  return { root, dir, name: await readProfileName(root, dir) };
}

interface CacheEntry {
  /** The profile, or null for a remembered miss. */
  match: ProfileMatch | null;
  /** 0 for a hit (kept for the daemon's life), else when the miss expires. */
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<ProfileMatch | null>>();

function cacheKey(instanceId: string, opts: ProfileLookupOptions): string {
  return `${instanceId}\u0000${(opts.brand ?? '').toLowerCase()}\u0000${opts.extensionId ?? ''}`;
}

function cacheSet(key: string, entry: CacheEntry): void {
  cache.delete(key);
  while (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(key, entry);
}

/**
 * The cached profile for one instance without scanning: a match, null for a
 * remembered miss, undefined when a scan is due.
 */
export function cachedProfile(instanceId: string, opts: ProfileLookupOptions = {}, now = Date.now()): ProfileMatch | null | undefined {
  const key = cacheKey(instanceId, opts);
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt !== 0 && hit.expiresAt <= now) {
    cache.delete(key);
    return undefined;
  }
  return hit.match;
}

/** `cachedProfile(...)` reduced to its name ('' for a miss). */
export function cachedProfileName(instanceId: string, opts: ProfileLookupOptions = {}, now = Date.now()): string | undefined {
  const m = cachedProfile(instanceId, opts, now);
  return m === undefined ? undefined : (m?.name ?? '');
}

/**
 * `findProfile(...)` for one instance, cached; null when it can't be pinned
 * to exactly one profile dir. Concurrent calls for the same key share one
 * scan. A hit carries root + dir, which is what lets the bridge match a peer
 * to an installed profile by identity rather than by display name.
 */
export function lookupProfile(instanceId: string, opts: ProfileLookupOptions = {}): Promise<ProfileMatch | null> {
  const cached = cachedProfile(instanceId, opts);
  if (cached !== undefined) return Promise.resolve(cached);
  const key = cacheKey(instanceId, opts);
  const pending = inFlight.get(key);
  if (pending) return pending;
  const run = (async () => {
    let match: ProfileMatch | null = null;
    try {
      match = await findProfile(instanceId, opts);
    } catch {
      match = null;
    }
    cacheSet(key, { match, expiresAt: match ? 0 : Date.now() + MISS_TTL_MS });
    return match;
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

/** `lookupProfile(...)` reduced to its name; '' when there is no single named profile. */
export async function lookupProfileName(instanceId: string, opts: ProfileLookupOptions = {}): Promise<string> {
  return (await lookupProfile(instanceId, opts))?.name ?? '';
}

/** Tests only. */
export function clearProfileCache(): void {
  cache.clear();
  inFlight.clear();
}

/** Tests only. */
export function profileCacheSize(): number {
  return cache.size;
}

/** A browser profile with the ghax bridge extension installed, read from disk. */
export interface InstalledProfile {
  /** Hello `browser` family: edge, chrome, or chromium (Brave, Chromium). */
  family: string;
  /** User Data root. */
  root: string;
  /** Profile directory ("Profile 2"). */
  dir: string;
  /** Name from Local State `.profile.info_cache[dir].name`; the dir when unnamed. */
  name: string;
  /** The bridge's extension id, when its folder has wake.html. */
  wakeId?: string;
}

/** User Data root → hello family. Mirrors BROWSERS in crates/cli/src/profiles.rs. */
function familyOfRoot(root: string): string {
  const r = root.toLowerCase();
  if (r.includes('edge')) return 'edge';
  if (r.includes('chrome') && !r.includes('chromium')) return 'chrome';
  return 'chromium';
}

/** One User Data root whose bridge inventory could not be read completely. */
export interface InventoryGap {
  /** Hello family of the root: edge, chrome, or chromium. */
  brand: string;
  root: string;
  /** What could not be read, for the refusal message. */
  reason: string;
}

/**
 * The bridge inventory: every profile with the bridge installed unpacked, plus
 * every root where a file that could hold one was present but unreadable.
 * A gap means "a match may be missing here", so selection refuses rather than
 * call the list exhaustive.
 */
export interface BridgeInventory {
  profiles: InstalledProfile[];
  incomplete: InventoryGap[];
}

type JsonRead = { ok: true; value: any } | { ok: false; missing: boolean; reason: string };

/**
 * A JSON file, told apart three ways: parsed, absent (ENOENT: nothing is
 * installed there, not a gap), or present but unusable (permissions, not a
 * regular file, too big, bad JSON), which is a gap.
 */
function readJsonFile(file: string, max: number): JsonRead {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (e: any) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return { ok: false, missing: true, reason: 'missing' };
    return { ok: false, missing: false, reason: `${path.basename(file)} unreadable (${e?.code ?? 'error'})` };
  }
  if (!st.isFile()) return { ok: false, missing: false, reason: `${path.basename(file)} is not a regular file` };
  if (st.size > max) return { ok: false, missing: false, reason: `${path.basename(file)} is over ${max} bytes` };
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e: any) {
    return { ok: false, missing: false, reason: `${path.basename(file)} unreadable (${e?.code ?? 'error'})` };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, missing: false, reason: `${path.basename(file)} is not valid JSON` };
  }
}

/**
 * Unpacked extension paths registered in one profile, by extension id.
 * Secure Preferences is read first and wins: an id it lists with a path is
 * not taken again from Preferences (same as ext_paths in
 * crates/cli/src/profiles.rs). Returns the unreadable files as gaps.
 */
function unpackedExtensions(profileDir: string): { paths: Map<string, string>; gaps: string[] } {
  const paths = new Map<string, string>();
  const gaps: string[] = [];
  for (const f of ['Secure Preferences', 'Preferences']) {
    const r = readJsonFile(path.join(profileDir, f), MAX_LOCAL_STATE_BYTES);
    if (!r.ok) {
      if (!r.missing) gaps.push(r.reason);
      continue;
    }
    const settings = r.value?.extensions?.settings;
    if (!settings || typeof settings !== 'object') continue;
    for (const [id, e] of Object.entries<any>(settings)) {
      const p = typeof e?.path === 'string' ? e.path : '';
      if (!p || !path.isAbsolute(p) || paths.has(id)) continue;
      paths.set(id, p);
    }
  }
  return { paths, gaps };
}

/** 'yes' | 'no', or the reason the manifest could not be read. */
function isBridgeManifest(extPath: string): 'yes' | 'no' | { reason: string } {
  const r = readJsonFile(path.join(extPath, 'manifest.json'), 1024 * 1024);
  if (!r.ok) return r.missing ? 'no' : { reason: `${r.reason} at ${extPath}` };
  const name = r.value?.name;
  return typeof name === 'string' && name.toLowerCase().includes('ghax bridge') ? 'yes' : 'no';
}

/**
 * Every profile with the ghax bridge installed unpacked: the same data
 * `ghax bridge profiles` reads (crates/cli/src/profiles.rs), plus the roots
 * that could not be read completely. Synchronous, uncached, read at each
 * `--browser` / `bridge use` decision, never per frame: one Local State plus
 * two Preferences files per profile (measured ~0.33 ms for 2 roots x 3
 * profiles in test/bridge-multi-sim.ts).
 *
 * A root with no Local State is not installed and is skipped. A Local State,
 * Preferences or manifest.json that exists but can't be read or parsed is a
 * gap for that root, never a silent "not installed".
 *
 * shortcut: macOS default roots only (or GHAX_BROWSER_PROFILE_ROOTS, family
 * guessed from the root path); elsewhere, and for --user-data-dir profiles,
 * the inventory is empty and complete, and selection falls back to matching
 * connected peers. Upgrade trigger: the Rust discovery gains Linux/Windows
 * roots.
 */
export function readBridgeInventory(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): BridgeInventory {
  const inv: BridgeInventory = { profiles: [], incomplete: [] };
  if (env.GHAX_BROWSER_PROFILE_ROOTS === undefined && platform !== 'darwin') return inv;
  for (const root of profileRoots('', platform, env)) {
    const brand = familyOfRoot(root);
    const gap = (reason: string) => inv.incomplete.push({ brand, root, reason });
    const ls = readJsonFile(path.join(root, 'Local State'), MAX_LOCAL_STATE_BYTES);
    if (!ls.ok) {
      if (!ls.missing) gap(ls.reason);
      continue;
    }
    const info = ls.value?.profile?.info_cache;
    if (!info || typeof info !== 'object') {
      gap('Local State has no profile.info_cache');
      continue;
    }
    for (const [dir, entry] of Object.entries<any>(info)) {
      const { paths, gaps } = unpackedExtensions(path.join(root, dir));
      for (const g of gaps) gap(`${dir}: ${g}`);
      let found = false;
      const wakeIds: string[] = [];
      for (const [id, p] of paths) {
        const m = isBridgeManifest(p);
        if (m === 'yes') {
          found = true;
          // The id ends up in a shell command: only the exact 32 letters.
          if (EXTENSION_ID.test(id) && fs.existsSync(path.join(p, 'wake.html'))) wakeIds.push(id);
        }
        else if (m !== 'no') gap(`${dir}: ${m.reason}`);
      }
      if (!found) continue;
      const name = typeof entry?.name === 'string' && entry.name ? entry.name : dir;
      inv.profiles.push({ family: brand, root, dir, name, ...(wakeIds.length === 1 ? { wakeId: wakeIds[0] } : {}) });
    }
  }
  return inv;
}

/**
 * Ids of every unpacked ghax bridge install found in the browsers' profile
 * data (Secure Preferences / Preferences), with the dir each was loaded from.
 * Feeds the native host manifest's allowed_origins, so the id Chrome actually
 * assigned is used even when the path hash would differ (symlinked checkout).
 */
export function bridgeExtensionIds(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { id: string; path: string }[] {
  const out = new Map<string, string>();
  for (const root of profileRoots('', platform, env)) {
    const ls = readJsonFile(path.join(root, 'Local State'), MAX_LOCAL_STATE_BYTES);
    if (!ls.ok) continue;
    const info = ls.value?.profile?.info_cache;
    if (!info || typeof info !== 'object') continue;
    for (const dir of Object.keys(info)) {
      for (const [id, p] of unpackedExtensions(path.join(root, dir)).paths) {
        if (!out.has(id) && isBridgeManifest(p) === 'yes') out.set(id, p);
      }
    }
  }
  return [...out].map(([id, p]) => ({ id, path: p }));
}

/** Profiles only; prefer readBridgeInventory, which also reports gaps. */
export function installedBridgeProfiles(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): InstalledProfile[] {
  return readBridgeInventory(platform, env).profiles;
}

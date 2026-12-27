/**
 * Peer registry — the instances the bridge knows about (plan §2.4, plan 12
 * step 0). Split out of bridge.ts so multi-bind work has a small, testable
 * surface: who is connected, how selectors resolve, and who the first-bind
 * selection would pick. Nothing here touches timers, the wire protocol or the
 * bound/degraded state machine; those stay in Bridge.
 */
import { WebSocket } from 'ws';
import * as path from 'node:path';
import { cachedProfile, lookupProfile, readBridgeInventory, type BridgeInventory, type InstalledProfile, type ProfileMatch } from './browser-profiles';
import { mintAliases, sanitizeLabel } from './tab-identity';

/**
 * What a profile lookup found: the profile (root + dir + name), a bare name
 * (no root/dir: shown and matched by name, never bound as an installed
 * profile), or null / '' for "no single profile".
 */
export type ProfileAnswer = ProfileMatch | string | null;

/**
 * Browser profile for an instance: (instanceId, brand, chrome.runtime.id) →
 * answer. A plain value is an answer now (cache); a promise is a disk scan the
 * hello does NOT wait for: the result is applied when it lands. Default reads
 * the browser's own profile data (src/browser-profiles.ts).
 */
export type ProfileLookup = (instanceId: string, brand: string, extensionId: string) => ProfileAnswer | Promise<ProfileAnswer>;

const defaultProfileLookup: ProfileLookup = (instanceId, brand, extensionId) => {
  const hit = cachedProfile(instanceId, { brand, extensionId });
  return hit !== undefined ? hit : lookupProfile(instanceId, { brand, extensionId });
};

/** Inventory source: the full inventory, or (tests) a bare profile list read as complete. */
export type InventorySource = () => BridgeInventory | InstalledProfile[];

/**
 * How installed profiles decide a selector, read fresh for one decision:
 *   none       — no installed profile carries the name: connected-peer rules apply
 *   one        — exactly one installed profile: only the peer that IS it binds
 *   many       — several: refuse
 *   incomplete — part of the inventory the selector depends on is unreadable,
 *                so "one" or "none" can't be proven: refuse
 */
export type InstalledRule =
  | { kind: 'none' }
  | { kind: 'one'; profile: InstalledProfile }
  | { kind: 'many'; profiles: InstalledProfile[]; all: InstalledProfile[] }
  | { kind: 'incomplete'; message: string };

export type PeerRole = 'bound' | 'parked';

/**
 * Bind filter that binds EVERY connected instance (plan 12, multi-bind) instead
 * of narrowing to one. `--browser all` / `GHAX_BRIDGE_BROWSER=all`.
 */
export const BIND_ALL = 'all';

/**
 * Outcome of the first-bind selection (plan 11, phase 1).
 *   idle         — no hello yet
 *   settling     — first hello landed, waiting GHAX_BRIDGE_SETTLE_MS for others
 *   bound        — exactly one candidate matched and was bound (or `bridge use`)
 *   no-candidate — the window closed and no connected instance matched --browser
 *   ambiguous    — more than one matched; nothing binds until `bridge use`
 */
export type BridgeSelectionState = 'idle' | 'settling' | 'bound' | 'no-candidate' | 'ambiguous';

/** One instance as the selection saw it when the settle window closed. */
export interface BridgeCandidate {
  instanceId: string;
  browser: string;
  label: string;
  /** Popup label, else the browser's own profile name; '' when unknown. */
  profile: string;
  /** Exact `--browser` / `bridge use` form that names only this instance. */
  suggest: string;
  /** The bridge port the instance reached — this daemon's. */
  port: number;
  connected: boolean;
  /** Passed the --browser filter (always true when there is no filter). */
  matches: boolean;
}

export interface BridgeSelection {
  state: BridgeSelectionState;
  code?: 'BRIDGE_NO_CANDIDATE' | 'BRIDGE_AMBIGUOUS' | 'BRIDGE_PROFILES_INCOMPLETE';
  message?: string;
  /** The --browser filter in force when the window closed, or null. */
  filter?: string | null;
  /** Every instance seen when the window closed, matching or not. */
  instances?: BridgeCandidate[];
}

/** A connected extension instance, as reported by `ghax bridge instances`. */
export interface BridgeInstance {
  instanceId: string;
  browser: string;
  label: string;
  /**
   * Popup "Profile name" (hello.profile, else hello.label), else the
   * browser's own name for the profile (`profileSource: 'browser'`).
   */
  profile: string;
  /** Where `profile` came from: the popup label, the browser's profile data, or nowhere. */
  profileSource: ProfileSource;
  /** Tab-id prefix for this instance: `<alias>:<chromeTabId>`. */
  alias: string;
  /** Browser major version from the extension, '' if it did not say. */
  brandVersion: string;
  version: string;
  gitSha: string;
  buildDate: string;
  /** hello.transport: how the extension reached this daemon (native host or port scan); "" from older extensions. */
  transport: string;
  role: PeerRole;
  connected: boolean;
  controlledTabId: number | null;
  lastHelloAt: number;
  helloCount: number;
  replacedCount: number;
}

/** Cap for the untruncated names used in matching; display copies stay at 40. */
const FULL_NAME_MAX = 256;

const KNOWN_BRANDS = new Set(['edge', 'chrome', 'chromium', 'brave', 'arc', 'vivaldi', 'opera']);

export type ProfileSource = 'label' | 'browser' | 'none';

export interface Peer {
  instanceId: string;
  browser: string;
  label: string;
  profile: string;
  profileSource: ProfileSource;
  /** Full popup label (display `label`/`profile` are cut to 40 chars); '' when none. Used for matching. */
  labelledFull: string;
  /** Full browser-side profile name (lookup result); '' until known. Used for matching. */
  autoFull: string;
  /** chrome.runtime.id from hello; '' from extensions predating it. */
  extensionId: string;
  /** User Data root + profile dir the lookup pinned this instance to; '' until known. */
  profileRoot: string;
  profileDir: string;
  /** Why the profile identity is unknown ('' when known or not looked up yet). Shown in refusals. */
  lookupNote: string;
  brandVersion: string;
  version: string;
  gitSha: string;
  buildDate: string;
  /** hello.transport: how the extension reached this daemon (native host or port scan); "" from older extensions. */
  transport: string;
  ws: WebSocket | null;
  role: PeerRole;
  lastHelloAt: number;
  lastFrameAt: number;
  helloCount: number;
  replacedCount: number;
  controlledTabId: number | null;
  /** hello.sessionNonce: new per browser session; '' for older extensions. */
  sessionNonce: string;
  /** Alias handed out while live; kept across a dropped connection, so tab ids an agent holds stay valid. */
  pinnedAlias: string | null;
  /** Hello carried no instanceId (pre-v2 extension); the id is synthetic. */
  legacy: boolean;
}

export class PeerRegistry {
  // Exactly one peer is `bound` (Bridge tracks which); every other healthy
  // peer is `parked` — socket held OPEN, pinging, discoverable, but holding no
  // chrome.debugger attachment and receiving no CDP. Holding the socket IS the
  // livelock cure: the rival's reconnect loop is satisfied instead of
  // retriggered. If we ever closed a parked socket, background.js's reconnect
  // loop would resume and the ping-pong would simply move.
  private peers = new Map<string, Peer>();
  private socketPeer = new WeakMap<WebSocket, Peer>();
  private legacySeq = 0;
  private pendingLookups = new Map<string, Promise<void>>();

  constructor(
    private readonly log: (msg: string) => void,
    private readonly lookupProfile: ProfileLookup = defaultProfileLookup,
    private readonly installedProfiles: InventorySource = () => readBridgeInventory(),
  ) {}

  /** The inventory, read from disk now. Never cached: each decision sees the disk as it is. */
  private inventory(): BridgeInventory {
    try {
      const r = this.installedProfiles();
      return Array.isArray(r) ? { profiles: r, incomplete: [] } : r;
    } catch (e) {
      return { profiles: [], incomplete: [{ brand: '*', root: '*', reason: `inventory read failed: ${(e as Error)?.message ?? e}` }] };
    }
  }

  /**
   * Decide how installed profiles rule a `--browser` / `bridge use` selector
   * (case-insensitive, exact name; `brand:name` narrows by brand). Resolving
   * against what is INSTALLED, not what happens to be connected, is what keeps
   * the choice independent of which service worker woke first. Fails closed:
   * a gap in the inventory the selector depends on (any brand for a bare
   * name, that brand for `brand:name`) refuses, since a second match could be
   * in the unread part. `all`, `brand:` and a bare brand with no profile of
   * that name are not profile names and fall through to `none`.
   */
  resolveInstalled(selector: string | null): InstalledRule {
    if (!selector) return { kind: 'none' };
    const want = selector.trim().toLowerCase();
    if (!want || want === BIND_ALL) return { kind: 'none' };
    const q = PeerRegistry.parseSelector(want);
    if (q.brand !== null && q.name === '') return { kind: 'none' };
    const inv = this.inventory();
    const hits = inv.profiles.filter((i) => i.name.toLowerCase() === q.name && (q.brand === null || i.family === q.brand));
    if (hits.length > 1) return { kind: 'many', profiles: hits, all: inv.profiles };
    const bareBrand = q.brand === null && KNOWN_BRANDS.has(want) && hits.length === 0;
    const gaps = inv.incomplete.filter((g) => q.brand === null || g.brand === q.brand || g.brand === '*');
    if (gaps.length > 0 && !bareBrand) {
      const why = gaps.map((g) => `${g.brand} ${g.root}: ${g.reason}`).join('; ');
      const complete = ['edge', 'chrome', 'chromium'].filter((b) => !inv.incomplete.some((g) => g.brand === b || g.brand === '*'));
      const how = q.brand === null && complete.length > 0
        ? `use ${complete.map((b) => `${b}:${q.name}`).join(' or ')}, or an instance id from \`ghax bridge instances\``
        : 'fix read access to that file, or use an instance id from `ghax bridge instances`';
      return { kind: 'incomplete', message: `BRIDGE_PROFILES_INCOMPLETE: can't verify '${selector.trim()}' is unique: ${why}; ${how}` };
    }
    if (hits.length === 1) return { kind: 'one', profile: hits[0] };
    return { kind: 'none' };
  }

  /**
   * True when a peer IS that installed profile: same brand family, and the
   * lookup pinned it to the same User Data root and profile dir. A display
   * name (popup label or Local State name) is never enough; a peer whose
   * root+dir is unknown never counts.
   */
  static isProfilePeer(p: Peer, prof: InstalledProfile): boolean {
    return p.browser.toLowerCase() === prof.family
      && p.profileRoot !== '' && p.profileDir !== ''
      && path.resolve(p.profileRoot) === path.resolve(prof.root)
      && p.profileDir === prof.dir;
  }

  /**
   * Shell command that opens a window in that profile without raising it.
   * `open -a <app> --args ...` drops the args when the browser is already
   * running, so the window lands in the last-used profile; the binary hands
   * --profile-directory to the running instance.
   */
  static openWindowCommand(i: InstalledProfile): string | null {
    const apps: [string, string][] = [
      ['/Google/Chrome Beta', 'Google Chrome Beta'],
      ['/Google/Chrome Canary', 'Google Chrome Canary'],
      ['/Google/Chrome', 'Google Chrome'],
      ['/Microsoft Edge Beta', 'Microsoft Edge Beta'],
      ['/Microsoft Edge Dev', 'Microsoft Edge Dev'],
      ['/Microsoft Edge', 'Microsoft Edge'],
      ['/Chromium', 'Chromium'],
    ];
    if (!i.root.includes('/Library/Application Support/')) return null;
    const hit = apps.find(([suffix]) => i.root.endsWith(suffix));
    if (!hit) return null;
    return `"/Applications/${hit[1]}.app/Contents/MacOS/${hit[1]}" --profile-directory="${i.dir}" about:blank &`;
  }

  static describeInstalled(i: InstalledProfile): string {
    return `${i.family}:${i.name} (${i.dir})`;
  }

  /** BRIDGE_AMBIGUOUS text for a selector that names several installed profiles. */
  static installedAmbiguity(selector: string, rule: { profiles: InstalledProfile[]; all: InstalledProfile[] }): string {
    const hits = rule.profiles;
    const forms = hits.map((i) => {
      const form = `${i.family}:${i.name}`;
      const unique = rule.all.filter((j) => j.family === i.family && j.name.toLowerCase() === i.name.toLowerCase()).length === 1;
      return unique ? (/\s/.test(form) ? `"${form}"` : form) : `${PeerRegistry.describeInstalled(i)} has no unique selector, rename one profile`;
    });
    return `BRIDGE_AMBIGUOUS: ${hits.length} installed browser profiles match '${selector}' (${hits.map((i) => PeerRegistry.describeInstalled(i)).join(', ')}); pick one with --browser ${[...new Set(forms)].join(' | ')}. Nothing is bound until \`ghax bridge use <id|brand:name>\``;
  }

  /**
   * Refusal text for an installed profile that no connected peer is: names
   * it, and every same-brand peer whose own profile could not be resolved
   * (it may be that profile, but that can't be proven).
   */
  notConnectedMessage(prof: InstalledProfile, selector: string, seen: string): string {
    const unresolved = this.all()
      .filter((p) => p.ws?.readyState === WebSocket.OPEN && p.browser.toLowerCase() === prof.family && (p.profileRoot === '' || p.profileDir === ''))
      .map((p) => `${this.describePeer(p)}: ${p.lookupNote || 'profile not resolved yet'}`);
    const cmd = PeerRegistry.openWindowCommand(prof);
    const tail = unresolved.length > 0 ? `; unresolved peers (not bound, identity unproven): ${unresolved.join('; ')}` : '';
    return `BRIDGE_NO_CANDIDATE: installed profile ${PeerRegistry.describeInstalled(prof)} matches --browser ${selector} but has not connected; open a window in that profile${cmd ? ` (${cmd}, not \`open -a\`, which ignores the profile when the browser is running)` : ''}${tail} (seen: ${seen || 'none'})`;
  }

  get(instanceId: string): Peer | undefined {
    return this.peers.get(instanceId);
  }

  all(): Peer[] {
    return [...this.peers.values()];
  }

  /** The peer that owns this socket, if it has said hello on it. */
  forSocket(ws: WebSocket): Peer | undefined {
    return this.socketPeer.get(ws);
  }

  shortId(id: string | null): string {
    return id ? id.slice(0, 6) : '?';
  }

  describePeer(p: Peer | null): string {
    if (!p) return 'unknown';
    const label = p.label ? ` "${p.label}"` : '';
    return `${p.browser || 'browser'}·${this.shortId(p.instanceId)}${label}`;
  }

  /**
   * The one selector rule behind `--browser` and `bridge use`. Case-insensitive,
   * exact. Parsed once: a `brand:` prefix naming a known browser brand makes
   * the selector brand-qualified, and then the peer's REAL brand must equal it
   * and the rest must equal its popup label OR its browser profile name. Anything
   * else is a bare selector: the brand itself, a label, or a profile name. A
   * label's own text is never parsed as a selector, so a Chrome peer labelled
   * `edge:Ops` is not an Edge peer.
   */
  static nameMatches(p: Peer, selector: string): boolean {
    const want = selector.trim().toLowerCase();
    if (!want) return false;
    const names = [p.labelledFull, p.autoFull].filter((n) => n !== '').map((n) => n.toLowerCase());
    const q = PeerRegistry.parseSelector(want);
    if (q.brand !== null) return p.browser.toLowerCase() === q.brand && q.name !== '' && names.includes(q.name);
    return p.browser.toLowerCase() === want || names.includes(want);
  }

  static parseSelector(want: string): { brand: string | null; name: string } {
    const colon = want.indexOf(':');
    if (colon > 0) {
      const brand = want.slice(0, colon).trim();
      if (KNOWN_BRANDS.has(brand)) return { brand, name: want.slice(colon + 1).trim() };
    }
    return { brand: null, name: want };
  }

  /**
   * A form `--browser` accepts that resolves to this peer alone among the
   * connected ones (checked with nameMatches), or null when none exists, e.g.
   * two Edge profiles named `Ops` and `OPS`, or unnamed peers.
   */
  suggestFor(p: Peer): string | null {
    const brand = p.browser.toLowerCase();
    const open = this.all().filter((q) => q.ws?.readyState === WebSocket.OPEN);
    const forms: string[] = [];
    for (const n of [p.labelledFull, p.autoFull]) if (n && brand) forms.push(`${brand}:${n}`);
    for (const n of [p.labelledFull, p.autoFull]) if (n) forms.push(n);
    if (brand) forms.push(brand);
    for (const f of forms) {
      const hit = open.filter((q) => PeerRegistry.nameMatches(q, f));
      if (hit.length === 1 && hit[0] === p) return f;
    }
    return null;
  }

  /** Connected peers whose profile lookup is still running and that the selector could still name. */
  pendingFor(selector: string | null, rule: InstalledRule = this.resolveInstalled(selector)): Peer[] {
    if (!selector || selector === BIND_ALL) return [];
    if (rule.kind === 'many' || rule.kind === 'incomplete') return [];
    if (rule.kind === 'one') {
      // Pinned to one installed profile: only a same-brand peer whose profile
      // is still unknown could turn out to be it, and only until it has shown up.
      const open = this.all().filter((p) => p.ws?.readyState === WebSocket.OPEN);
      if (open.some((p) => PeerRegistry.isProfilePeer(p, rule.profile))) return [];
      return open.filter((p) => this.pendingLookups.has(p.instanceId) && p.browser.toLowerCase() === rule.profile.family);
    }
    const q = PeerRegistry.parseSelector(selector.trim().toLowerCase());
    return this.all().filter(
      (p) => this.pendingLookups.has(p.instanceId)
        && p.ws?.readyState === WebSocket.OPEN
        && !PeerRegistry.nameMatches(p, selector)
        && (q.brand === null || q.brand === p.browser.toLowerCase()),
    );
  }

  hasPendingLookups(): boolean {
    return this.pendingLookups.size > 0;
  }

  matchesFilter(p: Peer, filter: string | null, rule: InstalledRule = this.resolveInstalled(filter)): boolean {
    if (!filter || filter === BIND_ALL) return true;
    if (rule.kind === 'many' || rule.kind === 'incomplete') return false;
    if (rule.kind === 'one') return PeerRegistry.isProfilePeer(p, rule.profile);
    return PeerRegistry.nameMatches(p, filter);
  }

  /**
   * A bound peer reconnected: may it resume under the current filter? Null
   * when yes; otherwise the selection that now applies (a second installed
   * match appeared, the inventory became unreadable, or the peer no longer
   * is the one the filter names). Inventory read fresh.
   */
  recheckResume(p: Peer, filter: string | null, port: number): BridgeSelection | null {
    if (!filter || filter === BIND_ALL) return null;
    const rule = this.resolveInstalled(filter);
    if (this.matchesFilter(p, filter, rule)) return null;
    const instances = this.decide(filter, port).selection.instances;
    if (rule.kind === 'many') {
      return { state: 'ambiguous', code: 'BRIDGE_AMBIGUOUS', message: PeerRegistry.installedAmbiguity(filter, rule), filter, instances };
    }
    if (rule.kind === 'incomplete') {
      return { state: 'no-candidate', code: 'BRIDGE_PROFILES_INCOMPLETE', message: rule.message, filter, instances };
    }
    const message = `BRIDGE_NO_CANDIDATE: ${this.describePeer(p)} reconnected but no longer matches --browser ${filter}${rule.kind === 'one' ? ` (installed profile ${PeerRegistry.describeInstalled(rule.profile)})` : ''}; unbound`;
    return { state: 'no-candidate', code: 'BRIDGE_NO_CANDIDATE', message, filter, instances };
  }

  /**
   * Close the selection: pick exactly one matching connected instance, or
   * record why not. Never takes [0] of several (target-verification rule):
   * more than one candidate refuses and lists them. Pure — no timers, no
   * logging; `winners` holds the single winner, or is empty. Under the
   * BIND_ALL filter every connected instance wins.
   */
  decide(filter: string | null, port: number): { selection: BridgeSelection; winners: Peer[] } {
    const seen = this.all();
    // One inventory read per decision: every check below sees the same disk.
    const rule = this.resolveInstalled(filter);
    const pending = this.pendingFor(filter, rule);
    const instances: BridgeCandidate[] = seen.map((p) => ({
      instanceId: p.instanceId,
      browser: p.browser,
      label: p.label,
      profile: p.profile,
      suggest: this.suggestFor(p) ?? '',
      port,
      connected: p.ws?.readyState === WebSocket.OPEN,
      matches: this.matchesFilter(p, filter, rule),
    }));
    const candidates = seen.filter((p) => p.ws?.readyState === WebSocket.OPEN && this.matchesFilter(p, filter, rule));
    const list = instances.map((i) => `${i.browser || '?'} · ${i.profile || i.label || '-'} · ${i.instanceId} · :${i.port}`).join('; ');
    if (rule.kind === 'many') {
      // Several installed profiles carry this name: refuse now, however many
      // of them happen to be connected yet.
      const message = PeerRegistry.installedAmbiguity(filter!, rule);
      return {
        selection: { state: 'ambiguous', code: 'BRIDGE_AMBIGUOUS', message, filter, instances },
        winners: [],
      };
    }
    if (rule.kind === 'incomplete') {
      return {
        selection: { state: 'no-candidate', code: 'BRIDGE_PROFILES_INCOMPLETE', message: rule.message, filter, instances },
        winners: [],
      };
    }
    // `all` asked for every candidate by name, so several is the answer, not
    // an ambiguity. Zero still refuses below.
    if (pending.length > 0) {
      const message = `BRIDGE_NO_CANDIDATE: profile lookup pending for ${pending.map((p) => this.describePeer(p)).join(', ')}, retry (--browser ${filter}; seen: ${list || 'none'})`;
      return {
        selection: { state: 'no-candidate', code: 'BRIDGE_NO_CANDIDATE', message, filter, instances },
        winners: [],
      };
    }
    if (candidates.length === 1 || (filter === BIND_ALL && candidates.length > 1)) {
      return { selection: { state: 'bound', filter, instances }, winners: candidates };
    }
    if (candidates.length === 0) {
      const message = rule.kind === 'one'
        ? this.notConnectedMessage(rule.profile, filter!, list)
        : filter
        ? `BRIDGE_NO_CANDIDATE: no connected browser matches --browser ${filter} (seen: ${list || 'none'})`
        : `BRIDGE_NO_CANDIDATE: no connected browser (seen: ${list || 'none'})`;
      return {
        selection: { state: 'no-candidate', code: 'BRIDGE_NO_CANDIDATE', message, filter, instances },
        winners: [],
      };
    }
    const forms = candidates.map((p) => this.suggestFor(p));
    const picks = forms.filter((f): f is string => f !== null).map((f) => `--browser ${/\s/.test(f) ? `"${f}"` : f}`);
    const pickHow = picks.length === 0
      ? 'no unique selector: set a popup label in one browser'
      : picks.length < forms.length
        ? `${picks.join(' | ')}; the others have no unique selector, set a popup label in one browser`
        : `pick one with ${picks.join(' | ')}`;
    const why = filter
      ? `${candidates.length} browsers match --browser ${filter}; ${pickHow}`
      : `${candidates.length} browsers connected and no --browser to pick one`;
    const message = `BRIDGE_AMBIGUOUS: ${why} (${list}). Nothing is bound until \`ghax bridge use <id|browser|label>\``;
    return {
      selection: { state: 'ambiguous', code: 'BRIDGE_AMBIGUOUS', message, filter, instances },
      winners: [],
    };
  }

  /**
   * Every peer a selector names: instanceId prefix, browser brand, label, or
   * the tab-id alias. Callers decide what 0 or >1 means.
   */
  match(selector: string): Peer[] {
    const want = selector.trim().toLowerCase();
    return this.all().filter(
      (p) => p.instanceId.toLowerCase().startsWith(want)
        || PeerRegistry.nameMatches(p, want)
        // The tab-id prefix, so a refusal's `ghax bridge use <alias>` works.
        || this.aliasOf(p.instanceId) === want,
    );
  }

  /** Snapshot of every known instance — backs `ghax bridge instances`. */
  instances(): BridgeInstance[] {
    return this.all().map((p) => ({
      instanceId: p.instanceId,
      browser: p.browser,
      label: p.label,
      profile: p.profile,
      profileSource: p.profileSource,
      alias: this.aliasOf(p.instanceId),
      brandVersion: p.brandVersion,
      version: p.version,
      gitSha: p.gitSha,
      buildDate: p.buildDate,
      transport: p.transport,
      role: p.role,
      connected: p.ws?.readyState === WebSocket.OPEN,
      controlledTabId: p.controlledTabId,
      lastHelloAt: p.lastHelloAt,
      helloCount: p.helloCount,
      replacedCount: p.replacedCount,
    }));
  }

  /**
   * Tab-id alias for an instance (see src/tab-identity.ts). Recomputed on
   * every call against all known peers, so a second browser with the same
   * profile name pushes both onto the `<name>-<short6>` form.
   */
  aliasOf(instanceId: string): string {
    const self = this.peers.get(instanceId);
    if (!self) return mintAliases([{ instanceId, browser: '', profile: '' }]).get(instanceId)!;
    if (self.pinnedAlias && (self.ws !== null || !this.aliasTaken(self))) return self.pinnedAlias;
    // Only live peers can clash: a gone one is not in the tab listings, and
    // counting it would flip a live alias when it reconnects.
    const pinned = new Map<string, string>();
    const all = [self];
    for (const p of this.peers.values()) {
      if (p === self || p.ws === null) continue;
      if (p.pinnedAlias) pinned.set(p.instanceId, p.pinnedAlias);
      all.push(p);
    }
    const alias = mintAliases(
      all.map((p) => ({ instanceId: p.instanceId, browser: p.browser, profile: p.profile })),
      pinned,
    ).get(instanceId)!;
    if (self.ws !== null) self.pinnedAlias = alias;
    return alias;
  }

  /** Another connected peer was given `self`'s alias while `self` was away. */
  private aliasTaken(self: Peer): boolean {
    return [...this.peers.values()].some((p) => p !== self && p.ws !== null && p.pinnedAlias === self.pinnedAlias);
  }

  private trackLookup(instanceId: string, lookup: Promise<ProfileAnswer>): void {
    const done: Promise<void> = lookup
      .then((answer) => this.applyAutoProfile(instanceId, answer), (e) => {
        const peer = this.peers.get(instanceId);
        if (peer) peer.lookupNote = `profile lookup failed: ${(e as Error)?.message ?? e}`;
      })
      .finally(() => { if (this.pendingLookups.get(instanceId) === done) this.pendingLookups.delete(instanceId); });
    this.pendingLookups.set(instanceId, done);
  }

  /**
   * A profile scan finished. A popup label that arrived meanwhile wins. An
   * alias already handed out in a listing stays (ids the agent holds must not
   * flip); one not minted yet is minted from the new name.
   */
  private applyAutoProfile(instanceId: string, answer: ProfileAnswer): void {
    const peer = this.peers.get(instanceId);
    if (!peer) return;
    const raw = PeerRegistry.noteIdentity(peer, answer);
    const full = sanitizeLabel(raw, FULL_NAME_MAX);
    if (!full) return;
    peer.autoFull = full;
    const name = sanitizeLabel(raw);
    if (peer.profileSource === 'label' || peer.profile === name) return;
    peer.profile = name;
    peer.profileSource = 'browser';
  }

  /**
   * Record root/dir (or why they are unknown) from a lookup answer on the
   * peer; returns the name. A bare string answer has a name and no identity.
   */
  private static noteIdentity(peer: Peer, answer: ProfileAnswer): string {
    if (answer && typeof answer === 'object') {
      peer.profileRoot = answer.root;
      peer.profileDir = answer.dir;
      peer.lookupNote = '';
      return answer.name;
    }
    peer.profileRoot = '';
    peer.profileDir = '';
    peer.lookupNote = typeof answer === 'string' && answer
      ? 'profile lookup gave a name without a profile dir'
      : 'profile lookup found no single profile dir holding this instance';
    return typeof answer === 'string' ? answer : '';
  }

  /** Resolves once every profile scan started so far has been applied. Tests. */
  async profileLookupsSettled(): Promise<void> {
    while (this.pendingLookups.size > 0) await Promise.all(this.pendingLookups.values());
  }

  /** browser / profile / alias of one instance, for tab listings. */
  identityOf(instanceId: string): { instanceId: string; browser: string; profile: string; alias: string; nonce: string } | null {
    const p = this.peers.get(instanceId);
    if (!p) return null;
    return { instanceId, browser: p.browser, profile: p.profile, alias: this.aliasOf(instanceId), nonce: p.sessionNonce };
  }

  /**
   * Hello intake: find or create the peer, fold the hello's fields into it and
   * attach the socket. Returns `restarted` so Bridge can emit `peer-restart`.
   * Role/bind decisions are Bridge's.
   */
  upsertFromHello(msg: any, ws: WebSocket): { peer: Peer; restarted: boolean } {
    let instanceId = typeof msg.instanceId === 'string' && msg.instanceId ? msg.instanceId : '';
    const legacy = !instanceId;
    if (legacy) {
      // Pre-v2 extension: no minted identity. Give it a synthetic one so the
      // registry still works, and tell the operator to reload — until every
      // profile is reloaded, legacy clients can still fight each other.
      instanceId = `legacy-${++this.legacySeq}`;
      this.log(
        'bridge: hello without instanceId — reload the ghax bridge extension in edge://extensions (every profile)',
      );
    }
    // Free text from the browser, shown in listings and refusals: cleaned and
    // capped here, once, so nothing downstream has to remember to.
    const browser = typeof msg.browser === 'string' ? sanitizeLabel(msg.browser) : '';
    const label = typeof msg.label === 'string' ? sanitizeLabel(msg.label) : '';
    // `profile` is the tab-identity name for the same popup field; extensions
    // predating it send only `label`, which carries the same value.
    const extensionId = typeof msg.extensionId === 'string' && /^[a-p]{32}$/.test(msg.extensionId) ? msg.extensionId : '';
    const labelledRaw = typeof msg.profile === 'string' ? msg.profile : typeof msg.label === 'string' ? msg.label : '';
    const labelled = sanitizeLabel(labelledRaw);
    const labelledFull = sanitizeLabel(labelledRaw, FULL_NAME_MAX);
    // The browser's own name for the profile, when exactly one profile on disk
    // holds this instance's storage. It stays a selector alongside a popup
    // label; the label only wins the displayed name. Only a cached answer is
    // used here; a scan runs off the hello path.
    let autoFull = '';
    let answer: ProfileAnswer | undefined;
    if (!legacy && extensionId) {
      let found: ProfileAnswer | Promise<ProfileAnswer>;
      try {
        found = this.lookupProfile(instanceId, browser, extensionId);
      } catch (e) {
        found = Promise.reject(e);
      }
      if (found instanceof Promise) this.trackLookup(instanceId, found);
      else answer = found;
    }
    const sessionNonce = typeof msg.sessionNonce === 'string' ? msg.sessionNonce.slice(0, 64) : '';
    const brandVersion = typeof msg.brandVersion === 'string' ? msg.brandVersion : '';
    const version = typeof msg.version === 'string' ? msg.version : '?';
    // Optional — absent on any extension build predating the provenance
    // change. 'unknown' is the same sentinel build-info.ts/build.rs use.
    const gitSha = typeof msg.gitSha === 'string' && msg.gitSha ? msg.gitSha : 'unknown';
    const buildDate = typeof msg.buildDate === 'string' && msg.buildDate ? msg.buildDate : 'unknown';
    const transport = msg.transport === 'native' || msg.transport === 'scan' ? msg.transport : '';

    let peer = this.peers.get(instanceId);
    if (!peer) {
      peer = {
        instanceId, browser, label: '', profile: '', profileSource: 'none', labelledFull: '', autoFull: '', extensionId,
        profileRoot: '', profileDir: '', lookupNote: '', brandVersion, version, gitSha, buildDate, transport,
        ws: null, role: 'parked',
        lastHelloAt: 0, lastFrameAt: Date.now(),
        helloCount: 0, replacedCount: 0, controlledTabId: null,
        sessionNonce, pinnedAlias: null, legacy,
      };
      this.peers.set(instanceId, peer);
    }
    // A new browser session (or an extension that cannot say) behind a known
    // instance: tab numbers from before are void, so anything holding a
    // listing of it must drop it.
    const restarted = peer.helloCount > 0 && (!sessionNonce || peer.sessionNonce !== sessionNonce);
    peer.sessionNonce = sessionNonce;
    if (answer !== undefined) autoFull = sanitizeLabel(PeerRegistry.noteIdentity(peer, answer), FULL_NAME_MAX);
    else if (legacy || !extensionId) {
      peer.lookupNote = legacy ? 'extension predates instance ids' : 'hello carried no extensionId (reload the extension)';
    }
    if (autoFull) peer.autoFull = autoFull;
    // The alias is the prefix of every tab id the agent holds. It changes only
    // when those ids are void anyway (new browser session), when someone renamed
    // the profile in the popup, or when another peer got it meanwhile. The
    // browser's own profile name arriving late is no reason: that made a daemon
    // disown the tab it had opened.
    if (restarted || labelledFull !== peer.labelledFull || this.aliasTaken(peer)) peer.pinnedAlias = null;
    // A reconnect replaces the label outright: a cleared one stops matching.
    peer.label = label;
    peer.labelledFull = labelledFull;
    const profile = labelled || sanitizeLabel(peer.autoFull);
    const profileSource: ProfileSource = labelled ? 'label' : profile ? 'browser' : 'none';
    if (peer.ws && peer.ws !== ws) {
      // Same instance, new socket — its old one is stale (respawn raced the
      // close). Drop the old quietly; this is NOT a rival.
      peer.replacedCount++;
      const old = peer.ws;
      this.socketPeer.delete(old);
      try { old.close(); } catch { /* ignore */ }
    }
    peer.ws = ws;
    peer.browser = browser || peer.browser;
    peer.profile = profile;
    peer.profileSource = profileSource;
    peer.extensionId = extensionId || peer.extensionId;
    peer.brandVersion = brandVersion || peer.brandVersion;
    peer.version = version;
    peer.gitSha = gitSha;
    peer.buildDate = buildDate;
    peer.transport = transport;
    peer.helloCount++;
    peer.lastHelloAt = Date.now();
    peer.lastFrameAt = Date.now();
    peer.controlledTabId = typeof msg.controlledTabId === 'number' ? msg.controlledTabId : null;
    this.socketPeer.set(ws, peer);
    return { peer, restarted };
  }
}

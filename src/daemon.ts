/**
 * ghax daemon — persistent Node http server.
 *
 * Owns:
 *   - Playwright Browser (connected via chromium.connectOverCDP) — OR, in
 *     bridge mode (see below), a Bridge relaying CDP commands through an
 *     MV3 extension's chrome.debugger API instead.
 *   - Raw CDP pool for service workers / sidepanels / browser-level
 *   - Active tab pointer + last-snapshot ref map
 *   - Circular buffers for console + network
 *
 * Lifecycle:
 *   - Started by `ghax attach` with env:
 *       GHAX_STATE_FILE, GHAX_CDP_HTTP_URL, GHAX_CDP_BROWSER_URL,
 *       GHAX_BROWSER_KIND
 *   - Writes daemon pid + port to the state file on boot
 *   - Auto-shuts after IDLE_MS with no requests
 *   - Exits on SIGINT/SIGTERM cleanly
 *
 * HTTP surface:
 *   GET  /health         → quick liveness probe
 *   POST /rpc            → { cmd, args?, opts? } → { ok, data } | { ok:false, error }
 *   GET  /bridge-status   → bridge mode only: { connected, extensionInfo? }
 *   POST /shutdown        → exits
 *
 * Single-user localhost daemon, bound to 127.0.0.1. No auth in v0.1.
 *
 * ── Bridge mode (experimental, `ghax attach --extension`) ──────────────
 *
 * Since Edge 150 / Chrome 136, `--remote-debugging-port` is silently
 * ignored on the browser's default profile, so `chromium.connectOverCDP`
 * can no longer reach the user's real, already-logged-in session — only a
 * scratch profile ghax launches itself. When `GHAX_BRIDGE=1` is set, this
 * daemon skips `connectOverCDP` entirely and instead starts a `Bridge`
 * (see bridge.ts) — a small WebSocket server an MV3 extension connects to,
 * relaying CDP commands via `chrome.debugger` (which the socket
 * restriction does not affect). Page operations use raw CDP and browser
 * tab/window operations use the extension's adjacent control channel.
 */

import { chromium, type Browser, type BrowserContext, type Page, type Locator, type CDPSession } from 'playwright';
import { pickActivePage, waitForTargetPage } from './target-match';
import { readManifest } from './ext-manifest';
import { within } from './time-limit';
import { CdpPool, type CdpTarget, type CdpTargetInfo } from './cdp-client';
import { resolveConfig, type DaemonState, writeState, readState, registerDaemon, unregisterDaemon, readDaemonRegistry } from './config';
import { CircularBuffer, parseStack, type ConsoleEntry, type NetworkEntry } from './buffers';
import {
  newPeerPageState, peerState, capBody, CAPTURABLE_CONTENT_TYPE_RE, pickMainFrameContext, wireBridgePageEvents, type PeerPageState,
} from './bridge-page-state';
import { SourceMapCache, resolveStack } from './source-maps';
import { BUILD_INFO } from './build-info';
import { daemonCdpStats, diffStats, traceSend } from './cdp-stats';
import { actionability } from './actionability';
import { applyGrep, applySnapshotBudget, budgetFromOpts, grepFromOpts, type BudgetedText } from './snapshot-budget';
import { RefRegistry, docIdOfMarker, parseRef, REF_RE } from './ref-registry';
import { ambiguousTarget, markDelivered, retryOf, staleRef, withDispatchScope, withRetry } from './errors';
import { parseExpect, runExpect, type ExpectProbes, type VisState } from './expect';
import { registerFindEl, VERBS as FIND_EL_VERBS } from './find-el';
import type { RefEntry } from './snapshot';
import { snapshot as takeSnapshot, MODAL_SEL } from './snapshot';
import {
  Bridge,
  BridgeInterrupted,
  BridgeTypedError,
  notActionableError,
  bridgeBox,
  bridgeGuard,
  bridgeReleaseHandle,
  bridgeResolveHandle,
  bridgeCallOn,
  bridgeEvaluate,
  bridgeGoto,
  bridgeResolveSelector,
  bridgeSnapshot,
  bridgeText,
  bridgeRefStillMatches,
  isStaleContextError,
  type BridgeConn,
  type BridgeEvent,
  type ControlAck,
  type ControlledReason,
  type BridgeRef,
  type BridgeTab,
  type ControlTarget,
} from './bridge';
import { recordableStep } from './record-filter';
import { INPUT_RETRY_SAFE, INPUT_VERBS, bridgeInputIO, bridgeTargetPoint, clickAt, parseClickOpts, registerInput, type InputOn, type InputSend } from './input';
import { captureBridgeScreenshot, registerScreenshot } from './screenshot';
import { WINDOW_VERBS, registerWindow } from './window';
import { answerQueries, renderFetch, truncateBytes } from './fetch-rank';
import { pageMarkdownExpression } from './fetch-page';
import { AuthExportError, exportAuth, LOCAL_STORAGE_EXPR, originOf, parseLocalStorage, type AuthSource } from './auth-export';
import { CookieDeleteError, deleteCookie, fromCdpCookie, listCookies, type Cookie, type CookieBackend } from './cookies';
import * as fs from 'fs';
import { AsyncLocalStorage } from 'async_hooks';
import * as http from 'http';
import type { BridgeInstance } from './bridge-peers';
import * as path from 'path';
import { fileURLToPath } from 'url';
import * as os from 'os';
import * as crypto from 'crypto';
import type { AddressInfo } from 'net';
import {
  aliasOfId, bridgeRowsToIdentities, composeTabId, describeTab, displayBrand, resolveTabSelector, NO_PROFILE,
  cwdLabel, sanitizeLabel, withWindowOrdinals, type TabIdentity, type TabOwner,
} from './tab-identity';

/**
 * This agent's name (`ghax attach --name`, which the CLI passes as GHAX_AGENT),
 * shown as the owner of its tabs in other agents' `ghax tabs`. Null when unset.
 */
const AGENT_NAME: string | null = sanitizeLabel(process.env.GHAX_AGENT ?? '') || null;

const IDLE_MS = 30 * 60 * 1000;
const BUFFER_CAP = 5000;

interface RecordedStep {
  cmd: string;
  args: unknown[];
  opts: Record<string, unknown>;
  at: number;
  note?: string;
}

interface Recording {
  name: string;
  startedAt: number;
  steps: RecordedStep[];
}

interface SwLogSubscription {
  targetId: string;
  buf: CircularBuffer<ConsoleEntry>;
}

type StreamListener = (entry: unknown) => void;

// A tracked file download. Populated from browser-level CDP
// `Browser.downloadWillBegin` / `Browser.downloadProgress` events.
interface DownloadEntry {
  guid: string;
  url: string;
  suggestedFilename: string;
  // Where the file is expected to land — downloadsDir + the final on-disk
  // name (which may differ from suggestedFilename if Chromium de-duped it
  // to `name (1).ext`). Resolved best-effort when the download completes.
  finalPath: string | null;
  state: 'inProgress' | 'completed' | 'canceled';
  totalBytes: number | null;
  receivedBytes: number | null;
  startedAt: number;
  updatedAt: number;
}

interface Ctx {
  // `null` in bridge mode (see the module doc comment above) — there is no
  // Playwright Browser/BrowserContext when the daemon is relaying CDP
  // through the extension instead of `connectOverCDP`.
  browser: Browser | null;
  context: BrowserContext | null;
  cdpHttpUrl: string;
  cdpBrowserUrl: string;
  browserKind: string;
  // Bridge-mode fields — see bridge.ts and the module doc comment above.
  bridgeMode: boolean;
  bridge: Bridge | null;
  pool: CdpPool;
  consoleBuf: CircularBuffer<ConsoleEntry>;
  networkBuf: CircularBuffer<NetworkEntry>;
  sourceMapCache: SourceMapCache;
  captureBodiesRe: RegExp | null;  // null = don't capture; set = capture URLs matching
  // Bridge: `<alias>:<chromeTabId>` (src/tab-identity.ts); CDP: target id.
  activePageId: string | null;
  // Tab ids this daemon opened with new-tab/new-window: the only tabs
  // `close-tab` closes without --force (anything else is the user's).
  openedTabs: Set<string>;
  // True once the active tab was closed (`close-tab`, the user, the page),
  // until a verb picks another: activePage() never substitutes another tab.
  activeTabClosed: boolean;
  // The rows the last `ghax tabs` printed, unfiltered — what `#n` refers to.
  lastTabListing: TabIdentity[] | null;
  refs: Map<string, RefEntry>;
  bridgeRefs: Map<string, BridgeRef>;
  // Daemon-wide ref numbering for both transports: stable per element,
  // never reused, and remembers which document minted each ref.
  refRegistry: RefRegistry;
  // Page freshness marker (`docId|mutations|href`) read just BEFORE the last
  // snapshot. `batch` compares it to decide whether a ref step needs a
  // re-snapshot. Null whenever the ref map is cleared.
  lastSnapshotMarker: string | null;
  // Scope (`s<N>`) and document id of the last snapshot: what a bare `@e8`
  // means and what a qualified `@s3:e8` must name. Null after the ref map is
  // cleared (tab switch, navigation on the bridge).
  snapshotScope: string | null;
  snapshotDocId: string | null;
  // Why a scope stopped being current (`tab switched`, `navigated`), so a
  // STALE_REF can say so. Small and bounded.
  goneScopes: Map<string, string>;
  // Per bound browser: main frame, execution contexts, load timing and
  // in-flight requests (plan 12, brief B). Keyed by instanceId; readers use
  // the verb's pinned peer's via verbPeerState(). See bridge-page-state.ts.
  bridgePeers: Map<string, PeerPageState>;
  instrumented: WeakSet<Page>;
  startedAt: number;
  stateDir: string;
  recording: Recording | null;
  swLogs: Map<string, SwLogSubscription>;
  consoleListeners: Set<StreamListener>;
  networkListeners: Set<StreamListener>;
  swLogListeners: Map<string, Set<StreamListener>>;
  // ── Download tracking ──────────────────────────────────────────
  // Directory downloads land in (the user's real ~/Downloads by default,
  // overridable via `ghax attach --downloads-dir`).
  downloadsDir: string;
  // True when `ghax attach --downloads-dir` set GHAX_DOWNLOADS_DIR. Only then
  // does the daemon override the browser's own download location.
  downloadsDirExplicit: boolean;
  downloads: CircularBuffer<DownloadEntry>;
  // Long-lived browser-level CDP session we own: sets download behaviour
  // once at attach and receives the download events for `ghax downloads`.
  browserSession: CDPSession | null;
}

type Handler = (ctx: Ctx, args: unknown[], opts: Record<string, unknown>) => Promise<unknown>;

const handlers = new Map<string, Handler>();

// The bridge is page-scoped and intentionally does not emulate a browser
// debugging endpoint. Keep one explicit allow-list so any command that still
// depends on Playwright, /json/list, or browser-level CDP fails with a useful
// message instead of leaking a cryptic URL/parser error from those paths.
const BRIDGE_SUPPORTED_COMMANDS = new Set([
  'status', 'tabs', 'tab', 'find', 'newWindow', 'newTab', 'closeTab', 'fetch',
  'goto', 'back', 'forward', 'reload', 'eval', 'text', 'html',
  'screenshot', 'snapshot', 'box', 'click', 'fill', 'press', 'type', 'upload',
  'console', 'network', 'wait', 'bridge.control', 'bridge.instances', 'bridge.use', 'bridge.reload',
  'bridge.stats',
  'cookies', 'cookies.delete', 'storage', 'auth.export',
  'batch', 'expect', 'record.start', 'record.stop', 'record.status',
  'gesture.scroll', 'gesture.key',
  'accessibility', 'a11y',
  ...INPUT_VERBS,
  ...FIND_EL_VERBS,
  ...WINDOW_VERBS,
]);

/**
 * Verbs whose ENTIRE operation can be re-run after a bridge reconnect.
 *
 * Retry is classified per *operation*, never per CDP command: a verb like
 * `snapshot` enables domains, resolves a root, reads the AX tree, then
 * registers cursor refs page-side (see bridgeSnapshot in bridge.ts).
 * Resuming from an interrupted middle command could splice two documents or
 * two ref generations together. Restarting the whole thing against a freshly
 * re-attached tab is safe; resuming a fragment is not.
 *
 * Everything absent from this set is NOT auto-replayed — see the failure
 * message in `register` below. That includes the obvious mutators (click,
 * fill, press, type, eval, newWindow, batch) and three less obvious ones:
 *   - `box` scrolls before measuring, which can trigger lazy-loading.
 *   - `goto`/`reload` re-run page lifecycle and can re-submit interstitials.
 *   - `back`/`forward` re-read currentIndex, so a naive replay can step TWO
 *     entries; correct handling is reconciliation against
 *     Page.getNavigationHistory, which the conservative "report unknown"
 *     path below is the honest subset of.
 * Console/network need no replay at all — they read daemon-local buffers.
 */
const BRIDGE_RETRY_SAFE = new Set([
  'status', 'tabs', 'find', 'text', 'html', 'screenshot', 'snapshot', 'wait', 'cookies',
  ...INPUT_RETRY_SAFE,
  ...FIND_EL_VERBS,
]);

/**
 * The bound peer one bridge verb runs against, captured when the verb starts
 * (plan 12 review, finding 1). Every CDP and control call the verb makes goes
 * through `verbBridge(ctx)`, pinned to it, so a concurrent `tab` / `bridge
 * use` moving the active peer can't split one verb across two browsers. A
 * verb that itself switches peers re-pins in switchActivePeer. Each `batch`
 * step is a verb of its own and captures afresh.
 */
const verbPeer = new AsyncLocalStorage<{ peer: string | null; inherit?: boolean }>();

/**
 * What a BORROWED call (`opts.borrowed`, set by a CLI that found this daemon
 * through discovery from another directory) may run: reads only. Mirrors
 * borrow_allowed in crates/cli/src/dispatch.rs.
 */
const BORROW_ALLOWED_CMDS = new Set(['status', 'tabs', 'bridge.instances', 'console', 'network']);
/** Options that write a file or change daemon state. Mirrors BORROW_DENIED_FLAGS in dispatch.rs. */
const BORROW_DENIED_OPTS = ['har', 'source-maps', 'clear', 'export'];

function assertBorrowAllowed(cmd: string, opts: Record<string, unknown>): void {
  const bad = BORROW_ALLOWED_CMDS.has(cmd)
    ? BORROW_DENIED_OPTS.find((k) => opts[k] !== undefined && opts[k] !== false)
    : null;
  if (!BORROW_ALLOWED_CMDS.has(cmd) || bad) {
    throw new DaemonError(
      `${cmd}${bad ? ` --${bad}` : ''}: refused on a borrowed daemon (read-only). Run 'ghax attach' in your own directory, or set GHAX_STATE_FILE to drive this one on purpose.`,
      1,
    );
  }
}

function register(name: string, fn: Handler) {
  handlers.set(name, async (ctx, args, opts) => {
    if (ctx.bridgeMode && !BRIDGE_SUPPORTED_COMMANDS.has(name)) {
      throw new Error(`${name}: not supported over the extension bridge yet`);
    }
    if (!ctx.bridgeMode) return fn(ctx, args, opts);
    // A batch step pins once (freshness check, auto-snapshot and the handler
    // all share it): `inherit` hands that pin to the handler.
    const outer = verbPeer.getStore();
    const peer = outer?.inherit ? outer.peer : ctx.bridge?.boundInstanceId ?? null;
    return verbPeer.run({ peer }, () => runBridgeVerb(ctx, name, fn, args, opts));
  });
}

async function runBridgeVerb(ctx: Ctx, name: string, fn: Handler, args: unknown[], opts: Record<string, unknown>): Promise<unknown> {
  try {
    return await fn(ctx, args, opts);
  } catch (err) {
    // The bound extension dropped mid-operation. Only the verb layer knows
    // whether re-running is safe, which is exactly why this lives here and
    // not in Bridge.send().
    if (err instanceof BridgeInterrupted) {
      if (BRIDGE_RETRY_SAFE.has(name)) {
        // Only on the browser the command was in flight on, and only while
        // it is still the active one — never a replay on whatever `use`
        // switched to in the meantime.
        await requireBridge(ctx).waitForResumeOf(err, name);
        // Whole-operation replay against the re-attached tab.
        return await fn(ctx, args, opts);
      }
      const e = new Error(
        `${name}: the bridge connection dropped mid-command — the action MAY have landed. ` +
        `Run \`ghax snapshot\` to check the page state before retrying.`,
      );
      (e as any).code = 'BRIDGE_OUTCOME_UNKNOWN';
      (e as any).hint = 'Verify the page with `ghax snapshot`; ghax will not replay an action that may have mutated the page.';
      throw e;
    }
    // Already typed (stale ref, not actionable): its code and hint are the
    // specific ones, so never let the generic message matchers re-wrap it.
    if (err instanceof BridgeTypedError) throw err;
    // Decorate recognized failures (unattachable tab, no extension) with a
    // code + recovery hint. Unrecognized errors pass through unchanged.
    const wrapped = bridgeError(err, { tab: describeActiveTab(ctx) });
    if (wrapped.code === 'BRIDGE_ERROR') throw err; // nothing to add
    throw wrapped;
  }
}

// ─── Page / target helpers ─────────────────────────────────────

async function allPages(ctx: Ctx): Promise<Page[]> {
  // Bridge mode has no Playwright Browser to enumerate — every non-bridge
  // verb that reaches here (anything but goto/eval/text) will surface as
  // "No tabs open in attached browser" via activePage() below, which is an
  // honest error for a walking-skeleton prototype that only wires 3 verbs.
  if (!ctx.browser) return [];
  // connectOverCDP gives back one default context; pages are spread across
  // the browser contexts returned by browser.contexts().
  const pages: Page[] = [];
  for (const c of ctx.browser.contexts()) {
    for (const p of c.pages()) pages.push(p);
  }
  return pages;
}

// Target IDs are stable for a page's lifetime, but reading them costs a
// full CDPSession open+detach round-trip. Every command that walks tabs
// (activePage, tabs, find, status, tab) used to pay that per page per
// call. Cache it on the Page via a WeakMap so the hot path stays O(1).
const pageTargetIds = new WeakMap<Page, string>();

async function pageTargetId(page: Page): Promise<string | null> {
  const cached = pageTargetIds.get(page);
  if (cached) return cached;
  const read = async (): Promise<string | null> => {
    const session = traceSend(await page.context().newCDPSession(page));
    const info = await session.send('Target.getTargetInfo');
    await session.detach().catch(() => undefined);
    const id = (info as any)?.targetInfo?.targetId ?? null;
    // Cached even when the caller stopped waiting: the next call has it.
    if (id) pageTargetIds.set(page, id);
    return id;
  };
  return within(read(), PAGE_READ_TIMEOUT_MS, 'the page').catch(() => null);
}

/**
 * Limit for the small reads every tab listing makes. Neither Playwright's
 * `title()` nor opening a CDP session on a page has one of its own, and both
 * wait on the page, so one page in an endless loop would hang the listing.
 */
const PAGE_READ_TIMEOUT_MS = 3_000;

/** A page's title, '' when it cannot be read. `onSilent` hears when the page did not answer. */
async function pageTitle(page: Page, onSilent?: () => void): Promise<string> {
  const read = page.title().catch(() => '');
  return within(read, PAGE_READ_TIMEOUT_MS, 'the page').catch(() => {
    onSilent?.();
    return '';
  });
}

/** The browser window a CDP page sits in; null when the browser won't say. */
async function pageWindowId(page: Page): Promise<number | null> {
  const read = async (): Promise<number | null> => {
    const session = traceSend(await page.context().newCDPSession(page));
    const r = await session.send('Browser.getWindowForTarget' as any);
    await session.detach().catch(() => undefined);
    const id = (r as { windowId?: unknown })?.windowId;
    return typeof id === 'number' ? id : null;
  };
  return within(read(), PAGE_READ_TIMEOUT_MS, 'the page').catch(() => null);
}

// Retry once past a navigation-in-flight. Playwright's `page.evaluate`
// throws `Execution context was destroyed` / `Target closed` if the
// active frame navigates mid-call; the pragmatic fix is to wait for
// the next load state and retry once. Matches what a human would do
// manually — `wait --load && eval …`.
function isNavTransient(err: unknown): boolean {
  const msg = String((err as { message?: string } | null)?.message ?? '');
  return /Execution context was destroyed|Target closed|frame was detached|Navigation failed because/i.test(msg);
}

async function evalWithNavRetry(page: Page, js: string, maxWaitMs = 3000): Promise<unknown> {
  try {
    return await page.evaluate(js);
  } catch (err) {
    if (!isNavTransient(err)) throw err;
    await page.waitForLoadState('load', { timeout: maxWaitMs }).catch(() => {});
    return await page.evaluate(js);
  }
}

async function activePage(ctx: Ctx): Promise<Page> {
  const pages = await allPages(ctx);
  if (pages.length === 0) throw new Error('No tabs open in attached browser.');
  if (!ctx.activePageId && ctx.activeTabClosed) throw noActiveTabError();
  const wanted = ctx.activePageId || null;
  const pick = await pickActivePage(pages, wanted, pageTargetId);
  if (pick.kind === 'unknown') {
    const what = wanted === null
      ? "the browser's first tab is not answering and no tab has been chosen yet"
      : 'a tab is not answering, so ghax cannot tell whether the one it was driving is still open';
    throw new DaemonError(`${what}. Pick one with 'ghax tabs' and 'ghax tab <#n>', or open one with 'ghax new-tab <url>'.`, 4);
  }
  if (pick.kind === 'gone') {
    // Closed by the user, the page or another agent. A verb that ran at the
    // same time may already have picked another tab: leave that choice alone.
    if (ctx.activePageId === wanted) {
      setActiveTab(ctx, null);
      ctx.activeTabClosed = true;
    }
    throw new DaemonError("the tab ghax was driving is closed. Pick one with 'ghax tabs' and 'ghax tab <#n>', or open one with 'ghax new-tab <url>'.", 4);
  }
  if (wanted === null) {
    // A tab chosen (or chosen and closed) while the first tab's id was being
    // read wins over this default.
    if (ctx.activePageId || ctx.activeTabClosed) return activePage(ctx);
    setActiveTab(ctx, pick.id);
  }
  await instrumentPage(ctx, pick.page);
  return pick.page;
}

// Cap concurrent body reads so a traffic burst doesn't blow memory —
// each pending read buffers the full response before we truncate, and
// large images/video matched by an overly-broad glob would pile up. 8
// is plenty for interactive API debug; bursts past this queue.
const BODY_CAP_CONCURRENCY = 8;
let bodyInflight = 0;
const bodyQueue: Array<() => void> = [];

function acquireBodySlot(): Promise<() => void> {
  return new Promise((resolve) => {
    const release = () => {
      bodyInflight--;
      const next = bodyQueue.shift();
      if (next) next();
    };
    const start = () => {
      bodyInflight++;
      resolve(release);
    };
    if (bodyInflight < BODY_CAP_CONCURRENCY) start();
    else bodyQueue.push(start);
  });
}

/**
 * Fire-and-forget body capture. Called from the sync `response` handler;
 * returns immediately. The body lands on the entry whenever Playwright
 * finishes reading it. Bodies beyond BODY_CAP_BYTES truncate with a
 * marker. A small semaphore limits concurrent reads so we don't buffer
 * hundreds of large responses in RAM during a traffic spike.
 */
function captureBodyAsync(entry: NetworkEntry, resp: import('playwright').Response): void {
  // Genuine fire-and-forget: the caller is a sync event handler. acquireBodySlot
  // only ever resolves, and the inner chain below swallows read failures itself.
  void acquireBodySlot().then((release) => {
    resp
      .text()
      .then((body) => {
        const { text, truncated } = capBody(body);
        entry.responseBody = text;
        if (truncated) entry.responseBodyTruncated = true;
      })
      .catch(() => {
        // Response body may be unavailable (opaque CORS, navigation frame
        // already gone, etc.). Leave the field undefined; not an error.
      })
      .finally(release);
  });
}

/**
 * Convert a simple glob (just `*` wildcards) to an anchored RegExp.
 * Matches full strings; `*` expands to `.*`. No support for `**`
 * (would be identical to `*` under this semantics anyway) or `?`.
 */
// Parse the `since` opt shared by console + network. Accepts positive
// epoch-ms integers. Non-finite, negative, or zero → no filter. Rejects
// NaN explicitly so `--since=garbage` doesn't silently return an empty
// result set (was: Number("garbage") → NaN, every `ts >= NaN` is false).
function parseSinceOpt(raw: unknown): number {
  if (raw === undefined || raw === null) return 0;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Bad --since "${String(raw)}". Expected an epoch-ms integer.`);
  }
  if (n < 0) {
    throw new Error(`Bad --since "${String(raw)}". Expected a non-negative epoch-ms integer.`);
  }
  return n;
}

function globToRegExp(pattern: string): RegExp {
  if (pattern === '*' || pattern === '') return /.*/;
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp('^' + escaped + '$');
}

async function instrumentPage(ctx: Ctx, page: Page): Promise<void> {
  if (ctx.instrumented.has(page)) return;
  ctx.instrumented.add(page);
  // A driven tab is usually a background one (`new-tab`, `tab` without
  // --focus). Chromium stops rendering hidden tabs, so rAF never fires and
  // input waits for a frame that never comes. Focus emulation marks the page
  // visible and focused for as long as this session lives, without raising
  // anything. Kept attached on purpose: detaching ends the emulation. NOT
  // redundant with Playwright's own focus emulation: crPage skips it on the
  // default context when connectOverCDP got `noDefaults: true`
  // (`skipDefaultOverrides`, playwright-core coreBundle.js ~37634), which is
  // how this daemon attaches. The session ends with the page.
  void page.context().newCDPSession(page)
    .then((session) => session.send('Emulation.setFocusEmulationEnabled', { enabled: true }))
    .catch(() => undefined);

  page.on('console', (msg) => {
    const entry: ConsoleEntry = {
      timestamp: Date.now(),
      level: (msg.type() as ConsoleEntry['level']) ?? 'log',
      text: msg.text(),
      url: page.url(),
      source: 'tab',
    };
    ctx.consoleBuf.push(entry);
    for (const l of ctx.consoleListeners) l(entry);
  });
  page.on('pageerror', (err) => {
    const stack = parseStack(err.stack);
    const entry: ConsoleEntry = {
      timestamp: Date.now(),
      level: 'error',
      text: `[pageerror] ${err.message}`,
      url: page.url(),
      source: 'tab',
      ...(stack.length > 0 ? { stack } : {}),
    };
    ctx.consoleBuf.push(entry);
    for (const l of ctx.consoleListeners) l(entry);
  });
  page.on('request', (req) => {
    const entry: NetworkEntry = {
      timestamp: Date.now(),
      method: req.method(),
      url: req.url(),
      resourceType: req.resourceType(),
      requestHeaders: req.headers(),
    };

    // Request-body capture rides the same --capture-bodies gate as
    // response bodies (no separate flag — see FEAT-1 in the 2026-04-30
    // Datto RMM field report). Playwright buffers postData() synchronously
    // as part of request interception, so this is a cheap read, not a
    // network round-trip. Only bodies of mutating methods with a
    // JSON/text-ish content-type are captured; GET/HEAD never carry a
    // body worth recording.
    if (
      ctx.captureBodiesRe &&
      ctx.captureBodiesRe.test(entry.url) &&
      /^(POST|PUT|PATCH)$/i.test(entry.method)
    ) {
      const ct = (req.headers()['content-type'] ?? '').toLowerCase();
      if (CAPTURABLE_CONTENT_TYPE_RE.test(ct)) {
        try {
          const body = req.postData();
          if (body !== null && body !== undefined) {
            const { text, truncated } = capBody(body);
            entry.requestBody = text;
            if (truncated) entry.requestBodyTruncated = true;
          }
        } catch {
          // postData() can throw for a handful of request shapes (e.g.
          // some data: URI navigations); not fatal, just skip capture.
        }
      }
    }

    ctx.networkBuf.push(entry);
    for (const l of ctx.networkListeners) l(entry);
  });
  page.on('response', (resp) => {
    // Stamp status + response headers + arrival time onto the most recent
    // matching request entry. Duration is (responseAt - timestamp).
    const respUrl = resp.url();
    const e = ctx.networkBuf.findMostRecent((x) => x.url === respUrl && x.status === undefined);
    if (!e) return;
    e.status = resp.status();
    e.statusText = resp.statusText();
    e.responseHeaders = resp.headers();
    e.responseAt = Date.now();
    e.duration = e.responseAt - e.timestamp;

    if (ctx.captureBodiesRe && ctx.captureBodiesRe.test(respUrl)) {
      const ct = (resp.headers()['content-type'] ?? '').toLowerCase();
      if (CAPTURABLE_CONTENT_TYPE_RE.test(ct)) {
        captureBodyAsync(e, resp);
      }
    }
  });
}

function wireBridgeEvents(ctx: Ctx): void {
  const bridge = requireBridge(ctx);
  wireBridgePageEvents(bridge, ctx, {
    tabIdOf: (instanceId, chromeTabId) => bridgeTabId(ctx, chromeTabId, instanceId),
    // A main-frame navigation kills every @ref: backend node ids belong to
    // the old document.
    onActiveMainFrameNavigated: () => clearSnapshotRefs(ctx, 'the tab navigated'),
  });
}

/**
 * The main frame's live default execution context, or null if we don't know
 * one yet. Waits briefly mid-navigation rather than failing: bookkeeping
 * lagging by a few ms must never turn a valid read into an error.
 */
async function mainFrameContextId(ctx: Ctx, waitMs = 2000, conn: BridgeConn = verbBridge(ctx)): Promise<string | null> {
  const pick = (): string | null => pickMainFrameContext(verbPeerState(ctx, conn));
  const immediate = pick();
  if (immediate) return immediate;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    const found = pick();
    if (found) return found;
  }
  return null;
}

/**
 * Clear the tracked contexts and have Runtime re-announce every live one.
 * Runtime.enable also replays stored console/exception events; the page state
 * drops those (timestamp <= cutoff) so they are not recorded twice.
 */
async function reannounceRuntime(ctx: Ctx, bridge: BridgeConn): Promise<void> {
  const st = verbPeerState(ctx, bridge);
  st.contexts.clear();
  st.replayCutoff = Date.now();
  try {
    await bridge.send('Runtime.disable').catch(() => undefined);
    await bridge.send('Runtime.enable').catch(() => undefined);
  } finally {
    st.replayCutoff = null;
  }
}

/**
 * `Runtime.evaluate` pinned to the main frame's live context, with one
 * self-heal retry if the pin went stale between resolve and dispatch.
 *
 * The retry is safe regardless of the calling verb's retry class: a stale
 * context means the expression provably never ran.
 */
async function bridgeEval(ctx: Ctx, expression: string, timeoutMs?: number): Promise<unknown> {
  const bridge = verbBridge(ctx);
  const uniqueContextId = await mainFrameContextId(ctx, 300, bridge);
  try {
    return await bridgeEvaluate(bridge, expression, { uniqueContextId, timeoutMs });
  } catch (err) {
    if (!isStaleContextError(err)) throw err;
    // Re-announce every context, wait for the new main-frame default, retry.
    await reannounceRuntime(ctx, bridge);
    const fresh = await mainFrameContextId(ctx, 2000, bridge);
    return await bridgeEvaluate(bridge, expression, { uniqueContextId: fresh, timeoutMs });
  }
}

// ─── DOM stability (plan §2.6) ─────────────────────────────────
//
// The problem this solves: on an SPA, `text`/`eval`/`snapshot` frequently
// return only the nav shell because the read raced hydration. There was no
// way to say "wait until the page stops changing".
//
// Implementation is ONE `Runtime.evaluate` with `awaitPromise:true` that
// installs an in-page MutationObserver and resolves when quiet or at
// deadline — not a poll loop (10-30x the round-trips, coarser resolution,
// and it can interleave with navigation mid-poll).
//
// "Significant" mutation = childList + characterData, plus the aria-busy and
// hidden attributes. General attribute churn is deliberately ignored:
// spinners and class-toggling animations mutate attributes forever, and a
// page with a spinning CSS loader is still readable. A text-only content
// swap, by contrast, is exactly the hydration we're waiting for.
//
// Never throws on timeout — an infinite-churn page (ticker, ads, live chat)
// gets a truthful {stable:false} so the caller can proceed, not a hang.
interface StabilityResult {
  stable: boolean;
  reason: string;
  elapsedMs: number;
  quietMs: number;
  nodes: number;
  textLength: number;
  busy: number;
}

function stabilityExpression(opts: { quietMs: number; timeoutMs: number; minNodes: number; selector: string | null }): string {
  return `(() => new Promise((resolve) => {
    const QUIET = ${opts.quietMs}, DEADLINE = ${opts.timeoutMs}, MIN_NODES = ${opts.minNodes};
    const SELECTOR = ${opts.selector === null ? 'null' : JSON.stringify(opts.selector)};
    const started = Date.now();
    let lastMutation = Date.now();
    let observer = null;
    let done = false;
    const stats = () => {
      const root = SELECTOR ? document.querySelector(SELECTOR) : document.body;
      return {
        nodes: root ? root.querySelectorAll('*').length : 0,
        textLength: root ? (root.innerText || '').trim().length : 0,
        busy: document.querySelectorAll('[aria-busy="true"]').length,
      };
    };
    const finish = (stable, reason) => {
      if (done) return;
      done = true;
      if (observer) observer.disconnect();
      const s = stats();
      resolve({ stable, reason, elapsedMs: Date.now() - started, quietMs: Date.now() - lastMutation, ...s });
    };
    const start = () => {
      const root = SELECTOR ? document.querySelector(SELECTOR) : document.documentElement;
      if (!root) { finish(false, 'selector-not-found'); return; }
      observer = new MutationObserver((records) => {
        for (const r of records) {
          if (r.type === 'childList' || r.type === 'characterData') { lastMutation = Date.now(); return; }
          if (r.type === 'attributes' && (r.attributeName === 'aria-busy' || r.attributeName === 'hidden')) {
            lastMutation = Date.now(); return;
          }
        }
      });
      observer.observe(root, {
        childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: ['aria-busy', 'hidden'],
      });
      const tick = () => {
        if (done) return;
        if (Date.now() - started >= DEADLINE) { finish(false, 'timeout'); return; }
        const quiet = Date.now() - lastMutation;
        if (quiet >= QUIET) {
          const s = stats();
          // aria-busy is the page telling us it isn't ready; believe it.
          if (s.busy > 0) { lastMutation = Date.now(); requestAnimationFrame(tick); return; }
          if (MIN_NODES > 0 && s.nodes < MIN_NODES) { requestAnimationFrame(tick); return; }
          // Two rAFs: let layout flush before we call it settled.
          requestAnimationFrame(() => requestAnimationFrame(() => finish(true, 'quiet')));
          return;
        }
        setTimeout(tick, Math.min(50, QUIET));
      };
      tick();
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
      // Guard against a document that never fires it (already-parsed edge case).
      setTimeout(() => { if (!observer && !done) start(); }, 250);
    } else {
      start();
    }
  }))()`;
}

async function waitForStability(
  ctx: Ctx,
  opts: { quietMs?: number; timeoutMs?: number; minNodes?: number; selector?: string | null } = {},
): Promise<StabilityResult> {
  const quietMs = Number(opts.quietMs ?? 500);
  const timeoutMs = Number(opts.timeoutMs ?? 10_000);
  const minNodes = Number(opts.minNodes ?? 0);
  const selector = opts.selector ?? null;
  const expression = stabilityExpression({ quietMs, timeoutMs, minNodes, selector });
  // The in-page promise self-limits at DEADLINE; give the RPC a margin so a
  // transport timeout can't pre-empt the truthful {stable:false} answer.
  const budget = timeoutMs + 5_000;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await bridgeEval(ctx, expression, budget) as StabilityResult;
    } catch (err) {
      // Navigation destroying the context rejects the promise — but "the page
      // navigated" is the opposite of stable, so it's signal, not failure.
      // Re-pin and re-run, bounded.
      if (attempt === 0 && isStaleContextError(err)) continue;
      throw err;
    }
  }
  return { stable: false, reason: 'navigated', elapsedMs: 0, quietMs: 0, nodes: 0, textLength: 0, busy: 0 };
}

/**
 * "Suspiciously empty" detection (plan §2.6, report item #10).
 *
 * Fires only when a tiny yield coincides with evidence the page is still
 * settling — never on a genuinely sparse page, because a sparse page has no
 * in-flight evidence. It WARNS by design: turning a small read into a failure
 * requires an explicit --min-nodes, since blank, media-only, and redirect
 * pages are all legitimately near-empty.
 */
function looksSuspiciouslyEmpty(ctx: Ctx, yieldSize: number, threshold: number): boolean {
  if (yieldSize >= threshold) return false;
  const st = verbPeerState(ctx);
  if (st.networkRequests.size > 0) return true;              // requests in flight
  if (st.lastLoadAt && Date.now() - st.lastLoadAt < 2000) return true; // just loaded
  return false;
}

/**
 * Enable the domains console/network/context tracking need, on ONE peer: every
 * bound browser feeds the buffers, active or not (plan 12 review, finding 4).
 */
async function enableBridgeDomains(bridge: Bridge, instanceId: string): Promise<void> {
  const conn = bridge.pinned(instanceId);
  await Promise.all([
    conn.send('Page.enable'),
    conn.send('Runtime.enable'),
    conn.send('Log.enable'),
    conn.send('Network.enable'),
    conn.send('DOM.enable'),
    // The controlled tab is usually in the background. Chromium does not
    // render hidden tabs: requestAnimationFrame never fires (`wait --stable`
    // hangs) and each Input.dispatchMouseEvent waits ~1.8 s for a frame
    // (`click` took 5.6 s). Focus emulation marks the page visible and
    // focused for this debugger session only; it raises no window and
    // moves no tab. Measured on Edge 150, see CHANGELOG "background tabs".
    conn.send('Emulation.setFocusEmulationEnabled', { enabled: true }),
  ]).catch(() => undefined);
}

/**
 * Refuse a ref that does not belong to the current snapshot scope, before
 * any page work. Bare `@e8` means "current scope": ref numbers are
 * daemon-wide unique and the registry remembers each one's document, so a
 * bare ref from another tab or document is caught here exactly like a
 * qualified `@s2:e8`.
 */
function checkRefScope(ctx: Ctx, target: string, ref: { scope: string | null; key: string }): void {
  if (!ctx.refRegistry.everIssued(ref.key)) {
    throw staleRef(target, 'no snapshot has issued this ref');
  }
  const minted = ctx.refRegistry.scopeOfRef(ref.key);
  if (ref.scope && minted && ref.scope !== minted) {
    throw staleRef(target, `${ref.key} was issued in scope ${minted}, not ${ref.scope}`, { scope: ref.scope, mintedIn: minted });
  }
  const want = ref.scope ?? minted;
  if (want && want !== ctx.snapshotScope) {
    const why = ctx.goneScopes.get(want) ?? 'a snapshot of another document replaced it';
    throw staleRef(
      target,
      `it belongs to scope ${want} (${why}); the current scope is ${ctx.snapshotScope ?? 'none, no snapshot since'}`,
      { scope: want, currentScope: ctx.snapshotScope },
    );
  }
}

/** Why a ref in the current scope no longer resolves. */
async function whyRefGone(ctx: Ctx): Promise<string> {
  const docNow = docIdOfMarker(await readFreshnessMarker(ctx));
  if (docNow && ctx.snapshotDocId && docNow !== ctx.snapshotDocId) return 'the page navigated since the snapshot';
  return 'the element is gone or was replaced (re-render, or its name or role changed)';
}

async function resolveRef(ctx: Ctx, target: string, page: Page): Promise<Locator> {
  const ref = parseRef(target);
  if (ref) {
    checkRefScope(ctx, target, ref);
    const entry = ctx.refs.get(ref.key);
    if (!entry) throw staleRef(target, 'it is not in the latest snapshot');
    // Navigation drops `aria-ref` matches but not an @c CSS path, which would
    // resolve against the NEW document. Compare documents before any ref.
    const docNow = docIdOfMarker(await readFreshnessMarker(ctx));
    // An @c path cannot be told from the same path in a new document without
    // a document id, so fail closed when either side is unknown.
    if (entry.role === 'cursor-interactive' && (!docNow || !ctx.snapshotDocId || ctx.snapshotDocId.startsWith('unknown:'))) {
      throw staleRef(target, 'cannot confirm the document is unchanged');
    }
    if (docNow && ctx.snapshotDocId && !ctx.snapshotDocId.startsWith('unknown:') && docNow !== ctx.snapshotDocId) {
      throw staleRef(target, 'the page navigated since the snapshot');
    }
    // An `aria-ref=` locator matches nothing once its element is gone or
    // renamed, or once the document navigated. Fail here instead of letting
    // an action wait out its timeout (or, for the @c selector chains, hit a
    // different element).
    const n = await entry.locator.count();
    if (n === 0) throw staleRef(target, await whyRefGone(ctx));
    if (n > 1) throw ambiguousTarget(target, n);
    markDelivered();
    return entry.locator;
  }
  if (target.startsWith('@')) {
    throw withRetry(new DaemonError(`${target} is not a ref: expected @e<n>, @c<n> or @s<n>:e<n>`, 2), 'safe');
  }
  const loc = page.locator(target);
  // Zero matches still waits (the element may be about to appear); more than
  // one is refused: acting on "the first" is a guess.
  const n = await loc.count();
  if (n > 1) throw ambiguousTarget(target, n);
  markDelivered();
  return loc;
}

function requireBridge(ctx: Ctx): Bridge {
  if (!ctx.bridge) throw new Error('ghax bridge: extension bridge is not initialized');
  return ctx.bridge;
}

/**
 * The bridge pinned to the current verb's peer (see `verbPeer`). Outside a
 * verb (event listeners, startup) it pins to the active peer now; listeners
 * that act for a specific peer pin to that peer with `bridge.pinned(id)`.
 */
function verbBridge(ctx: Ctx): BridgeConn {
  const bridge = requireBridge(ctx);
  const store = verbPeer.getStore();
  if (!store) return bridge.pinned(bridge.boundInstanceId);
  if (store.peer !== null) return bridge.pinned(store.peer);
  // Nothing was bound when the verb started: pin lazily. The first send
  // resolves the then-active peer and stores it in the verb's slot; every
  // later send (and later verbBridge call) uses it. Still none bound at that
  // first send: it fails exactly as an unpinned send does.
  const resolve = (): BridgeConn => {
    if (store.peer === null) store.peer = bridge.boundInstanceId;
    return bridge.pinned(store.peer);
  };
  return {
    bridge,
    // Reading the peer (page-state lookups) pins too, so state and sends agree.
    get instanceId() { return resolve().instanceId; },
    send: (method, params, timeoutMs) => resolve().send(method, params, timeoutMs),
    sendControl: (target, timeoutMs) => resolve().sendControl(target, timeoutMs),
    setDesiredControl: (target) => resolve().setDesiredControl(target),
  };
}

/** The pinned peer's page state; a throwaway empty one when nothing is bound. */
function verbPeerState(ctx: Ctx, conn: BridgeConn = verbBridge(ctx)): PeerPageState {
  return conn.instanceId ? peerState(ctx, conn.instanceId) : newPeerPageState();
}

function clearSnapshotRefs(ctx: Ctx, why = 'the tab changed or navigated'): void {
  if (ctx.snapshotScope) {
    ctx.goneScopes.set(ctx.snapshotScope, why);
    if (ctx.goneScopes.size > 200) {
      const oldest = ctx.goneScopes.keys().next().value;
      if (oldest !== undefined) ctx.goneScopes.delete(oldest);
    }
  }
  ctx.snapshotScope = null;
  ctx.snapshotDocId = null;
  ctx.refs.clear();
  ctx.bridgeRefs.clear();
  // Forget identities but keep the counters: a number is never reused.
  ctx.refRegistry.clear();
  ctx.lastSnapshotMarker = null;
}

/**
 * One cheap page read that changes whenever the DOM could have moved refs:
 * a per-document id, a MutationObserver counter (installed on first read),
 * and the URL. Same expression on both transports.
 *
 * Observed: childList, characterData, and the attributes that change what
 * the AX tree or the ref map would say (role, names, visibility, disabled,
 * open/expanded). Class and style churn is ignored on purpose: spinners and
 * hover effects would make the marker useless.
 */
const FRESHNESS_MARKER_JS = `(() => {
  let m = window.__ghaxMark;
  const fresh = !m || typeof m.mut !== 'number' || typeof m.docId !== 'string' || typeof m.watch !== 'function';
  if (fresh) {
    const state = { docId: Math.random().toString(36).slice(2), mut: 0 };
    const seen = new WeakSet();
    const obs = new MutationObserver((records) => { state.mut += records.length; });
    const opts = {
      childList: true, characterData: true, subtree: true, attributes: true,
      attributeFilter: ['role', 'aria-label', 'aria-labelledby', 'aria-hidden', 'hidden', 'disabled',
        'aria-disabled', 'open', 'aria-expanded', 'aria-pressed', 'aria-checked', 'aria-selected',
        'value', 'title', 'alt', 'placeholder'],
    };
    // MutationObserver does not see into shadow roots, so each open root
    // gets its own observation. Roots attached after install are found by
    // rescanning on every read (no page prototype is patched: a wrapped
    // attachShadow is visible to fingerprinting scripts in a real session).
    // Finding one counts as a change. Closed roots are invisible here; the
    // role+name recheck in batch backs that up.
    state.watch = (root, counts) => {
      if (seen.has(root)) return;
      seen.add(root);
      obs.observe(root, opts);
      if (counts) state.mut++;
    };
    state.scan = (counts) => {
      const walk = (root) => {
        for (const el of root.querySelectorAll('*')) {
          if (el.shadowRoot) { state.watch(el.shadowRoot, counts); walk(el.shadowRoot); }
        }
      };
      walk(document);
    };
    state.watch(document, false);
    state.scan(false);
    Object.defineProperty(window, '__ghaxMark', { value: state, configurable: true });
    m = state;
  } else {
    m.scan(true);
  }
  return m.docId + '|' + m.mut + '|' + location.href;
})()`;

/**
 * Belt and braces for a skipped auto-snapshot: the marker cannot see
 * everything (closed shadow roots from before it was installed, name
 * sources it doesn't observe), so before acting on a ref whose snapshot was
 * trusted, confirm the element still has the role and name it was printed
 * with. Cursor refs carry no AX identity and are not rechecked.
 */
async function refStillMatches(ctx: Ctx, ref: string): Promise<boolean> {
  const key = ref.slice(1);
  try {
    if (ctx.bridgeMode) {
      const entry = ctx.bridgeRefs.get(key);
      if (!entry) return false;
      return await bridgeRefStillMatches(verbBridge(ctx), entry);
    }
    const entry = ctx.refs.get(key);
    if (!entry) return false;
    if (entry.role === 'cursor-interactive') return true;
    const page = await activePage(ctx);
    const byRole = page.getByRole(entry.role as Parameters<Page['getByRole']>[0], entry.name ? { name: entry.name, exact: true } : undefined);
    return (await entry.locator.and(byRole).count()) === 1;
  } catch {
    return false;
  }
}

async function readFreshnessMarker(ctx: Ctx): Promise<string | null> {
  try {
    const v = ctx.bridgeMode
      ? await bridgeEval(ctx, FRESHNESS_MARKER_JS)
      : await (await activePage(ctx)).evaluate(FRESHNESS_MARKER_JS);
    return typeof v === 'string' ? v : null;
  } catch {
    // No marker means "unknown", which batch treats as stale. Never a skip.
    return null;
  }
}

/**
 * Who owns a bridge port: this daemon (`self`), else the one live daemon in
 * `~/.ghax/daemons/` registered on that port. Read once per listing.
 */
function tabOwnerResolver(ctx: Ctx): (port: number) => TabOwner {
  const own = ctx.bridge?.port ?? null;
  const registry = readDaemonRegistry();
  return (port) => {
    if (port === own) {
      return { port, pid: process.pid, name: AGENT_NAME, cwd: process.cwd(), self: true };
    }
    const hits = registry.filter((e) => e.bridgePort === port);
    // Two live entries on one port can't both hold it: name neither.
    const e = hits.length === 1 ? hits[0] : null;
    return {
      port,
      pid: e?.pid ?? null,
      // Free text from another process's file: cleaned like a hello label.
      name: e && typeof e.name === 'string' ? sanitizeLabel(e.name) || null : null,
      cwd: e && typeof e.cwd === 'string' ? cwdLabel(e.cwd) || null : null,
      self: false,
    };
  };
}

/** One instance's tabs, ids minted with ITS alias. */
function bridgeAckToRows(ctx: Ctx, ack: ControlAck, instanceId: string | null, ownerOf: (port: number) => TabOwner): TabIdentity[] {
  if (!Array.isArray(ack.result)) throw new Error('extension returned an invalid tab list');
  return bridgeRowsToIdentities(ack.result as unknown[], bridgeIdentity(ctx, instanceId), ownerOf);
}

/** `Chrome · —: no open windows (chrome-09b393)` for a browser that listed no tabs. */
function noWindowsNote(ctx: Ctx, instanceId: string | null): string {
  const who = bridgeIdentity(ctx, instanceId);
  return `${who.browser} · ${who.profile}: no open windows (${who.alias})`;
}

/** `ghax tabs --browser <x>`: one instance's tabs, bound or parked. */
async function listBridgeTabs(ctx: Ctx, instanceSelector: string): Promise<{ rows: TabIdentity[]; notes: string[] }> {
  const bridge = requireBridge(ctx);
  const ack = await bridge.sendControlToInstance(instanceSelector, { action: 'list-tabs' });
  // Mint ids with the alias of the instance that ANSWERED — a parked
  // browser's tab 42 is not the bound browser's.
  const answered = ack.instanceId ?? null;
  const rows = withWindowOrdinals(bridgeAckToRows(ctx, ack, answered, tabOwnerResolver(ctx)));
  return { rows, notes: rows.length === 0 ? [noWindowsNote(ctx, answered)] : [] };
}

/** Per-peer wait for `list-tabs` with several browsers: a hung one costs this, no more. */
const LIST_TABS_TIMEOUT_MS = 10_000;

/**
 * Every CONNECTED browser's tabs (bound and parked: list-tabs needs no
 * attachment), numbered #1..N across all of them, the active browser first.
 * One browser: its failure throws. Several: each is asked in parallel and one
 * that fails or hangs becomes a note, never a hang or a silent gap. A browser
 * with no windows is a note too, so it is visibly there.
 */
async function listBridgeTabsAll(ctx: Ctx, timeoutMs = LIST_TABS_TIMEOUT_MS): Promise<{ rows: TabIdentity[]; notes: string[] }> {
  const bridge = requireBridge(ctx);
  const ids = bridge.connectedIds;
  if (ids.length === 0) {
    throw new Error('ghax bridge: no extension connected. Load extension/ unpacked (the ghax bridge extension) and make sure the browser is running.');
  }
  const ownerOf = tabOwnerResolver(ctx);
  const settled = await Promise.allSettled(ids.map(async (id) => bridgeAckToRows(ctx, await bridge.listTabsOf(id, timeoutMs), id, ownerOf)));
  if (ids.length === 1 && settled[0].status === 'rejected') throw settled[0].reason;
  const rows: TabIdentity[] = [];
  const notes: string[] = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      // A tab that left the browser's own listing is no longer ours (Chrome reuses tab ids).
      pruneOpenedTabs(ctx, bridge.identityOf(ids[i])?.alias, new Set(r.value.map((t) => t.id)));
      if (r.value.length === 0) notes.push(noWindowsNote(ctx, ids[i]));
      rows.push(...r.value);
    } else {
      const who = bridgeIdentity(ctx, ids[i]);
      notes.push(`${who.alias} (${who.browser} · ${who.profile}): tabs unavailable — ${(r.reason as { message?: string } | null)?.message ?? String(r.reason)}`);
    }
  });
  return { rows: withWindowOrdinals(rows.map((t, i) => ({ ...t, index: i + 1 }))), notes };
}

/**
 * Make `selector` the active bound browser: refs die. Its in-flight requests
 * stay: they are still that browser's, only a tab change of its own resets
 * them (bridge-page-state.ts). The rest of the calling verb is re-pinned to it.
 */
async function switchActivePeer(ctx: Ctx, selector: string): Promise<BridgeInstance> {
  const bridge = requireBridge(ctx);
  const instance = await bridge.use(selector);
  const store = verbPeer.getStore();
  if (store) store.peer = instance.instanceId;
  clearSnapshotRefs(ctx, 'the active browser changed');
  // A different browser means a different alias, so the active id changes
  // even when the chrome tab number happens to match.
  const controlled = bridge.controlledTabId;
  ctx.activePageId = controlled === null ? null : bridgeTabId(ctx, controlled);
  return instance;
}

/**
 * Drive a resolved tab. The tab's own browser is asked first; only once it
 * acks does that browser become the active one, so a refusal (tab owned by
 * another agent, unattachable) leaves the daemon on the browser it was
 * driving. A browser that is not bound at all is refused (resolveTabSelector
 * already did, since only bound tabs are listed).
 */
async function controlResolvedTab(ctx: Ctx, tab: TabIdentity, extra: { focus?: boolean; quiet?: boolean } = {}): Promise<ControlAck> {
  const bridge = requireBridge(ctx);
  const { owner, conn } = connForTab(ctx, tab);
  let ack: ControlAck;
  try {
    ack = await conn.sendControl({ action: 'control-tab', tabId: tab.chromeTabId!, ...extra });
  } catch (err) {
    throw withTabIdentity(err, tab);
  }
  if (owner !== null && owner !== bridge.boundInstanceId) await switchActivePeer(ctx, owner);
  return ack;
}

/**
 * The bound browser a resolved tab lives in: alias -> exactly one bound peer
 * -> a connection pinned to it. A tab with no alias belongs to the verb's
 * browser. An alias that matches no bound peer (or several) is an error.
 */
function connForTab(ctx: Ctx, tab: TabIdentity): { owner: string | null; conn: BridgeConn } {
  const bridge = requireBridge(ctx);
  const alias = aliasOfId(tab.id);
  if (alias === null) return { owner: null, conn: verbBridge(ctx) };
  const owners = bridge.boundIds.filter((id) => bridge.identityOf(id)?.alias === alias);
  if (owners.length !== 1) {
    throw new Error(`${describeTab(tab)}: browser ${alias} is not bound to this daemon. Run 'ghax bridge use ${alias}' first.`);
  }
  return { owner: owners[0], conn: bridge.pinned(owners[0]) };
}

/** Forget opened-tab entries of one browser alias, keeping only `keep` when given. */
function pruneOpenedTabs(ctx: Ctx, alias: string | undefined, keep?: Set<string>): void {
  if (!alias) return;
  for (const id of ctx.openedTabs) {
    if (aliasOfId(id) === alias && !(keep?.has(id))) ctx.openedTabs.delete(id);
  }
}

/** resolveTabSelector over every bound browser; notes explain a missing one. */
async function resolveBridgeTab(ctx: Ctx, selector: string): Promise<TabIdentity> {
  const { rows, notes } = await listBridgeTabsAll(ctx);
  try {
    return resolveTabSelector(selector, rows, ctx.lastTabListing);
  } catch (err) {
    if (notes.length && err instanceof Error) err.message += `\n${notes.map((n) => `note: ${n}`).join('\n')}`;
    throw err;
  }
}

/** Display brand, profile and tab-id alias of a bridge instance. */
function bridgeIdentity(ctx: Ctx, instanceId: string | null | undefined): { alias: string; browser: string; profile: string; nonce?: string } {
  const ident = instanceId ? requireBridge(ctx).identityOf(instanceId) : null;
  if (!ident) return { alias: 'browser-unknown', browser: 'Browser', profile: NO_PROFILE };
  return { alias: ident.alias, browser: displayBrand(ident.browser), profile: ident.profile || NO_PROFILE, nonce: ident.nonce || undefined };
}

/** The bound browser's id for one of its chrome tab ids. */
function bridgeTabId(ctx: Ctx, chromeTabId: number, instanceId?: string | null): string {
  const bridge = requireBridge(ctx);
  return composeTabId(bridgeIdentity(ctx, instanceId ?? bridge.boundInstanceId).alias, chromeTabId);
}

/** CDP transport rows: target ids, browser from browserKind, no profile. */
async function listCdpTabs(ctx: Ctx, notes: string[] = []): Promise<TabIdentity[]> {
  const pages = await allPages(ctx);
  return Promise.all(pages.map(async (p, i) => {
    const [tid, title, windowId] = await Promise.all([
      pageTargetId(p),
      pageTitle(p, () => notes.push(`#${i + 1} is not answering (busy page or open dialog); its title and window are missing`)),
      pageWindowId(p),
    ]);
    const id = tid ?? '';
    return {
      index: i + 1, id, chromeTabId: null, browser: displayBrand(ctx.browserKind), profile: NO_PROFILE,
      windowId, title, url: p.url(), active: id === ctx.activePageId,
    };
  }));
}

/**
 * Point the daemon at a tab id. Invariant 3: refs belong to one tab, so any
 * change of id (another tab, or the same chrome tab number in another
 * browser) drops them.
 */
function setActiveTab(ctx: Ctx, id: string | null): void {
  if (ctx.activePageId !== id) clearSnapshotRefs(ctx, 'the active tab changed');
  ctx.activePageId = id;
  if (id !== null) ctx.activeTabClosed = false;
}

function noActiveTabError(): Error {
  return new DaemonError("no active tab — run 'ghax tab' or 'new-tab'", 4);
}

/** `#2 work:42 "Inbox" (Edge · Work)` for the active tab, best effort. */
function describeActiveTab(ctx: Ctx): string | null {
  if (!ctx.activePageId) return null;
  const row = ctx.lastTabListing?.find((t) => t.id === ctx.activePageId);
  if (row) return describeTab(row);
  if (ctx.bridgeMode && ctx.bridge) {
    const who = bridgeIdentity(ctx, ctx.bridge.boundInstanceId);
    return `${ctx.activePageId} (${who.browser} · ${who.profile})`;
  }
  return ctx.activePageId;
}

/** Prefix an extension refusal with the tab's full identity. */
function withTabIdentity(err: unknown, tab: TabIdentity): Error {
  const message = (err as { message?: string } | null)?.message ?? String(err);
  // The extension's conflict message already names the tab, browser and
  // profile ("tab 42 "x" in Edge · Work is already controlled ..."); a second
  // copy in front of it is noise.
  if (/^tab \d+\b.* in .+ · .+ is already controlled/.test(message)) return new Error(message);
  return new Error(`${describeTab(tab)}: ${message}`);
}

async function resolveBridgeTarget(ctx: Ctx, target: string): Promise<BridgeRef> {
  const ref = parseRef(target);
  if (ref) {
    checkRefScope(ctx, target, ref);
    const entry = ctx.bridgeRefs.get(ref.key);
    if (!entry) throw staleRef(target, 'it is not in the latest snapshot');
    // Liveness is checked where the handle is resolved (bridgeResolveHandle
    // throws STALE_REF); anything after that may have reached the page.
    markDelivered();
    return entry;
  }
  if (target.startsWith('@')) {
    throw withRetry(new DaemonError(`${target} is not a ref: expected @e<n>, @c<n> or @s<n>:e<n>`, 2), 'safe');
  }
  const resolved = await bridgeResolveSelector(verbBridge(ctx), target);
  markDelivered();
  return resolved;
}

// ─── Command handlers ──────────────────────────────────────────

// Batch — execute N steps in a single daemon round-trip. Between steps
// that reference `@e<n>` refs, re-snapshot automatically so the ref
// map resolves against the *current* DOM. That's the core fix for
// JNR-03: mid-click-sequence ARIA shifts (Material / React comboboxes
// opening and reindexing) used to silently mis-resolve refs under
// `ghax chain`. Auto-snapshot can be disabled with `--no-auto-snapshot`
// for callers that want strict one-shot semantics.
register('batch', async (ctx, args, opts) => {
  const steps = Array.isArray(args[0]) ? (args[0] as unknown[]) : null;
  if (!steps || steps.length === 0) {
    throw new Error('Usage: batch \'[{"cmd":"click","args":["@e7"]}, …]\'');
  }
  // `--stopOnError=false` from the CLI arrives as the string.
  const stopOnError = opts.stopOnError !== false && opts.stopOnError !== 'false';
  const autoSnapshot = opts['auto-snapshot'] !== false && opts.autoSnapshot !== false;
  const snapshotHandler = handlers.get('snapshot');
  const results: Array<Record<string, unknown>> = [];

  const REF_ARG = REF_RE;
  const refsOf = (step: { args?: unknown[]; opts?: Record<string, unknown> }): string[] => [
    ...(Array.isArray(step.args) ? step.args : []),
    ...Object.values(step.opts ?? {}),
  ].filter((v): v is string => typeof v === 'string' && REF_ARG.test(v));

  for (const raw of steps) {
    if (!raw || typeof raw !== 'object') {
      results.push({ cmd: '<invalid>', ok: false, error: 'step must be an object', retry: 'safe' });
      if (stopOnError) break;
      continue;
    }
    const step = raw as { cmd?: unknown; args?: unknown; opts?: unknown };
    const cmd = typeof step.cmd === 'string' ? step.cmd : null;
    if (!cmd) {
      results.push({ cmd: '<missing>', ok: false, error: 'step missing cmd', retry: 'safe' });
      if (stopOnError) break;
      continue;
    }
    const stepArgs = Array.isArray(step.args) ? (step.args as unknown[]) : [];
    const stepOpts = (step.opts && typeof step.opts === 'object') ? (step.opts as Record<string, unknown>) : {};
    const handler = handlers.get(cmd);
    if (!handler) {
      results.push({ cmd, ok: false, error: `unknown cmd: ${cmd}`, retry: 'safe' });
      if (stopOnError) break;
      continue;
    }
    // Refresh the ref map before any step that uses `@e<n>`, so the caller
    // doesn't have to interleave manual snapshots. Skipped when the page's
    // freshness marker is unchanged since the last snapshot: nothing that
    // could move a ref has happened, and the re-snapshot was the costliest
    // part of a ref step, especially over the bridge.
    // One pin for the whole step: the freshness check, the auto-snapshot and
    // the handler all talk to the browser that was active when it began.
    const stop = await verbPeer.run({ peer: ctx.bridge?.boundInstanceId ?? null, inherit: true }, async (): Promise<boolean> => {
      let autoSnap: 'skipped' | 'taken' | undefined;
      const stepRefs = refsOf({ args: stepArgs, opts: stepOpts });
      const current = stepRefs.length > 0 ? await readFreshnessMarker(ctx) : null;
      // A ref minted on a document that is no longer loaded must fail, never
      // be re-resolved: after `click @e3` navigates, the plan's `@e5` meant
      // page A's element, and an auto-snapshot of page B must not answer it.
      const docNow = docIdOfMarker(current);
      const foreign = docNow
        ? stepRefs.find((r) => {
          const d = ctx.refRegistry.docOf(parseRef(r)!.key);
          return d !== undefined && !d.startsWith('unknown:') && d !== docNow;
        })
        : undefined;
      if (foreign) {
        results.push({
          cmd,
          ok: false,
          code: 'STALE_REF',
          retry: 'safe',
          exitCode: 6,
          error: `${foreign} is stale: it was taken on a page that is no longer loaded (the tab navigated since)`,
          hint: "run 'ghax snapshot -i' and use a ref from it",
        });
        return stopOnError;
      }
      if (autoSnapshot && snapshotHandler && stepRefs.length > 0) {
        let fresh = current !== null && ctx.lastSnapshotMarker !== null && current === ctx.lastSnapshotMarker;
        if (fresh) {
          for (const r of stepRefs) {
            if (!(await refStillMatches(ctx, r))) { fresh = false; break; }
          }
        }
        if (fresh) {
          autoSnap = 'skipped';
        } else {
          autoSnap = 'taken';
          try {
            // Uncapped: the ref map is what matters here, and nobody reads the text.
            await snapshotHandler(ctx, [], { interactive: true, maxRefs: 0 });
          } catch {
            // A snapshot failure is informational — the step itself will
            // surface the concrete "ref not found" error if it's still bad.
          }
        }
      }
      const snapField = autoSnap ? { autoSnapshot: autoSnap } : {};
      const t0 = Date.now();
      try {
        const data = await withDispatchScope(cmd, stepOpts, () => handler(ctx, stepArgs, stepOpts));
        const ms = Date.now() - t0;
        // A failed expect is a result, not a throw (see src/expect.ts). It ends
        // the plan whatever stopOnError says: the checks after it assume it held.
        if (cmd === 'expect' && (data as { ok?: boolean } | null)?.ok === false) {
          const r = data as ExpectResultLike;
          results.push({
            cmd, ok: false, code: r.code === 'EXPECT_ERROR' ? 'EXPECT_ERROR' : 'EXPECT_FAILED', retry: 'safe', error: r.message, step: results.length,
            expect: r.expect, expected: r.expected, actual: r.actual, elapsedMs: r.elapsedMs, ms, ...snapField,
          });
          return true;
        }
        // A nested batch stopped on an expect: the outer plan stops too, with
        // the same code, so the CLI maps it to the same exit.
        // An unsafe inner failure stops the outer plan too: the steps after it
        // assume a state nobody can vouch for.
        if (cmd === 'batch' && Array.isArray(data)) {
          const inner = (data as Array<{ code?: string; error?: string; retry?: string }>).find(
            (s) => s && (s.code === 'EXPECT_FAILED' || s.code === 'EXPECT_ERROR' || (s as { ok?: boolean }).ok === false && s.retry === 'unsafe'),
          );
          if (inner) {
            results.push({
              cmd, ok: false, ...(inner.code ? { code: inner.code } : {}), ...(inner.retry ? { retry: inner.retry } : {}),
              error: inner.error, step: results.length, data, ms, ...snapField,
            });
            return true;
          }
        }
        results.push({ cmd, ok: true, data, ms, ...snapField });
        return false;
      } catch (err) {
        const e = err as { message?: string; code?: unknown; hint?: unknown; exitCode?: unknown; retry?: unknown } | null;
        const retry = retryOf(err, cmd, stepOpts);
        results.push({
          cmd,
          ok: false,
          error: String(e?.message ?? err),
          ...(typeof e?.code === 'string' ? { code: e.code } : {}),
          ...(typeof e?.exitCode === 'number' ? { exitCode: e.exitCode } : {}),
          ...(typeof e?.hint === 'string' ? { hint: e.hint } : {}),
          retry,
          ms: Date.now() - t0,
          ...snapField,
        });
        // An action that may have landed ends the plan whatever stopOnError
        // says: the next step would run against a state nobody can vouch for.
        return stopOnError || retry === 'unsafe';
      }
    });
    if (stop) break;
  }
  return results;
});

register('status', async (ctx) => {
  if (ctx.bridgeMode) {
    const bridge = requireBridge(ctx);
    const pinned = verbBridge(ctx).instanceId;
    // Nothing bound (parked, or waiting on `bridge use`): status still answers.
    const tabs = pinned ? bridgeAckToRows(ctx, await bridge.listTabsOf(pinned), pinned, tabOwnerResolver(ctx)) : [];
    const controlled = pinned ? bridge.controlledTabOf(pinned) : null;
    const active = tabs.find((tab) => tab.chromeTabId === controlled) ?? null;
    return {
      pid: process.pid,
      uptimeMs: Date.now() - ctx.startedAt,
      browserKind: ctx.browserKind,
      browserUrl: ctx.cdpBrowserUrl,
      tabCount: tabs.length,
      targetCount: tabs.length,
      extensionCount: 0,
      activeTabId: active ? active.id : null,
      activeTabTitle: active?.title ?? '',
      activeTabUrl: active?.url ?? '',
      activeTabBrowser: active?.browser ?? null,
      activeTabProfile: active?.profile ?? null,
      agentName: AGENT_NAME,
    };
  }
  const pages = await allPages(ctx);
  const targets = await ctx.pool.list();
  const extIds = new Set<string>();
  for (const t of targets) if (t.extensionId) extIds.add(t.extensionId);
  // Surface the active tab's id + title so `ghax status` can tell operators
  // which tab they're about to drive — matters most in multi-agent sessions
  // where `new-window` has parked the agent on a non-obvious tab.
  let activeTabTitle = '';
  let activeTabUrl = '';
  if (ctx.activePageId) {
    const entries = await Promise.all(
      pages.map(async (p) => [await pageTargetId(p), p] as const),
    );
    const active = entries.find(([id]) => id === ctx.activePageId)?.[1];
    if (active) {
      activeTabTitle = await pageTitle(active);
      activeTabUrl = active.url();
    }
  }
  return {
    pid: process.pid,
    uptimeMs: Date.now() - ctx.startedAt,
    browserKind: ctx.browserKind,
    browserUrl: ctx.cdpBrowserUrl,
    tabCount: pages.length,
    targetCount: targets.length,
    extensionCount: extIds.size,
    activeTabId: ctx.activePageId ?? null,
    activeTabTitle,
    activeTabUrl,
  };
});

register('tabs', async (ctx, _args, opts) => {
  const filterStr = (opts.filter as string | undefined) ?? null;
  let filterRe: RegExp | null = null;
  if (filterStr) {
    try {
      filterRe = new RegExp(filterStr, 'i');
    } catch (err: any) {
      throw new Error(`tabs --filter: invalid regex: ${err?.message || filterStr}`);
    }
  }
  // --fields accepts a csv list of keys to keep. Valid keys: index, id,
  // chromeTabId, browser, profile, windowId, window, title, url, active (plus
  // controlledBy in bridge mode). Invalid keys are ignored
  // silently so a typo can't kill the whole command mid-session. Omitted →
  // return every field.
  const fieldsArg = (opts.fields as string | undefined) ?? null;
  const fields: Set<string> | null = fieldsArg
    ? new Set(fieldsArg.split(',').map((s) => s.trim()).filter(Boolean))
    : null;
  // `--browser <id|brand|label>` enumerates a DIFFERENT instance's tabs
  // (typically a parked one) without stealing the session from the bound
  // instance. Safe because chrome.tabs.query needs no debugger attachment.
  const browserSel = (opts.browser as string | undefined) ?? null;
  // Each row carries its full identity (index, id, chromeTabId, browser,
  // profile, windowId). `active` depends on the transport: on the bridge it
  // is the window's foreground tab (the user's, one per window), over CDP it
  // is this daemon's active page. Which agent drives a tab is `controlledBy`
  // (bridge only), never `active`. `index` is the row number in the
  // UNFILTERED list, and that list is what a later `tab #n` resolves against.
  let notes: string[] = [];
  let all: TabIdentity[];
  if (ctx.bridgeMode) {
    ({ rows: all, notes } = browserSel === null ? await listBridgeTabsAll(ctx) : await listBridgeTabs(ctx, browserSel));
  } else {
    all = withWindowOrdinals(await listCdpTabs(ctx, notes));
  }
  // A borrowed call (another directory's CLI reading this daemon) must not
  // replace the owner's listing: their next `tab #n` resolves against it.
  if (opts.borrowed !== true) ctx.lastTabListing = all;
  const noteRows = notes.map((note) => ({ note }));
  const matched = filterRe
    ? all.filter((t) => filterRe!.test(t.url) || filterRe!.test(t.title))
    : all;
  if (!fields) return [...matched, ...noteRows];
  return [...matched.map((t) => {
    const out: Record<string, unknown> = {};
    for (const k of fields) if (k in t) out[k] = (t as any)[k];
    return out;
  }), ...noteRows];
});

register('tab', async (ctx, args, opts) => {
  const id = String(args[0] ?? '');
  if (!id) throw new Error('Usage: tab <#n | id | chrome-tab-id> [--focus]');
  // Switching tabs never raises a window or moves the user's active tab
  // unless asked: several agents drive tabs in one browser while the user
  // works in it. `--quiet` (the old opt-out) is accepted and does nothing.
  const focus = opts.focus === true || opts.focus === 'true';
  if (ctx.bridgeMode) {
    // `#n`, the full `<alias>:<n>` id, or a bare chrome tab id that matches
    // exactly one tab. Anything else is refused with every candidate listed.
    const tab = await resolveBridgeTab(ctx, id);
    // Background unless --focus. `quiet` rides along for extensions older
    // than this change, which raised the tab unless told `quiet`.
    await controlResolvedTab(ctx, tab, { focus, quiet: !focus });
    // The `controlled` push already cleared refs; this covers an extension
    // that acked without one.
    setActiveTab(ctx, tab.id);
    return tabResult(tab);
  }
  const target = resolveTabSelector(id, await listCdpTabs(ctx), ctx.lastTabListing);
  const pages = await allPages(ctx);
  for (const p of pages) {
    const tid = await pageTargetId(p);
    if (tid === target.id) {
      // Refs are scoped to "the last snapshot on the active tab". Switching
      // tabs invalidates them — otherwise `@e3` after `tab <other>` would
      // resolve against the previous tab's locator and land in the wrong
      // DOM. The CLAUDE.md invariant is explicit about this.
      setActiveTab(ctx, tid);
      await instrumentPage(ctx, p);
      if (focus) {
        await p.bringToFront().catch(() => undefined);
      }
      return tabResult({ ...target, url: p.url(), title: await pageTitle(p) });
    }
  }
  throw new Error(`${describeTab(target)} closed while switching to it. Run 'ghax tabs' again.`);
});

/** What `tab` / `new-window` print: the tab's full identity. */
function tabResult(t: TabIdentity): Record<string, unknown> {
  return {
    id: t.id, index: t.index, chromeTabId: t.chromeTabId, browser: t.browser, profile: t.profile,
    windowId: t.windowId, ...(t.window !== undefined ? { window: t.window } : {}), url: t.url, title: t.title,
  };
}

// ─── find / newWindow / newTab — background tabs ──────────────
//
// The multi-agent + user-working-alongside pattern. Each agent owns a
// window that ghax put there; the user's other windows/tabs are off-
// limits. Implementation leans entirely on the browser's native
// multi-window support via CDP's Target.createTarget:
//   - newWindow: true       → new OS-level window (not a tab)
//   - background: true      → don't raise / don't steal focus
//   - same browser profile  → auth, cookies, extensions carry over
//
// For multi-agent isolation, each agent uses its own GHAX_STATE_FILE so
// daemon state (including active tab) stays separated.

register('find', async (ctx, args) => {
  const pattern = String(args[0] ?? '');
  if (!pattern) throw new Error('Usage: find <url-substring>');
  if (ctx.bridgeMode) {
    return (await listBridgeTabsAll(ctx)).rows
      .filter((tab) => tab.url.includes(pattern))
      .map((tab) => ({ id: tab.id, url: tab.url, title: tab.title }));
  }
  const pages = await allPages(ctx);
  const hits = pages.filter((p) => p.url().includes(pattern));
  return Promise.all(
    hits.map(async (p) => {
      const [id, title] = await Promise.all([pageTargetId(p), pageTitle(p)]);
      return { id, url: p.url(), title };
    }),
  );
});

register('newWindow', async (ctx, args) => {
  return openBackgroundTab(ctx, 'newWindow', args[0] ? String(args[0]) : 'about:blank', null);
});

register('newTab', async (ctx, args, opts) => {
  const url = args[0] ? String(args[0]) : 'about:blank';
  let windowId: number | null = null;
  if (opts.window !== undefined) {
    // `--window` with no value parses as `true` (and Number(true) is 1, a
    // real-looking id); a boolean or a blank is a usage error, not window 1.
    const raw = opts.window;
    if (typeof raw === 'boolean' || String(raw).trim() === '') {
      throw new DaemonError("new-tab --window requires a window id. Read windowId from 'ghax tabs --json'.", 1);
    }
    windowId = Number(raw);
    if (!Number.isInteger(windowId)) {
      throw new DaemonError(`new-tab --window: '${String(raw)}' is not a window id. Read windowId from 'ghax tabs --json'.`, 1);
    }
  }
  return openBackgroundTab(ctx, 'newTab', url, windowId);
});

// ─── fetch ──────────────────────────────────────────────────────
//
// `fetch <url> --query <q>...`: load the URL in a background tab of its own
// (the browser's logins apply), read it as markdown, close the tab, give the
// previous tab back, and return only the sections that match each query.
// The point is the agent's context: a 100 KB doc page becomes ~1-2 KB.
register('fetch', async (ctx, args, opts) => {
  const url = String(args[0] ?? '');
  if (!/^https?:\/\//i.test(url)) {
    throw new DaemonError("Usage: fetch <http(s) url> --query '<words>' [--query ...] [--top N] [--full]", 2);
  }
  const rawQueries = Array.isArray(opts.queries) ? opts.queries : opts.query !== undefined ? [opts.query] : [];
  const queries = rawQueries.filter((q): q is string => typeof q === 'string' && q.trim() !== '');
  const full = opts.full === true || opts.full === 'true';
  if (!queries.length && !full) throw new DaemonError("fetch: pass --query '<words>' (repeatable) or --full", 2);
  const top = opts.top !== undefined ? Number(opts.top) : 3;
  if (!Number.isInteger(top) || top < 1 || top > 50) throw new DaemonError(`fetch: --top must be 1-50, got '${String(opts.top)}'`, 2);
  const timeoutMs = opts.timeout !== undefined ? Number(opts.timeout) : 15_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new DaemonError(`fetch: --timeout must be a positive whole number of ms, got '${String(opts.timeout)}'`, 2);

  // One fetch at a time per daemon: open, read and close all go through the
  // shared active tab, so two interleaved fetches would read and close each
  // other's tabs.
  const run = fetchQueue.then(() => fetchOnce(ctx, url, queries, full, top, timeoutMs));
  fetchQueue = run.catch(() => undefined);
  return run;
});

let fetchQueue: Promise<unknown> = Promise.resolve();
/** Page text past this is dropped before ranking (and flagged), so a hostile page can't stall the daemon. */
const FETCH_MAX_PAGE_BYTES = 2 * 1024 * 1024;

async function fetchOnce(
  ctx: Ctx, url: string, queries: string[], full: boolean, top: number, timeoutMs: number,
): Promise<Record<string, unknown>> {
  const previous = ctx.activePageId;
  let opened: { id?: unknown };
  try {
    opened = await handlers.get('newWindow')!(ctx, [url], {}) as { id?: unknown };
  } catch (e) {
    // The window may have opened even though the ack never came (seen once
    // on the first verb after a bridge attach); we have no tab id to close.
    throw new Error(`fetch: opening its tab failed (${e instanceof Error ? e.message : String(e)}). A window for ${url} may be left open: check 'ghax tabs'.`);
  }
  const tabId = typeof opened?.id === 'string' && opened.id ? opened.id : null;
  if (!tabId) throw new Error(`fetch: the new tab came back without an id. A window for ${url} may be left open: check 'ghax tabs'.`);
  let raw: { url?: unknown; title?: unknown; markdown?: unknown };
  try {
    // Another verb on this daemon could have switched tabs in between; never
    // read whatever tab is active then (it may be the user's).
    if (ctx.activePageId !== tabId) throw new Error('fetch: another command switched tabs while the page loaded; run fetch again');
    raw = await handlers.get('eval')!(ctx, [pageMarkdownExpression(300, timeoutMs)], { timeout: String(timeoutMs + 5_000) }) as typeof raw;
    if (ctx.activePageId !== tabId) throw new Error('fetch: another command switched tabs while the page was read; run fetch again');
    if (!raw || typeof raw.markdown !== 'string') throw new Error('fetch: the page returned no text');
  } finally {
    // By id, never "the active tab": closeTab refuses a tab this daemon
    // didn't open, so a mix-up can't close the user's.
    await handlers.get('closeTab')!(ctx, [tabId], {}).catch((e: unknown) => console.error(`ghax fetch: closing its tab failed: ${String(e)}`));
    // Give the caller its tab back; if it is gone, leave none selected
    // (the next verb says so) rather than guessing another.
    if (previous) await handlers.get('tab')!(ctx, [previous], {}).catch(() => undefined);
  }
  // Page-controlled values: coerce and cap before they reach output.
  const pageUrl = String(raw.url ?? url).slice(0, 2048);
  const title = String(raw.title ?? '').slice(0, 300);
  let markdown = raw.markdown as string;
  const totalBytes = Buffer.byteLength(markdown, 'utf8');
  const capped = totalBytes > FETCH_MAX_PAGE_BYTES;
  if (capped) markdown = truncateBytes(markdown, FETCH_MAX_PAGE_BYTES);
  if (full) return { url: pageUrl, title, totalBytes, capped, markdown, rendered: markdown };
  const { chunkCount, results } = answerQueries(markdown, queries, top);
  const out = { url: pageUrl, title, totalBytes, capped, chunkCount, results };
  return { ...out, rendered: renderFetch(out) };
}

// ─── close-tab ──────────────────────────────────────────────────
//
// window.close() is ignored for tabs a script did not open, so agents had no
// way to clean up after new-tab/new-window. Closing a tab this daemon did not
// open needs --force (it is the user's); another agent's tab is always
// refused. Closing the active tab leaves NO active tab: the next verb errors
// instead of silently driving whatever tab happens to be first.
register('closeTab', async (ctx, args, opts) => {
  const selector = args[0] !== undefined ? String(args[0]) : '';
  const force = opts.force === true || opts.force === 'true';
  if (ctx.bridgeMode) {
    const bridge = requireBridge(ctx);
    let tab: TabIdentity | null = null;
    let id: string;
    let chromeTabId: number;
    if (selector) {
      tab = await resolveBridgeTab(ctx, selector);
      id = tab.id;
      chromeTabId = tab.chromeTabId!;
    } else {
      const controlled = bridge.controlledTabId;
      if (controlled === null || !ctx.activePageId) throw noActiveTabError();
      id = ctx.activePageId;
      chromeTabId = controlled;
    }
    const owner = tab?.controlledBy;
    if (owner && !owner.self) {
      throw new DaemonError(`${describeTab(tab!)} is controlled by another ghax agent (bridge port ${owner.port}). Refusing to close it.`, 4);
    }
    if (!ctx.openedTabs.has(id) && !force) {
      throw new DaemonError(`${tab ? describeTab(tab) : id} was not opened by this daemon (new-tab/new-window); it is the user's tab. Pass --force to close it anyway.`, 1);
    }
    const { owner: peer, conn } = tab ? connForTab(ctx, tab) : { owner: null, conn: verbBridge(ctx) };
    const ownTab = chromeTabId === (peer === null ? bridge.controlledTabId : bridge.controlledTabOf(peer));
    try {
      await conn.sendControl({ action: 'close-tab', tabId: chromeTabId });
    } catch (err) {
      if (err instanceof Error && /unknown control action/.test(err.message)) {
        err.message += " — the bridge extension predates close-tab; run 'ghax bridge reload'";
      }
      if (tab) throw withTabIdentity(err, tab);
      throw err;
    }
    // Nothing to re-assert on reconnect: the controlled tab is gone.
    if (ownTab) conn.setDesiredControl({ action: 'stop' });
    return afterClose(ctx, id);
  }
  let targetId: string;
  if (selector) {
    targetId = resolveTabSelector(selector, await listCdpTabs(ctx), ctx.lastTabListing).id;
  } else {
    if (!ctx.activePageId) throw noActiveTabError();
    targetId = ctx.activePageId;
  }
  if (!ctx.openedTabs.has(targetId) && !force) {
    throw new DaemonError(`tab ${targetId} was not opened by this daemon (new-tab/new-window); it is the user's tab. Pass --force to close it anyway.`, 1);
  }
  for (const p of await allPages(ctx)) {
    if ((await pageTargetId(p)) === targetId) {
      await p.close();
      return afterClose(ctx, targetId);
    }
  }
  throw new DaemonError(`tab ${targetId} is already closed. Run 'ghax tabs'.`, 3);
});

function afterClose(ctx: Ctx, id: string): { closed: string; active: string | null } {
  ctx.openedTabs.delete(id);
  if (ctx.activePageId === id) {
    setActiveTab(ctx, null);
    ctx.activeTabClosed = true;
  }
  return { closed: id, active: ctx.activePageId };
}

const NEW_TARGET_TIMEOUT_MS = 10_000;
/** The first page after a cold start needs a new process, >10 s on a busy Mac. */
const BRIDGE_NEW_TAB_TIMEOUT_MS = 30_000;

/**
 * Open a background tab (`newTab`, in an existing window) or a background
 * window (`newWindow`) and make it this daemon's active tab. Neither raises a
 * window nor changes the user's active tab: that is what lets several agents
 * share the user's browser while the user keeps working in it.
 */
async function openBackgroundTab(
  ctx: Ctx, verb: 'newTab' | 'newWindow', url: string, windowId: number | null,
): Promise<Record<string, unknown>> {
  if (ctx.bridgeMode) {
    const bridge = verbBridge(ctx);
    const ack = await bridge.sendControl(verb === 'newWindow'
      ? { action: 'new-window', url }
      : { action: 'new-tab', url, ...(windowId === null ? {} : { windowId }) }, BRIDGE_NEW_TAB_TIMEOUT_MS);
    const tab = ack.result as Partial<BridgeTab> | undefined;
    if (!tab || typeof tab.id !== 'number') {
      throw new Error(`${verb}: extension did not return the new tab. If it predates new-tab, run 'ghax bridge reload'.`);
    }
    bridge.setDesiredControl({ action: 'control-tab', tabId: tab.id, focus: false, quiet: true });
    const who = bridgeIdentity(ctx, ack.instanceId ?? bridge.instanceId);
    const id = composeTabId(who.alias, tab.id);
    setActiveTab(ctx, id);
    ctx.openedTabs.add(id);
    // index 0: a new tab is in no listing yet, so it has no `#n`.
    return tabResult({
      index: 0, id, chromeTabId: tab.id, browser: who.browser, profile: who.profile,
      windowId: typeof tab.windowId === 'number' ? tab.windowId : null,
      title: tab.title ?? '', url: tab.url ?? url, active: true,
    });
  }
  if (windowId !== null) {
    // Target.createTarget has no window parameter: a CDP tab lands in the
    // browser's last active window.
    throw new Error('new-tab --window is bridge-only. Over CDP the tab opens in the last active window; drop --window.');
  }
  const browser = ctx.browser;
  if (!browser) throw new Error(`${verb}: no browser available`);
  const context = browser.contexts()[0];
  if (!context) throw new Error(`${verb}: no browser context available`);
  const cdpSession = traceSend(await browser.newBrowserCDPSession());
  try {
    // Match the page by the targetId createTarget returns, never "the next
    // page event": a tab another agent, the user or a popup opens in the same
    // moment would otherwise become this daemon's tab. `background: true`
    // keeps the new tab inactive (and, with newWindow, the window unfocused).
    const { targetId } = await cdpSession.send('Target.createTarget', {
      url,
      newWindow: verb === 'newWindow',
      background: true,
    }) as { targetId: string };
    const newPage = await waitForTargetPage({
      pages: () => context.pages(),
      targetIdOf: pageTargetId,
      nextPage: (ms) => context.waitForEvent('page', { timeout: ms }),
    }, targetId, NEW_TARGET_TIMEOUT_MS);
    // Let the initial nav settle so the caller sees the real URL, not
    // about:blank, when they read the returned object.
    await newPage.waitForLoadState('domcontentloaded', { timeout: 5_000 }).catch(() => undefined);
    const id = (await pageTargetId(newPage)) ?? '';
    if (id) ctx.openedTabs.add(id);
    // Auto-lock this tab as the active one so subsequent commands land
    // in it without an extra `ghax tab` step.
    // Same refs-invalidation rule as the `tab` handler.
    setActiveTab(ctx, id);
    await instrumentPage(ctx, newPage);
    return tabResult({
      index: 0, id, chromeTabId: null, browser: displayBrand(ctx.browserKind), profile: NO_PROFILE,
      windowId: null, url: newPage.url(), title: await pageTitle(newPage), active: true,
    });
  } finally {
    await cdpSession.detach().catch(() => undefined);
  }
}

// ─── Downloads ─────────────────────────────────────────────────
//
// Without `noDefaults`, Playwright's `connectOverCDP` rewrote the profile's
// download settings on context init (`allowAndName` into its temp
// `playwright-artifacts-*` dir, so files landed as extension-less GUIDs) and
// the daemon had to undo it after attach and after every new window. Since
// Playwright 1.60, `noDefaults: true` leaves the browser's own setting alone
// (acceptDownloads 'internal-browser-default'; crBrowser skips
// setDownloadBehavior), so the daemon now makes ONE call at attach, on its
// own long-lived browser session: `allow` into `--downloads-dir` when one was
// given, else the browser's `default`, and in both cases `eventsEnabled` so
// `Browser.downloadWillBegin/Progress` feed this verb. 'allow' (not
// 'allowAndName') keeps the site-suggested name and Chromium's own
// `name (1).ext` de-duping.
register('downloads', async (ctx, _args, opts) => {
  const n = typeof opts.last === 'number' ? opts.last : Number(opts.last ?? 20);
  const limit = Number.isFinite(n) && n > 0 ? n : 20;
  const items = ctx.downloads.last(limit).map((d) => ({
    guid: d.guid,
    url: d.url,
    filename: d.suggestedFilename,
    finalPath: d.finalPath,
    state: d.state,
    totalBytes: d.totalBytes,
    receivedBytes: d.receivedBytes,
    startedAt: new Date(d.startedAt).toISOString(),
    updatedAt: new Date(d.updatedAt).toISOString(),
  }));
  return { downloadsDir: ctx.downloadsDir, count: items.length, downloads: items };
});

register('goto', async (ctx, args, opts) => {
  const url = String(args[0] ?? '');
  if (!url) throw new Error('Usage: goto <url>');
  markDelivered();
  if (ctx.bridgeMode) {
    clearSnapshotRefs(ctx, 'the tab navigated (goto)');
    const result = await bridgeGoto(verbBridge(ctx), url);
    // --stable turns goto into "navigate AND wait for the SPA to settle",
    // which is what most callers actually want before their first read.
    if (opts.stable) {
      const stability = await waitForStability(ctx, {
        timeoutMs: opts.timeout !== undefined ? Number(opts.timeout) : undefined,
        quietMs: opts.quiet !== undefined ? Number(opts.quiet) : undefined,
        minNodes: opts['min-nodes'] !== undefined ? Number(opts['min-nodes']) : undefined,
      });
      return { ...result, stable: stability.stable, stableReason: stability.reason };
    }
    return result;
  }
  const page = await activePage(ctx);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  if (opts.stable) {
    const expr = stabilityExpression({
      quietMs: opts.quiet !== undefined ? Number(opts.quiet) : 500,
      timeoutMs: opts.timeout !== undefined ? Number(opts.timeout) : 10_000,
      minNodes: opts['min-nodes'] !== undefined ? Number(opts['min-nodes']) : 0,
      selector: null,
    });
    const stability = await page.evaluate(expr) as StabilityResult;
    return {
      url: page.url(),
      title: await pageTitle(page),
      stable: stability.stable,
      stableReason: stability.reason,
    };
  }
  return { url: page.url(), title: await pageTitle(page) };
});

// History navigation waits on `commit`, not `domcontentloaded`: when
// Chromium restores the target entry from the back/forward cache it fires
// `pageshow`, never a fresh `DOMContentLoaded`, so a `domcontentloaded` wait
// would block until goBack's 30s default timeout every time bfcache kicks in
// — stalling the RPC (and, under the suite's no-timeout client, the whole
// run). `commit` resolves as soon as the history navigation commits, which
// happens for both fresh loads and bfcache restores. The explicit timeout is
// a backstop so no pathological navigation can ever wedge the daemon.
interface HistoryNavResult {
  url: string;
  outcome?: 'succeeded' | 'unknown' | 'concurrent-navigation';
  note?: string;
}

/**
 * Bridge-mode history navigation (`back`/`forward`) with reconnect
 * RECONCILIATION rather than blind replay.
 *
 * These verbs are unsafe to auto-replay: re-running re-reads `currentIndex`
 * and can step a second entry (`daemon.ts` — the classic off-by-one). But
 * "report outcome unknown" is needlessly pessimistic when the browser can
 * simply be *asked* where it ended up. So we capture the source and target
 * entry ids up front, and if the connection drops mid-navigation we wait for
 * resume and compare actual history:
 *   current == target → the navigation committed → **succeeded**
 *   current == source → it never committed → **unknown** (caller may retry)
 *   neither           → something else navigated → **concurrent-navigation**
 * A fixed target id, never `currentIndex`, so the reconcile itself can't
 * double-step.
 */
async function bridgeHistoryNav(ctx: Ctx, direction: -1 | 1): Promise<HistoryNavResult> {
  const bridge = verbBridge(ctx);
  const history = await bridge.send('Page.getNavigationHistory') as {
    currentIndex?: number; entries?: Array<{ id: number; url: string }>;
  };
  const index = history.currentIndex ?? 0;
  const sourceId = history.entries?.[index]?.id ?? null;
  const target = history.entries?.[index + direction];
  clearSnapshotRefs(ctx, 'the tab navigated (history)');
  if (!target) {
    // No entry that way — a no-op, honestly reported.
    return { url: String(await bridgeEvaluate(bridge, 'location.href').catch(() => '')), outcome: 'succeeded' };
  }
  try {
    await bridge.send('Page.navigateToHistoryEntry', { entryId: target.id });
    return { url: target.url, outcome: 'succeeded' };
  } catch (err) {
    if (!(err instanceof BridgeInterrupted)) throw err;
    // Dropped mid-navigation. Wait for the session back, then reconcile.
    await bridge.bridge.waitForResumeOf(err, direction < 0 ? 'back' : 'forward');
    const after = await bridge.send('Page.getNavigationHistory') as {
      currentIndex?: number; entries?: Array<{ id: number; url: string }>;
    };
    const nowId = after.entries?.[after.currentIndex ?? 0]?.id ?? null;
    const nowUrl = after.entries?.[after.currentIndex ?? 0]?.url ?? '';
    if (nowId === target.id) return { url: target.url, outcome: 'succeeded' };
    if (nowId === sourceId) {
      return { url: nowUrl, outcome: 'unknown', note: 'navigation did not commit before the connection dropped; safe to retry.' };
    }
    return { url: nowUrl, outcome: 'concurrent-navigation', note: 'the page navigated elsewhere while the connection was dropped.' };
  }
}

register('back', async (ctx) => {
  markDelivered();
  if (ctx.bridgeMode) return await bridgeHistoryNav(ctx, -1);
  const page = await activePage(ctx);
  await page.goBack({ waitUntil: 'commit', timeout: 15_000 }).catch(() => undefined);
  return { url: page.url() };
});

register('forward', async (ctx) => {
  markDelivered();
  if (ctx.bridgeMode) return await bridgeHistoryNav(ctx, 1);
  const page = await activePage(ctx);
  await page.goForward({ waitUntil: 'commit', timeout: 15_000 }).catch(() => undefined);
  return { url: page.url() };
});

register('reload', async (ctx) => {
  markDelivered();
  if (ctx.bridgeMode) {
    const bridge = verbBridge(ctx);
    await bridge.send('Page.reload', {});
    clearSnapshotRefs(ctx, 'the tab reloaded');
    return { url: String(await bridgeEvaluate(bridge, 'location.href').catch(() => '')) };
  }
  const page = await activePage(ctx);
  await page.reload({ waitUntil: 'domcontentloaded' });
  return { url: page.url() };
});

/**
 * `eval --no-wait`: the code runs on a zero-delay timer inside the page, so
 * the verb returns before it starts. Indirect eval keeps eval's expression-or-
 * statements behaviour; a throw or a rejected promise goes to console.error
 * (visible in `ghax console`) instead of being lost. A page CSP without
 * 'unsafe-eval' blocks the inner eval and logs that to the console too.
 */
function noWaitExpression(js: string): string {
  return `(() => {
    const src = ${JSON.stringify(js)};
    const fail = (e) => console.error('ghax eval --no-wait:', e && e.stack ? e.stack : e);
    setTimeout(() => {
      try {
        const r = (0, eval)(src);
        if (r && typeof r.then === 'function') r.then(undefined, fail);
      } catch (e) { fail(e); }
    }, 0);
    return true;
  })()`;
}

register('eval', async (ctx, args, opts) => {
  const js = String(args[0] ?? '');
  if (!js) throw new Error('Usage: eval <js> [--timeout <ms>] [--no-wait]');
  let timeoutMs: number | undefined;
  if (opts.timeout !== undefined) {
    const raw = opts.timeout;
    timeoutMs = typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : NaN;
    if (typeof raw === 'string' && raw.trim() === '') timeoutMs = NaN;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new DaemonError(`eval: --timeout needs a positive number of milliseconds, got '${String(opts.timeout)}'`, 2);
    }
  }
  const noWait = opts['no-wait'] === true || opts.noWait === true;
  const code = noWait ? noWaitExpression(js) : js;
  markDelivered();
  let result: unknown;
  if (ctx.bridgeMode) {
    if (!ctx.bridge) throw new Error('bridge not initialized');
    // Pinned to the main frame's live context, with a stale-context self-heal
    // — the bridge-side counterpart of the CDP path's evalWithNavRetry below.
    // timeoutMs replaces the bridge's 30 s default for this one call.
    result = await bridgeEval(ctx, code, timeoutMs);
  } else {
    const page = await activePage(ctx);
    // Navigation in flight when eval lands will destroy the execution
    // context mid-call. Wait for the next load state once and retry before
    // giving up — matches what a human would do manually.
    const run = evalWithNavRetry(page, code);
    if (timeoutMs === undefined) {
      result = await run;
    } else {
      // Playwright's evaluate has no deadline of its own, so --timeout is a
      // race. The page code keeps running after we give up on it.
      let timer: NodeJS.Timeout | undefined;
      try {
        result = await Promise.race([
          run,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`eval: timed out after ${timeoutMs}ms — the code may still be running in the page`)),
              timeoutMs,
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      run.catch(() => undefined);
    }
  }
  if (noWait) return { ok: true, dispatched: true };
  // --max-bytes caps the stringified result so an accidental
  // `document.body.innerText` on a heavy page can't blow out the
  // LLM operator's context window. Measured in UTF-8 bytes, not
  // characters. When it trips we wrap the response so the caller
  // can see what happened; when it doesn't trip we return the
  // value unchanged (zero shape change for scripts that already
  // expect the raw value).
  const maxBytesRaw = opts['max-bytes'] ?? opts.maxBytes;
  const maxBytes = maxBytesRaw !== undefined ? Number(maxBytesRaw) : null;
  if (maxBytes !== null && Number.isFinite(maxBytes) && maxBytes > 0) {
    const serialized = typeof result === 'string' ? result : JSON.stringify(result) ?? '';
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > maxBytes) {
      // Slice in bytes — Buffer handles multi-byte UTF-8 correctly.
      const truncated = Buffer.from(serialized, 'utf8').subarray(0, maxBytes).toString('utf8');
      return { value: truncated, truncated: true, originalBytes: bytes };
    }
  }
  return result;
});

// ─── try — live-injection fix-preview ──────────────────────────
//
// Composable wrapper over page.evaluate + page.screenshot for the
// "mutate the live page, measure, maybe screenshot" loop. Revert
// semantics are trivial: reload the page. Any in-memory DOM/CSS
// mutation dies with navigation.
//
// Trust model matches `ghax eval`: the JS is supplied by the operator
// on their own shell, runs in their own browser. No external input.
//
// opts:
//   js        positional[0] — function body (use `return` for a value)
//   css       --css          — appended as <style class="ghax-try">
//   selector  --selector     — binds document.querySelector(sel) as `el`
//   measure   --measure      — expression evaluated AFTER the mutation;
//                              its return value wins over the js return.
//   shot      --shot <path>  — screenshot written at path (viewport only)
register('try', async (ctx, args, opts) => {
  const page = await activePage(ctx);
  const js = args[0] ? String(args[0]) : null;
  const css = (opts.css as string | undefined) ?? null;
  const selector = (opts.selector as string | undefined) ?? null;
  const measure = (opts.measure as string | undefined) ?? null;
  const shotPath = (opts.shot as string | undefined) ?? null;

  if (!js && !css && !measure && !shotPath) {
    throw new Error('Usage: try [<js>] [--css <rules>] [--selector <sel>] [--measure <expr>] [--shot <path>]');
  }

  // 1. Inject CSS as a tagged <style> node — easy to find/remove later.
  if (css) {
    await page.evaluate((cssText) => {
      const style = document.createElement('style');
      style.className = 'ghax-try';
      style.textContent = cssText;
      document.head.appendChild(style);
    }, css);
  }

  // 2. Run user JS. Wrap in an IIFE as a string so that `return` at the
  // top level works. Bare expressions auto-get `return (...)` so both
  // forms do the right thing:
  //     ghax try '1+2'                         → value: 3
  //     ghax try 'el.style.color="red"; return el.textContent'
  // If --selector is passed, the IIFE binds the match as `el`.
  let value: unknown = null;
  if (js) {
    const body = js.includes('return') ? js : `return (${js})`;
    const sourceWithBinding = selector
      ? `(() => { const el = document.querySelector(${JSON.stringify(selector)}); ${body} })()`
      : `(() => { ${body} })()`;
    value = await page.evaluate(sourceWithBinding);
  }

  // 3. --measure runs AFTER the mutation so you can observe the effect.
  if (measure) {
    value = await page.evaluate(measure);
  }

  // 4. Optional screenshot.
  let shot: string | undefined;
  if (shotPath) {
    await page.screenshot({ path: shotPath, fullPage: false });
    shot = shotPath;
  }

  return { value, ...(shot ? { shot } : {}) };
});

register('text', async (ctx, _args, opts) => {
  const selector = (opts.selector as string | undefined) ?? null;
  // --skip/--length paginate the returned string. The daemon still
  // pulls full innerText — the win is on the wire, which is where
  // the operator's context budget lives. Pagination uses code-unit
  // offsets to match JavaScript's substring semantics; if/when a
  // field report complains about emoji-splitting we'll switch to
  // grapheme segmentation.
  const skip = opts.skip !== undefined ? Math.max(0, Number(opts.skip)) : 0;
  const lengthRaw = opts.length !== undefined ? Number(opts.length) : null;
  const length = lengthRaw !== null && Number.isFinite(lengthRaw) && lengthRaw > 0 ? lengthRaw : null;
  let text: string;
  let possiblyIncomplete = false;
  if (ctx.bridgeMode) {
    const bridge = verbBridge(ctx);
    if (opts.stable) await waitForStability(ctx, { selector });
    const read = async (): Promise<string> => {
      if (selector) {
        return String(await bridgeEval(ctx, `(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) throw new Error('Selector not found: ' + ${JSON.stringify(selector)});
          return el.innerText;
        })()`));
      }
      return await bridgeText(bridge);
    };
    text = await read();
    // A tiny read while the page is visibly still settling is the classic
    // "got only the nav shell" failure. One bounded retry after a short
    // stability wait; if it's still small, return it and SAY SO rather than
    // failing — a genuinely sparse page must not become an error.
    if (!opts.stable && opts['no-retry'] !== true && looksSuspiciouslyEmpty(ctx, text.trim().length, 40)) {
      await waitForStability(ctx, { quietMs: 500, timeoutMs: 1500, selector });
      text = await read();
      if (text.trim().length < 40) possiblyIncomplete = true;
    }
  } else {
    const page = await activePage(ctx);
    if (selector) {
      text = await page.locator(selector).first().innerText();
    } else {
      // Same nav-in-flight retry as `eval` — heavy pages with still-running
      // XHR-driven navigation will trip `Execution context was destroyed`
      // the first time around; waiting for the next load event and
      // retrying once rescues the operator from a spurious failure.
      text = (await evalWithNavRetry(page, 'document.body.innerText')) as string;
    }
  }
  if (skip > 0 || length !== null) {
    const end = length !== null ? skip + length : undefined;
    text = text.slice(skip, end);
  }
  // Normal path returns a bare string — unchanged shape, byte-identical
  // output. Only the suspicious case returns the annotated object, and
  // printResult/output.rs render `{text}` exactly like a bare string, so
  // stdout is still identical; the warning goes to stderr.
  if (possiblyIncomplete) {
    return {
      text,
      possiblyIncomplete: true,
      note: 'read returned very little while the page was still settling — it may be incomplete. Retry with `--stable`, or pass `--no-retry` to silence this.',
    };
  }
  return text;
});

// Bridge-mode-only: point the extension at a tab without a popup click.
// Backs `ghax attach --extension --control-active` (via env) and the
// standalone `ghax bridge control [--active | --tab-id N | --stop]`.
register('bridge.control', async (ctx, _args, opts) => {
  if (!ctx.bridgeMode || !ctx.bridge) {
    throw new Error('bridge.control requires bridge mode — start with `ghax attach --extension`');
  }
  const mode = String(opts.mode ?? '');
  let target: ControlTarget;
  if (mode === 'active') {
    target = { action: 'control-active' };
  } else if (mode === 'stop') {
    target = { action: 'stop' };
  } else if (mode === 'tab') {
    const raw = opts.tabId ?? opts['tab-id'];
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      throw new Error('bridge.control tab mode requires --tab-id <#n | id | chrome-tab-id>');
    }
    // Same resolution as `ghax tab`: #n, full id, or an unambiguous number.
    const tab = await resolveBridgeTab(ctx, String(raw));
    // Background, like `ghax tab`: never raise a window or move the user's
    // active tab. `quiet` is for extensions that predate `focus`.
    const ack = await controlResolvedTab(ctx, tab, { focus: false, quiet: true });
    setActiveTab(ctx, tab.id);
    return { ok: ack.ok, tabId: tab.id, chromeTabId: tab.chromeTabId, browser: tab.browser, profile: tab.profile, title: tab.title };
  } else {
    throw new Error(`bridge.control: unknown mode '${mode}' (expected active | tab | stop)`);
  }
  const ack = await verbBridge(ctx).sendControl(target);
  // String ids since tab identity; chromeTabId keeps the raw number.
  return {
    ok: ack.ok,
    tabId: ack.tabId === null ? null : bridgeTabId(ctx, ack.tabId, ack.instanceId),
    chromeTabId: ack.tabId,
  };
});

// `ghax bridge reload` — ask the connected extension to reload itself, so a
// fresh `git pull` + `npm run build` (new manifest, new background.js, new
// extension/build-info.js) takes effect with no manual click in
// edge://extensions. Needed because the service worker caches build-info.js
// for its own lifetime (see getBuildInfo() in extension/background.js) — a
// worker that booted before the file existed keeps reporting stale/no
// provenance until it reloads.
register('bridge.reload', async (ctx, _args, opts) => {
  if (!ctx.bridgeMode || !ctx.bridge) {
    throw new Error('bridge.reload requires bridge mode — start with `ghax attach --extension`');
  }
  const bridge = ctx.bridge;
  const before = bridge.extensionInfo;
  const reloaded = verbBridge(ctx).instanceId;
  if (!before || !reloaded) {
    throw new Error('bridge.reload: no extension connected — run `ghax attach --extension` first');
  }
  const timeoutMs = Number(opts.timeoutMs ?? opts.timeout) || 30_000;
  const startedAt = Date.now();

  // Set up the "it came back" wait BEFORE sending the reload request, so a
  // reload that lands faster than this promise is wired can't be missed.
  // Another bound peer's hello (under `all`) is not this reload coming back.
  const reconnected = bridge.waitForHello(reloaded, timeoutMs).catch(() => {
    throw new Error(
      `bridge.reload: extension did not reconnect within ${timeoutMs}ms — check that the browser `
      + 'is still running and the ghax bridge extension shows up in edge://extensions.',
    );
  });

  // The ack timeout is short and independent of `timeoutMs`: the extension
  // acks BEFORE calling chrome.runtime.reload() (extension/background.js), so
  // a slow ack means the extension doesn't understand the message at all
  // (too old), not that the reload itself is taking a while.
  //
  // Two distinct failure shapes both mean "too old", verified live against a
  // real pre-this-feature extension: a very old build that predates the
  // `control` handler entirely just never answers → `sendControl` times out.
  // A merely-slightly-older build already has handleControl's catch-all
  // `else { throw new Error('unknown control action: ...') }` and answers
  // IMMEDIATELY with `{ok:false, error:'unknown control action: reload'}` —
  // which rejects here just as fast, with no "timed out" in the message.
  try {
    const ack = await bridge.sendControl({ action: 'reload' }, 5_000, { peer: reloaded });
    if (!ack.ok) throw new Error('extension refused the reload request');
  } catch (err) {
    const msg = (err as Error)?.message ?? String(err);
    if (/timed out/i.test(msg) || /unknown control action/i.test(msg)) {
      // Deliberately doesn't spell "edge://" / "chrome://" — bridgeError()
      // below pattern-matches those substrings to append an UNRELATED
      // "point the bridge at a normal tab" hint (verified live: it fired on
      // this exact message before this was reworded).
      throw new Error(
        'bridge.reload: extension did not acknowledge — it may be too old to support reload. '
        + "Reload it once by hand in your browser's extensions manager, then retry.",
      );
    }
    throw err;
  }

  const after = await reconnected;
  return { ok: true, before, after, durationMs: Date.now() - startedAt };
});

// `ghax bridge instances` — the inventory that turns "why did my session just
// die" into a five-second diagnosis: which browsers are connected, which one
// is driving, and whether ownership has been flapping.
register('bridge.instances', async (ctx) => {
  if (!ctx.bridgeMode || !ctx.bridge) {
    throw new Error('bridge.instances requires bridge mode — start with `ghax attach --extension`');
  }
  return {
    // This daemon's own bridge port — lets a caller (e.g. `ghax bridge
    // reload`'s multi-agent guard) tell "a tab controlledBy me" from
    // "controlledBy some other agent's daemon".
    port: ctx.bridge.port,
    state: ctx.bridge.state,
    boundInstanceId: ctx.bridge.boundInstanceId,
    livelockSuspected: ctx.bridge.livelockSuspected,
    // Exactly one instance is the one verbs act on; under `all` several are bound.
    instances: ctx.bridge.instances().map((i) => ({ ...i, active: i.instanceId === ctx.bridge!.boundInstanceId })),
  };
});

// `ghax bridge stats` — per-method counters for every CDP command relayed
// through the extension since attach (or the last --reset). The first place to
// look when a bridge verb feels slow: the relay hop dominates, so call count is
// usually the whole story.
register('bridge.stats', async (ctx, _args, opts) => {
  if (!ctx.bridgeMode || !ctx.bridge) {
    throw new DaemonError(
      'bridge stats requires bridge mode (`ghax attach --extension`). On the CDP transport, add --trace to a command for its CDP call count.',
      2,
    );
  }
  const snap = ctx.bridge.stats();
  if (opts.reset === true) ctx.bridge.resetStats();
  return { since: snap.since, reset: opts.reset === true, methods: snap.methods };
});

// `ghax bridge use <id|browser|label>` — explicit takeover. Rebinding happens
// over live sockets (a `role` message), so neither side disconnects.
register('bridge.use', async (ctx, args, opts) => {
  if (!ctx.bridgeMode || !ctx.bridge) {
    throw new Error('bridge.use requires bridge mode — start with `ghax attach --extension`');
  }
  const selector = String(args[0] ?? opts.instance ?? opts.browser ?? '');
  if (!selector) throw new Error('Usage: ghax bridge use <instance-id|browser|label>');
  const instance = await switchActivePeer(ctx, selector);
  return instance;
});

register('html', async (ctx, args) => {
  const sel = args[0] ? String(args[0]) : null;
  if (ctx.bridgeMode) {
    return bridgeEvaluate(verbBridge(ctx), sel
      ? `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('Selector not found: ' + ${JSON.stringify(sel)}); return el.innerHTML; })()`
      : `document.doctype ? '<!DOCTYPE ' + document.doctype.name + '>' + document.documentElement.outerHTML : document.documentElement.outerHTML`);
  }
  const page = await activePage(ctx);
  if (sel) return await page.locator(sel).first().innerHTML();
  return await page.content();
});

const captureDeps = {
  register,
  bridgeOf: (ctx: Ctx) => (ctx.bridgeMode ? verbBridge(ctx) : null),
  activePage,
  allPages,
  withCdpSession,
};
registerScreenshot({ ...captureDeps, resolveBridgeTarget, resolveRef });
registerWindow(captureDeps);

// ─── xpath / box — utility queries ─────────────────────────────
//
// XPath itself is already usable with every selector-accepting command
// via Playwright's native `xpath=...` prefix (e.g. `ghax click
// 'xpath=//button[@id="submit"]'`). This handler is the *query* form:
// list every matching element with its text, tag, and bounding box so
// you can preview what your expression hit before acting on it.

register('xpath', async (ctx, args, opts) => {
  const expr = String(args[0] ?? '');
  if (!expr) throw new Error('Usage: xpath <expression>');
  const limit = opts.limit ? Number(opts.limit) : 50;
  const page = await activePage(ctx);
  // Single page.evaluate instead of per-match CDP round-trips — 50+
  // locator.nth()/textContent()/boundingBox()/evaluate() calls collapse
  // into one. Uses document.evaluate directly; getBoundingClientRect is
  // viewport-relative, same as Playwright's locator.boundingBox().
  const { count, matches } = await page.evaluate(
    ({ expr, limit }: { expr: string; limit: number }) => {
      const result = document.evaluate(
        expr,
        document,
        null,
        XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
        null,
      );
      const count = result.snapshotLength;
      const matches: Array<{
        index: number;
        tag: string;
        text: string;
        box: { x: number; y: number; width: number; height: number } | null;
      }> = [];
      for (let i = 0; i < Math.min(count, limit); i++) {
        const node = result.snapshotItem(i);
        if (!node) continue;
        const el = node as Element;
        const rect = typeof (el as Element).getBoundingClientRect === 'function'
          ? (el as Element).getBoundingClientRect()
          : null;
        const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
        matches.push({
          index: i,
          tag: (el.tagName ?? 'node').toLowerCase(),
          text,
          box: rect && rect.width > 0 && rect.height > 0
            ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
            : null,
        });
      }
      return { count, matches };
    },
    { expr, limit },
  );
  return { count, returned: matches.length, matches };
});

register('box', async (ctx, args) => {
  const target = args[0] ? String(args[0]) : null;
  requireTarget('box', target);
  if (ctx.bridgeMode) {
    try {
      return await bridgeBox(verbBridge(ctx), await resolveBridgeTarget(ctx, target), target);
    } catch (err) {
      if (String((err as Error)?.message ?? err).includes('element not visible')) {
        throw new Error(`${target}: element not visible or not in layout`);
      }
      throw err;
    }
  }
  const page = await activePage(ctx);
  const locator = await resolveRef(ctx, target, page);
  const box = await locator.first().boundingBox();
  if (!box) throw new Error(`${target}: element not visible or not in layout`);
  return box;
});

/**
 * Budget fields for a snapshot RPC result. `count` is what was printed;
 * `totalRefs` is every ref this snapshot found. The ref map holds all of
 * them (the budget cuts only the text), and is replaced by the next
 * snapshot like any other.
 */
function budgetFields(b: BudgetedText): Record<string, unknown> {
  return {
    text: b.text,
    count: b.shownRefs,
    totalRefs: b.totalRefs,
    ...(b.omittedLines > 0 ? { omitted: { refs: b.omittedRefs, lines: b.omittedLines } } : {}),
  };
}

register('snapshot', async (ctx, _args, opts) => {
  const budget = budgetFromOpts(opts);
  // Validate --grep up front so a bad regex fails before any page work.
  grepFromOpts(opts);
  // Read BEFORE snapshotting: a mutation that lands mid-snapshot then shows
  // up as a changed marker next time (a harmless re-snapshot), never as a
  // false "unchanged".
  const marker = await readFreshnessMarker(ctx);
  // An unreadable marker gets a one-off id: its refs then never match any
  // later document, which errs toward "stale", never toward a wrong element.
  const docId = docIdOfMarker(marker) ?? `unknown:${crypto.randomUUID()}`;
  const refAllocator = ctx.refRegistry.forDoc(docId);
  const scope = ctx.refRegistry.scopeOf(docId);
  // Same document as the last snapshot: same scope, and refs stay put.
  const adoptScope = () => {
    if (ctx.snapshotScope && ctx.snapshotScope !== scope) ctx.goneScopes.set(ctx.snapshotScope, 'a snapshot of another document replaced it');
    ctx.snapshotScope = scope;
    ctx.snapshotDocId = docId;
  };
  if (ctx.bridgeMode) {
    const bridge = verbBridge(ctx);
    const selector = (opts.selector as string | undefined) ?? null;
    if (opts.stable) await waitForStability(ctx, { selector });
    const take = () => bridgeSnapshot(bridge, {
      interactive: Boolean(opts.interactive),
      compact: Boolean(opts.compact),
      depth: opts.depth === undefined ? undefined : Number(opts.depth),
      selector: opts.selector as string | undefined,
      cursorInteractive: Boolean(opts.cursorInteractive),
      dialogScope: !(opts['no-dialog-scope'] || opts.noDialogScope),
      refs: refAllocator,
    });
    let result = await take();
    // Same suspicious-empty guard as `text`: almost no refs while the page is
    // still settling usually means we snapshotted the nav shell.
    let possiblyIncomplete = false;
    if (!opts.stable && opts['no-retry'] !== true && looksSuspiciouslyEmpty(ctx, result.count, 3)) {
      await waitForStability(ctx, { quietMs: 500, timeoutMs: 1500, selector });
      result = await take();
      if (result.count < 3) possiblyIncomplete = true;
    }
    ctx.refs.clear();
    ctx.bridgeRefs = result.refs;
    adoptScope();
    // Only a whole-page snapshot may vouch for "unchanged since": after a
    // --selector or modal snapshot the ref map holds that subtree only, and
    // batch skipping its re-snapshot would turn any ref outside it into
    // "not found".
    ctx.lastSnapshotMarker = result.scoped ? null : marker;
    let annotatedPath: string | null = null;
    if (opts.annotate) {
      annotatedPath = (opts.output as string) || `/tmp/ghax-annotated-${Date.now()}.png`;
      await annotateBridgeScreenshot(bridge, result.refs, annotatedPath);
    }
    return {
      scope,
      ...budgetFields(applySnapshotBudget(applyGrep(result.text.split('\n'), opts), budget)),
      ...(annotatedPath ? { annotatedPath } : {}),
      ...(possiblyIncomplete ? {
        possiblyIncomplete: true,
        note: 'snapshot found almost nothing while the page was still settling — it may be incomplete. Retry with `--stable`.',
      } : {}),
    };
  }
  const page = await activePage(ctx);
  const result = await takeSnapshot(page, {
    interactive: Boolean(opts.interactive),
    compact: Boolean(opts.compact),
    depth: opts.depth === undefined ? undefined : Number(opts.depth),
    selector: opts.selector as string | undefined,
    cursorInteractive: Boolean(opts.cursorInteractive),
    // Default-on dialog scoping; callers opt out with --no-dialog-scope,
    // which the arg parser surfaces as `no-dialog-scope: true`.
    dialogScope: !(opts['no-dialog-scope'] || opts.noDialogScope),
    refs: refAllocator,
  });
  ctx.refs = result.refs;
  adoptScope();
  ctx.lastSnapshotMarker = result.scoped ? null : marker; // see the bridge branch


  let annotatedPath: string | null = null;
  if (opts.annotate) {
    annotatedPath = (opts.output as string) || `/tmp/ghax-annotated-${Date.now()}.png`;
    await annotateScreenshot(page, result.refs, annotatedPath);
  }

  return {
    scope,
    ...budgetFields(applySnapshotBudget(applyGrep(result.text.split('\n'), opts), budget)),
    ...(annotatedPath ? { annotatedPath } : {}),
  };
});

// find-el scores the snapshot verb's own output, so it works on both
// transports and adds no ariaSnapshot call site (invariant 3).
registerFindEl({
  register,
  snapshot: (ctx, o) => handlers.get('snapshot')!(ctx, [], o),
  fail: (message, exitCode, hint) => Object.assign(new DaemonError(message, exitCode), hint ? { hint } : {}),
});

async function annotateBridgeScreenshot(
  bridge: BridgeConn,
  refs: Map<string, BridgeRef>,
  outPath: string,
): Promise<void> {
  const boxes: Array<{ ref: string; x: number; y: number; width: number; height: number }> = [];
  for (const [ref, entry] of refs) {
    try {
      boxes.push({ ref, ...(await bridgeBox(bridge, entry)) });
    } catch {
      // Hidden/off-layout refs are omitted, matching the Playwright path.
    }
  }
  await bridgeEvaluate(bridge, `(() => {
    document.getElementById('__ghax_annotate__')?.remove();
    const data = ${JSON.stringify(boxes)};
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = '__ghax_annotate__';
    const w = Math.max(document.documentElement.scrollWidth, innerWidth);
    const h = Math.max(document.documentElement.scrollHeight, innerHeight);
    svg.setAttribute('width', String(w)); svg.setAttribute('height', String(h));
    svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
    svg.style.cssText = 'position:absolute;top:0;left:0;z-index:2147483647;pointer-events:none';
    for (const b of data) {
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      for (const [k,v] of Object.entries({x:b.x,y:b.y,width:b.width,height:b.height})) rect.setAttribute(k, String(v));
      rect.setAttribute('fill','rgba(255,0,0,.08)'); rect.setAttribute('stroke','#e00'); rect.setAttribute('stroke-width','2');
      svg.appendChild(rect);
      const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      label.setAttribute('x', String(b.x + 4)); label.setAttribute('y', String(b.y + 14));
      label.setAttribute('font-family','ui-monospace,monospace'); label.setAttribute('font-size','11');
      label.setAttribute('fill','#fff'); label.setAttribute('stroke','#000'); label.setAttribute('stroke-width','3');
      label.setAttribute('paint-order','stroke'); label.textContent = '@' + b.ref; svg.appendChild(label);
    }
    document.body.appendChild(svg);
  })()`);
  try {
    await captureBridgeScreenshot(bridge, outPath, true);
  } finally {
    await bridgeEvaluate(bridge, `document.getElementById('__ghax_annotate__')?.remove()`).catch(() => undefined);
  }
}

async function annotateScreenshot(
  page: Page,
  refs: Map<string, RefEntry>,
  outPath: string,
): Promise<void> {
  // Collect bounding boxes from Playwright locators. Some refs may be off-screen
  // or hidden — skip them rather than fail the whole snapshot.
  const boxes: Array<{ ref: string; x: number; y: number; width: number; height: number }> = [];
  for (const [ref, entry] of refs.entries()) {
    try {
      const box = await entry.locator.first().boundingBox({ timeout: 500 });
      if (box && box.width > 0 && box.height > 0) {
        boxes.push({ ref, ...box });
      }
    } catch {
      // locator missing, off-screen, or timed out
    }
  }

  // Inject an SVG overlay covering the full document, screenshot, then remove it.
  // Using an SVG (not DOM divs) means we don't risk triggering re-layout on
  // React pages that are sensitive to DOM mutations.
  await page.evaluate((data: { boxes: typeof boxes }) => {
    const existing = document.getElementById('__ghax_annotate__');
    if (existing) existing.remove();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = '__ghax_annotate__';
    const docW = Math.max(document.documentElement.scrollWidth, window.innerWidth);
    const docH = Math.max(document.documentElement.scrollHeight, window.innerHeight);
    svg.setAttribute('width', String(docW));
    svg.setAttribute('height', String(docH));
    svg.setAttribute('viewBox', `0 0 ${docW} ${docH}`);
    svg.style.cssText = `position:absolute;top:0;left:0;z-index:2147483647;pointer-events:none;`;
    for (const b of data.boxes) {
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rect.setAttribute('x', String(b.x));
      rect.setAttribute('y', String(b.y));
      rect.setAttribute('width', String(b.width));
      rect.setAttribute('height', String(b.height));
      rect.setAttribute('fill', 'rgba(255,0,0,0.08)');
      rect.setAttribute('stroke', '#e00');
      rect.setAttribute('stroke-width', '2');
      svg.appendChild(rect);

      const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      label.setAttribute('x', String(b.x + 4));
      label.setAttribute('y', String(b.y + 14));
      label.setAttribute('font-family', 'ui-monospace, monospace');
      label.setAttribute('font-size', '11');
      label.setAttribute('fill', '#fff');
      label.setAttribute('stroke', '#000');
      label.setAttribute('stroke-width', '3');
      label.setAttribute('paint-order', 'stroke');
      label.textContent = `@${b.ref}`;
      svg.appendChild(label);
    }
    document.body.appendChild(svg);
  }, { boxes });

  try {
    await page.screenshot({ path: outPath, fullPage: true });
  } finally {
    await page.evaluate(() => {
      const el = document.getElementById('__ghax_annotate__');
      if (el) el.remove();
    });
  }
}

/**
 * Playwright-path parity with the bridge guard (plan 10, settled decision 4).
 * Playwright already refuses natively disabled and covered targets, but on
 * an inherited aria-disabled or an inert ancestor it waits out its whole
 * action timeout. This one evaluate turns that 30 s wait into the same typed
 * BRIDGE_TARGET_NOT_ACTIONABLE the bridge raises. The code name is shared
 * across transports on purpose so callers match one string.
 */
async function playwrightPrecheck(loc: Locator, label: string, kind: 'click' | 'fill', force: boolean): Promise<void> {
  if (force) return;
  const r = await loc.evaluate(actionability, { kind: 'precheck' as const, force: false });
  if (!r.ok) throw notActionableError(label, kind, r);
}

// Click — Playwright's `loc.click()` resolves the moment the trusted mouse
// event has been dispatched. That tells you "the click was sent" but says
// nothing about whether the page reacted. Real-world failure mode: a
// confirm-modal "Save" button accepts the click but doesn't dismiss for
// >1s because the React handler kicks off an async network round-trip
// before unmounting the dialog. Callers see `{ ok: true }` and assume the
// click no-op'd.
//
// Fix: take a cheap before/after observation around the click and report
// whether observable downstream effects happened within a short budget.
// Two signals worth tracking:
//   - dialogDismissed → a visible modal disappeared (count went down)
//   - urlChanged      → location.href changed (navigation/SPA route)
// Both are O(1) DOM queries; the poll loop short-circuits on first signal,
// so the cost is ~one round-trip when the click is effective.
//
// Defaults: observe on, 300ms budget. Opt-outs:
//   --no-observe        → skip entirely (back to old behavior, no extras)
//   --observe-ms <n>    → custom budget (e.g. --observe-ms 1500 for HubSpot
//                          confirm modals that wait on a network save).
register('click', async (ctx, args, opts) => {
  const target = String(args[0] ?? '');
  requireTarget('click', target);
  const observe = opts.observe !== false && opts['no-observe'] !== true;
  // --force skips the actionability guard (covered/disabled/hidden). Works as
  // a batch step opt too: {"cmd":"click","args":["@e3"],"opts":{"force":true}}.
  const force = opts.force === true;
  // --button left|right|middle, --count 1|2|3. A context menu is not a
  // [role=dialog], so the observe loop below needs no change for --button right.
  const { button, count } = parseClickOpts(opts, 'click');
  const observeMs = (() => {
    const raw = opts['observe-ms'] ?? opts.observeMs;
    if (raw === undefined) return 300;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : 300;
  })();

  if (ctx.bridgeMode) {
    const bridge = verbBridge(ctx);
    const ref = await resolveBridgeTarget(ctx, target);
    const readState = async () => bridgeEvaluate(bridge, `(() => {
      const sel = '[role="dialog"], [role="alertdialog"], dialog[open], [aria-modal="true"]';
      const dialogs = [...document.querySelectorAll(sel)].filter((el) => {
        const s = getComputedStyle(el); const r = el.getBoundingClientRect();
        return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      }).length;
      return { dialogs, url: location.href };
    })()`) as Promise<{ dialogs: number; url: string }>;
    const pre = observe ? await readState() : { dialogs: 0, url: '' };
    // One in-page call: guard, scroll into view, and the click point. A
    // covered/disabled/hidden target fails here instead of clicking
    // whatever sits on top of it.
    const { x, y } = await bridgeTargetPoint(bridge, ref, target, force);
    await clickAt((method, params) => bridge.send(method, params), x, y, { button, count });
    if (!observe) return { ok: true };
    const deadline = Date.now() + observeMs;
    let post = pre;
    let urlChanged = false;
    while (Date.now() < deadline) {
      post = await readState().catch(() => post);
      urlChanged = post.url !== pre.url;
      if (urlChanged || post.dialogs < pre.dialogs) break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    post = await readState().catch(() => post);
    urlChanged ||= post.url !== pre.url;
    return {
      ok: true,
      dialogDismissed: post.dialogs < pre.dialogs,
      urlChanged,
      preDialogCount: pre.dialogs,
      postDialogCount: post.dialogs,
      observedMs: observeMs,
    };
  }

  const page = await activePage(ctx);
  const loc = await resolveRef(ctx, target, page);
  await playwrightPrecheck(loc, target, 'click', force);

  const preDialogCount = observe ? await page.locator(MODAL_SEL).count() : 0;
  const preUrl = observe ? page.url() : '';

  const clickOpts = {
    ...(force ? { force: true } : {}),
    ...(button !== 'left' ? { button } : {}),
    ...(count !== 1 ? { clickCount: count } : {}),
  };
  await loc.click(Object.keys(clickOpts).length > 0 ? clickOpts : undefined);

  if (!observe) return { ok: true };

  // Poll for downstream effects. 30ms steps trades a tiny bit of CPU for
  // promptness — most React modal dismissals land in the next animation
  // frame (~16ms), and 30ms means the first poll catches them without a
  // wasted full sleep when the click was instant.
  //
  // Always do a final fresh dialog-count sample after the loop so callers
  // never see stale `postDialogCount`. Without this, a click that
  // navigated AND dismissed a modal would report `urlChanged: true` plus
  // an outdated `postDialogCount` (the pre-navigation count) — confusing.
  const deadline = Date.now() + observeMs;
  let urlChanged = false;
  let postDialogCount = preDialogCount;
  while (Date.now() < deadline) {
    postDialogCount = await page.locator(MODAL_SEL).count();
    if (page.url() !== preUrl) { urlChanged = true; break; }
    if (postDialogCount < preDialogCount) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  // Final sample — covers (a) the early-break-on-urlChanged path where the
  // pre-break sample may now be stale post-navigation and (b) the early-
  // break-on-dismissal path which is already fresh (no extra cost beyond
  // one count() round-trip).
  postDialogCount = await page.locator(MODAL_SEL).count().catch(() => postDialogCount);
  const dialogDismissed = postDialogCount < preDialogCount;

  return {
    ok: true,
    dialogDismissed,
    urlChanged,
    preDialogCount,
    postDialogCount,
    observedMs: observeMs,
  };
});

register('fill', async (ctx, args, opts) => {
  const target = String(args[0] ?? '');
  const value = String(args[1] ?? '');
  requireTarget('fill', target);
  const force = opts.force === true;
  if (ctx.bridgeMode) {
    // Guard (connected, not disabled/inert, not read-only) and the fill run
    // in the same in-page call. No visibility or hit test on purpose: Monaco
    // and hidden-but-scriptable inputs are legitimate fill targets.
    const bridge = verbBridge(ctx);
    // Main world on purpose: the Monaco path needs the page's own globals.
    const handle = await bridgeResolveHandle(bridge, await resolveBridgeTarget(ctx, target), target, 'main');
    let filled;
    try {
      filled = await bridgeGuard(bridge, handle, target, 'fill', force, { args: [value], fn: `function(v) {
        const start = this;
        const container = start.closest?.('.monaco-editor') || start.closest?.('[data-mode-id]');
        const root = container?.classList?.contains('monaco-editor') ? container : (container?.closest?.('.monaco-editor') || container);
        const editors = globalThis.monaco?.editor?.getEditors?.() || [];
        const editor = root && editors.find((ed) => { const node = ed.getDomNode(); return node && (node === root || node.contains(root) || root.contains(node)); });
        if (editor) { editor.setValue(v); return { editor: 'monaco' }; }
        const e = this;
        if (e.getAttribute?.('contenteditable') === 'true') {
          e.focus(); e.textContent = v;
          e.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: v }));
          e.dispatchEvent(new Event('change', { bubbles: true }));
          e.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
          return {};
        }
        const proto = Object.getPrototypeOf(e);
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        e.focus(); if (setter) setter.call(e, v); else e.value = v;
        e.dispatchEvent(new Event('input', { bubbles: true }));
        e.dispatchEvent(new Event('change', { bubbles: true }));
        e.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
        return {};
      }` });
    } finally {
      bridgeReleaseHandle(bridge, handle);
    }
    const result = filled.value as { editor?: string } | undefined;
    return result?.editor === 'monaco' ? { ok: true, editor: 'monaco' } : { ok: true };
  }
  const page = await activePage(ctx);
  const loc = await resolveRef(ctx, target, page);
  await playwrightPrecheck(loc, target, 'fill', force);

  // Monaco path — Datto RMM, Splunk, Grafana, Postman, and GitLab's Web IDE
  // all embed Monaco for script/query editors. Monaco renders its own
  // virtualized text layer; the hidden `textarea.inputarea` only mirrors
  // composition state, it isn't the source of truth, so the native-setter
  // trick below doesn't reach it. The editor's own model API is the
  // reliable way in — `editor.setValue()` updates the model and fires
  // Monaco's own change events, exactly what typing into the editor would
  // trigger downstream.
  const monacoHandled = await loc.evaluate((el, v) => {
    const start = el as HTMLElement;
    const container = start.closest('.monaco-editor') ?? start.closest('[data-mode-id]');
    if (!container) return false;
    const root = container.classList.contains('monaco-editor')
      ? container
      : (container.closest('.monaco-editor') ?? container);
    const monacoGlobal = (window as unknown as {
      monaco?: { editor?: { getEditors?: () => Array<{ getDomNode: () => HTMLElement | null; setValue: (v: string) => void }> } };
    }).monaco;
    const getEditors = monacoGlobal?.editor?.getEditors;
    if (!getEditors || !monacoGlobal?.editor) return false;
    const editors = getEditors.call(monacoGlobal.editor);
    const match = editors.find((ed) => {
      const node = ed.getDomNode();
      return node !== null && (node === root || node.contains(root) || root.contains(node));
    });
    if (!match) return false;
    match.setValue(v);
    return true;
  }, value).catch(() => false);

  if (monacoHandled) return { ok: true, editor: 'monaco' };

  // Framework-safe path. React, Angular, and Material each intercept
  // `value` assignment in a way plain `locator.fill()` doesn't reach:
  //   - React:    tracks the value on a hidden internal property; the
  //               native setter bypasses React's wrapper so a subsequent
  //               'input' event refreshes its synthetic-event bookkeeping.
  //   - Angular:  binds via `(input)`/`(change)` but most validators only
  //               run on 'blur' — we dispatch one at the end.
  //   - Material: often wraps the real <input> inside a host component
  //               with `contenteditable` spans; falls through to the
  //               textContent path when there's no native value setter.
  await loc.evaluate((el, v) => {
    const e = el as HTMLElement;
    // contenteditable path — Material's mat-chip / rich editors land here.
    if (e.getAttribute('contenteditable') === 'true') {
      e.focus();
      e.textContent = v;
      e.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: v }));
      e.dispatchEvent(new Event('change', { bubbles: true }));
      e.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
      return;
    }
    const input = e as HTMLInputElement | HTMLTextAreaElement;
    const proto = Object.getPrototypeOf(input);
    // Invoked as setter.call(input, v) below, so the unbound reference is intended.
    // oxlint-disable-next-line typescript/unbound-method
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    input.focus();
    if (setter) setter.call(input, v);
    else (input as unknown as { value: string }).value = v;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    // Blur triggers Angular's `FormControl.markAsTouched` and most
    // pristine/dirty-based validators. Most sites no-op if the focus
    // never moved, so dispatching an explicit blur is safe.
    input.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
  }, value);
  return { ok: true };
});

// ─── select — companion to fill for dropdowns/comboboxes ───────
//
// "Set a value" means something different depending on what rendered the
// widget, and BUG-1 in the 2026-04-30 Datto RMM field report showed that
// `ghax click` alone can't cover all of them — AntD's `<Select>` in
// particular doesn't open for synthetic pointer events the way a native
// element does. Strategy cascade, cheapest/most-reliable first:
//
//   a. Native <select>            → Playwright's own selectOption().
//   b. AntD <Select>               → React fiber traversal straight to the
//                                    controlled component's onChange. AntD's
//                                    controlled-Select contract is stable
//                                    across versions, so this is more
//                                    robust than fighting its pointer-event
//                                    handling.
//   c. Everything else (react-select, MUI, Headless UI, role=combobox)
//                                  → open via a real click on the trigger,
//                                    then click the matching option —
//                                    including options rendered into a
//                                    portal under <body> rather than as a
//                                    DOM descendant of the trigger.
//
// Each strategy that doesn't apply/succeed records why, so a total failure
// reports what was tried instead of a bare "not found".
register('select', async (ctx, args, opts) => {
  const target = String(args[0] ?? '');
  requireTarget('select', target);

  const indexRaw = opts.index;
  const hasIndex = indexRaw !== undefined && indexRaw !== null && String(indexRaw) !== '';
  const indexNum = hasIndex ? Number(indexRaw) : undefined;
  if (hasIndex && (!Number.isInteger(indexNum) || (indexNum as number) < 0)) {
    throw new Error(`Bad --index "${String(indexRaw)}". Expected a 0-based integer.`);
  }
  const byValueRaw = opts['by-value'] ?? opts.byValue;
  const byValue = byValueRaw !== undefined ? String(byValueRaw) : undefined;
  const text = args[1] !== undefined ? String(args[1]) : undefined;

  if (text === undefined && !hasIndex && byValue === undefined) {
    throw new Error(
      'select needs a value: pass <value> as the 2nd arg, or --index <n>, or --by-value <val>.',
    );
  }

  const page = await activePage(ctx);
  const loc = await resolveRef(ctx, target, page);
  const attempts: string[] = [];

  // ── (a) native <select> ──────────────────────────────────────
  const tag = await loc.evaluate((el) => (el as Element).tagName).catch(() => null);
  if (tag === 'SELECT') {
    try {
      let selected: string[];
      if (byValue !== undefined) {
        selected = await loc.selectOption({ value: byValue });
      } else if (hasIndex) {
        selected = await loc.selectOption({ index: indexNum as number });
      } else {
        // Plain <value> means "by visible text" first (label), falling
        // back to the option's `value` attribute — matches the semantics
        // documented for `ghax select <ref> <value>`.
        try {
          selected = await loc.selectOption({ label: text as string });
        } catch {
          selected = await loc.selectOption(text as string);
        }
      }
      return { ok: true, strategy: 'native', value: selected };
    } catch (err) {
      attempts.push(`native <select>: ${(err as Error)?.message ?? err}`);
    }
  } else {
    attempts.push('native <select>: target is not a <select> element');
  }

  // ── (b) AntD <Select> — React fiber traversal ────────────────
  interface FiberSelectResult {
    ok: boolean;
    value?: unknown;
    matchedBy?: string;
    reason?: string;
  }
  const fiberParams = { text, indexNum, hasIndex, byValue };
  const fiberResult = await loc.evaluate((el, params) => {
    const { text: t, indexNum: idx, hasIndex: hasIdx, byValue: bv } = params as {
      text?: string; indexNum?: number; hasIndex: boolean; byValue?: string;
    };
    const antRoot = (el as HTMLElement).closest('.ant-select');
    if (!antRoot) return { ok: false, reason: 'no .ant-select ancestor' };
    const fiberKey = Object.keys(antRoot).find((k) => k.startsWith('__reactFiber'));
    if (!fiberKey) return { ok: false, reason: '.ant-select found but no React fiber property on it' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let f: any = (antRoot as unknown as Record<string, unknown>)[fiberKey];
    let owner: any = null;
    while (f) {
      if (f.memoizedProps && typeof f.memoizedProps.onChange === 'function') {
        owner = f;
        break;
      }
      f = f.return;
    }
    if (!owner) return { ok: false, reason: 'walked fiber .return chain, no onChange prop found' };

    const props = owner.memoizedProps as Record<string, unknown>;
    // AntD's <Select options={[...]}> shape, or the <Select><Option/></Select>
    // children shape — try both so text/index matching works either way.
    let options: Array<{ value: unknown; label: unknown }> | null = null;
    if (Array.isArray(props.options)) {
      options = (props.options as Array<Record<string, unknown>>).map((o) => ({ value: o.value, label: o.label ?? o.children }));
    } else if (Array.isArray(props.children)) {
      options = (props.children as Array<{ props?: Record<string, unknown> }>)
        .filter((c) => c && c.props)
        .map((c) => ({ value: c.props!.value, label: c.props!.children }));
    }

    let value: unknown;
    let matchedBy: string;
    if (bv !== undefined) {
      value = bv;
      matchedBy = 'by-value';
    } else if (hasIdx) {
      if (options && options[idx as number] !== undefined) {
        value = options[idx as number].value;
        matchedBy = 'index (matched against fiber options)';
      } else {
        value = idx;
        matchedBy = 'index (raw — no options list on fiber)';
      }
    } else {
      const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
      const found = options?.find((o) => norm(o.label) === norm(t))
        ?? options?.find((o) => norm(o.label).includes(norm(t)));
      if (found) {
        value = found.value;
        matchedBy = 'text (matched against fiber options)';
      } else {
        value = t;
        matchedBy = 'text (raw — no matching option on fiber, passed through)';
      }
    }

    (owner.memoizedProps.onChange as (v: unknown) => void)(value);
    return { ok: true, value, matchedBy };
  }, fiberParams).catch((err) => ({ ok: false, reason: String((err as Error)?.message ?? err) } as FiberSelectResult)) as FiberSelectResult;

  if (fiberResult.ok) {
    return { ok: true, strategy: 'fiber', value: fiberResult.value, matchedBy: fiberResult.matchedBy };
  }
  attempts.push(`AntD fiber: ${fiberResult.reason ?? 'unknown failure'}`);

  // ── (c) other custom comboboxes — open + click the option ────
  try {
    await loc.click();
  } catch (err) {
    attempts.push(`open-click: could not click trigger — ${(err as Error)?.message ?? err}`);
    throw new Error(buildSelectError(target, attempts));
  }
  // Let the dropdown/portal render. Most React comboboxes mount within a
  // frame or two; a short fixed wait is cheaper and less flaky here than
  // polling for a specific selector we don't know the shape of yet.
  await page.waitForTimeout(150);

  interface OpenClickResult {
    ok: boolean;
    containerFound: boolean;
  }
  const openParams = { text, indexNum, hasIndex, byValue };
  const openResult = await page.evaluate((params) => {
    const { text: t, indexNum: idx, hasIndex: hasIdx, byValue: bv } = params as {
      text?: string; indexNum?: number; hasIndex: boolean; byValue?: string;
    };

    const isVisible = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none') return false;
      if (el.classList.contains('ant-select-dropdown-hidden')) return false;
      return true;
    };

    // Portal-anchored dropdowns aren't DOM descendants of the trigger, so
    // gather candidates two ways: (1) explicit aria-controls/aria-owns from
    // whatever's currently expanded, and (2) well-known dropdown container
    // shapes rendered under <body> (AntD, ARIA listbox/menu, react-select /
    // MUI / Headless UI class-name conventions).
    const containers = new Set<Element>();
    document.querySelectorAll('[aria-expanded="true"][aria-controls], [aria-expanded="true"][aria-owns]').forEach((trigger) => {
      const ids = (trigger.getAttribute('aria-controls') ?? trigger.getAttribute('aria-owns') ?? '').split(/\s+/).filter(Boolean);
      for (const id of ids) {
        const c = document.getElementById(id);
        if (c) containers.add(c);
      }
    });
    document.querySelectorAll('.ant-select-dropdown, [role="listbox"], [role="menu"], [role="grid"], [class*="menu-list" i], [class*="dropdown-content" i]')
      .forEach((c) => containers.add(c));

    const visible = Array.from(containers).filter(isVisible);
    // Prefer highest computed z-index; tie-break on later DOM position
    // (portals typically append their most-recently-opened node last).
    visible.sort((a, b) => {
      const za = parseInt(getComputedStyle(a).zIndex, 10) || 0;
      const zb = parseInt(getComputedStyle(b).zIndex, 10) || 0;
      if (za !== zb) return zb - za;
      const pos = a.compareDocumentPosition(b);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return 1;
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return -1;
      return 0;
    });

    for (const container of visible) {
      let options = Array.from(container.querySelectorAll('[role="option"], [role="menuitem"], .ant-select-item-option'))
        .filter(isVisible);
      if (options.length === 0) {
        options = Array.from(container.querySelectorAll('li, [data-value], [class*="option" i]')).filter(isVisible);
      }
      if (options.length === 0) continue;

      let match: Element | null = null;
      if (bv !== undefined) {
        match = options.find((o) => (o.getAttribute('data-value') ?? o.getAttribute('value')) === bv) ?? null;
      } else if (hasIdx) {
        match = options[idx as number] ?? null;
      } else {
        const norm = (s: string | null) => (s ?? '').trim().toLowerCase();
        match = options.find((o) => norm(o.textContent) === norm(t ?? null))
          ?? options.find((o) => norm(o.textContent).includes(norm(t ?? null)))
          ?? null;
      }

      if (match) {
        match.setAttribute('data-ghax-select-target', '1');
        return { ok: true, containerFound: true };
      }
    }
    return { ok: false, containerFound: visible.length > 0 };
  }, openParams) as OpenClickResult;

  if (openResult.ok) {
    const optionLoc = page.locator('[data-ghax-select-target="1"]');
    await optionLoc.first().click();
    await optionLoc.first().evaluate((el) => el.removeAttribute('data-ghax-select-target')).catch(() => {});
    return { ok: true, strategy: 'open-click', value: byValue ?? text ?? indexNum };
  }
  attempts.push(
    `open-click: ${openResult.containerFound
      ? 'a dropdown/listbox opened but no option matched the given value/index'
      : 'clicked the trigger but no dropdown/listbox/menu appeared'}`,
  );

  throw new Error(buildSelectError(target, attempts));
});

function buildSelectError(target: string, attempts: string[]): string {
  return `ghax select: no strategy worked for ${target}.\nTried:\n${attempts.map((a) => `  - ${a}`).join('\n')}`;
}

register('press', async (ctx, args) => {
  const key = String(args[0] ?? '');
  if (!key) throw new Error('Usage: press <key>');
  markDelivered();
  if (ctx.bridgeMode) {
    await pressBridgeKey(verbBridge(ctx), key);
    return { ok: true };
  }
  const page = await activePage(ctx);
  await page.keyboard.press(key);
  return { ok: true };
});

// ─── upload — first-class file upload via setInputFiles ────────
//
// Wraps Playwright's locator.setInputFiles so operators don't have to
// hand-roll the DOM.setFileInputFiles CDP call every time. Accepts a
// single path or a comma-separated list for multi-file inputs.
// Non-bridge mode: Playwright resolves relative paths against the daemon's
// cwd (captured at attach) for you.
//
// Bridge mode: same DOM.setFileInputFiles CDP call, just dispatched via
// chrome.debugger instead of Playwright's local connectOverCDP transport.
// The ref resolves to a Runtime object (the same handle click/fill use, so a
// cursor ref works and a vanished node is STALE_REF), which
// DOM.setFileInputFiles accepts as `objectId`. The one
// real difference from the non-bridge path: there is no Playwright to
// resolve a relative path for you, and `path.resolve()` on the daemon side
// would silently resolve against the DAEMON's cwd (captured when `ghax
// attach` ran) rather than the directory the user typed `ghax upload`
// from — either erroring, or worse, silently uploading a same-named file
// that happens to exist in the attach directory. So bridge mode requires
// an absolute path and rejects anything else with an actionable error
// instead of guessing.
register('upload', async (ctx, args, opts) => {
  const target = String(args[0] ?? '');
  const pathArg = String(args[1] ?? '');
  requireTarget('upload', target);
  if (!pathArg) throw new Error('Usage: upload <@ref|selector> <path>[,<path>…]');
  const paths = pathArg.split(',').map((p) => p.trim()).filter(Boolean);
  if (ctx.bridgeMode) {
    const ref = await resolveBridgeTarget(ctx, target);
    for (const p of paths) {
      if (!path.isAbsolute(p)) {
        throw new Error(
          `upload: bridge mode requires an absolute path, got "${p}". ` +
            `The daemon's working directory (${process.cwd()}) is not necessarily where you ran ` +
            `\`ghax upload\` from, so relative paths can't be resolved safely — pass an absolute path instead.`
        );
      }
      if (!fs.existsSync(p)) throw new Error(`upload: file not found: ${p}`);
    }
    const bridge = verbBridge(ctx);
    const handle = await bridgeResolveHandle(bridge, ref, target);
    try {
      await bridgeGuard(bridge, handle, target, 'upload', opts.force === true);
      await bridge.send('DOM.setFileInputFiles', { objectId: handle.objectId, files: paths });
    } finally {
      bridgeReleaseHandle(bridge, handle);
    }
    return { ok: true, count: paths.length };
  }
  const page = await activePage(ctx);
  const loc = await resolveRef(ctx, target, page);
  await loc.setInputFiles(paths.length === 1 ? paths[0] : paths);
  return { ok: true, count: paths.length };
});

register('type', async (ctx, args) => {
  const text = String(args[0] ?? '');
  markDelivered();
  if (ctx.bridgeMode) {
    await verbBridge(ctx).send('Input.insertText', { text });
    return { ok: true };
  }
  const page = await activePage(ctx);
  await page.keyboard.type(text);
  return { ok: true };
});

async function pressBridgeKey(bridge: BridgeConn, spec: string): Promise<void> {
  const parts = spec.split('+').filter(Boolean);
  const keyName = parts.pop() ?? spec;
  let modifiers = 0;
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'alt') modifiers |= 1;
    else if (lower === 'control' || lower === 'ctrl') modifiers |= 2;
    else if (lower === 'meta' || lower === 'command' || lower === 'cmd') modifiers |= 4;
    else if (lower === 'shift') modifiers |= 8;
  }
  const aliases: Record<string, { key: string; code: string; keyCode: number }> = {
    Enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
    Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
    Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    Home: { key: 'Home', code: 'Home', keyCode: 36 },
    End: { key: 'End', code: 'End', keyCode: 35 },
    PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
    PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
    Space: { key: ' ', code: 'Space', keyCode: 32 },
  };
  const known = aliases[keyName];
  const key = known?.key ?? keyName;
  const code = known?.code ?? (key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key);
  const keyCode = known?.keyCode ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
  const common = { key, code, modifiers, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
  await bridge.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    ...common,
    ...(key.length === 1 && (modifiers & 7) === 0 ? { text: key, unmodifiedText: key } : {}),
  });
  await bridge.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common });
}

/**
 * Bridge-mode console/network scope: the active tab by default (buffers hold
 * every bound browser's entries), `--tab <#n|id>` another one, `--all` all of
 * them. Returns the composite tab id to keep, or null for no filter. CDP mode
 * has one buffer for one browser and is never filtered.
 */
async function bridgeLogTabFilter(ctx: Ctx, verb: string, opts: Record<string, unknown>): Promise<string | undefined> {
  if (!ctx.bridgeMode || opts.all) return undefined;
  const raw = opts.tab;
  if (raw !== undefined && raw !== true && String(raw).trim() !== '') return (await resolveBridgeTab(ctx, String(raw))).id;
  if (raw === true) throw new Error(`${verb} --tab requires a value: <#n | id | chrome-tab-id>`);
  // An empty list here would read as "the page logged nothing".
  if (ctx.activePageId === null) throw new Error(`${verb}: no active tab; use --all or --tab <#n | id>`);
  return ctx.activePageId;
}

/** The last `n` entries for one tab (or all): filter first, so another browser's traffic can't crowd them out. */
function lastForTab<T extends { tabId?: string }>(buf: CircularBuffer<T>, n: number, tabFilter: string | undefined): T[] {
  if (tabFilter === undefined) return buf.last(n);
  return n > 0 ? buf.filter((e) => e.tabId === tabFilter).slice(-n) : [];
}

register('console', async (ctx, _args, opts) => {
  const errorsOnly = Boolean(opts.errors);
  const dedup = Boolean(opts.dedup);
  const sourceMaps = Boolean(opts['source-maps']);
  const n = opts.last ? Number(opts.last) : 200;
  const since = parseSinceOpt(opts.since);
  let entries = lastForTab(ctx.consoleBuf, n, await bridgeLogTabFilter(ctx, 'console', opts));
  if (since > 0) entries = entries.filter((e) => e.timestamp >= since);
  if (errorsOnly) entries = entries.filter((e) => e.level === 'error');

  // --source-maps: resolve each entry's parsed stack back to original
  // positions via the daemon's map cache. Silent fallback to bundled
  // frames on any failure (unreachable script, no map comment, parse
  // error, position-out-of-range). Only entries that already have a
  // `stack` (i.e. pageerror events) get enriched.
  if (sourceMaps) {
    entries = await Promise.all(
      entries.map(async (e) => {
        if (!e.stack || e.stack.length === 0) return e;
        const resolved = await resolveStack(ctx.sourceMapCache, e.stack);
        return { ...e, stack: resolved };
      }),
    );
  }

  if (!dedup) return entries;

  // Group by (level, text). Duplicates keep the earliest `firstAt`, update
  // `lastAt`, and increment `count`. Sort by count desc so the loudest
  // spam rises to the top — exactly what you want when debugging a page
  // that's emitting the same error 500 times.
  const groups = new Map<string, {
    level: ConsoleEntry['level'];
    text: string;
    count: number;
    firstAt: number;
    lastAt: number;
    url?: string;
    source?: ConsoleEntry['source'];
    stack?: ConsoleEntry['stack'];
  }>();
  for (const e of entries) {
    const key = `${e.level}::${e.text}`;
    const g = groups.get(key);
    if (g) {
      g.count++;
      g.lastAt = e.timestamp;
    } else {
      groups.set(key, {
        level: e.level,
        text: e.text,
        count: 1,
        firstAt: e.timestamp,
        lastAt: e.timestamp,
        url: e.url,
        source: e.source,
        stack: e.stack,
      });
    }
  }
  return Array.from(groups.values()).sort((a, b) => b.count - a.count);
});

register('network', async (ctx, _args, opts) => {
  const n = opts.last ? Number(opts.last) : 200;
  const pattern = opts.pattern ? new RegExp(String(opts.pattern)) : null;
  const statusArg = opts.status ? String(opts.status) : null;
  const harPath = opts.har ? String(opts.har) : null;

  // --status accepts:
  //   "404"   → exact match
  //   "4xx"   → any 400s (likewise 3xx, 5xx, etc.)
  //   "500-599" → range
  let statusTest: ((s: number | undefined) => boolean) | null = null;
  if (statusArg) {
    if (/^\d{3}$/.test(statusArg)) {
      const exact = Number(statusArg);
      statusTest = (s) => s === exact;
    } else if (/^\dxx$/i.test(statusArg)) {
      const family = Number(statusArg[0]);
      statusTest = (s) => s !== undefined && Math.floor(s / 100) === family;
    } else if (/^\d{3}-\d{3}$/.test(statusArg)) {
      const [lo, hi] = statusArg.split('-').map(Number);
      statusTest = (s) => s !== undefined && s >= lo && s <= hi;
    } else {
      throw new Error(`Bad --status "${statusArg}". Expected 404, 4xx, or 400-499.`);
    }
  }

  const since = parseSinceOpt(opts.since);
  let entries = lastForTab(ctx.networkBuf, n, await bridgeLogTabFilter(ctx, 'network', opts));
  if (since > 0) entries = entries.filter((e) => e.timestamp >= since);
  if (pattern) entries = entries.filter((e) => pattern.test(e.url));
  if (statusTest) entries = entries.filter((e) => statusTest!(e.status));

  if (harPath) {
    const har = buildHar(entries);
    fs.writeFileSync(harPath, JSON.stringify(har, null, 2));
    return { harPath, entryCount: entries.length };
  }
  return entries;
});

// Minimal HAR 1.2 generator. Response bodies are never included (content.size
// comes from Content-Length when available; body text is omitted) — good
// enough for waterfall + diagnostics tools (Charles, har-analyzer,
// WebPageTest). Request bodies *are* included as `postData` when the
// daemon was run with --capture-bodies and the entry captured a
// requestBody (see FEAT-1 in the 2026-04-30 Datto RMM field report).
function buildHar(entries: NetworkEntry[]): unknown {
  const asHeaders = (h: Record<string, string> | undefined) =>
    h ? Object.entries(h).map(([name, value]) => ({ name, value })) : [];
  const queryString = (url: string) => {
    try {
      const u = new URL(url);
      return Array.from(u.searchParams.entries()).map(([name, value]) => ({ name, value }));
    } catch {
      return [];
    }
  };
  return {
    log: {
      version: '1.2',
      creator: { name: 'ghax', version: '0.4' },
      pages: [],
      entries: entries.map((e) => ({
        startedDateTime: new Date(e.timestamp).toISOString(),
        time: e.duration ?? 0,
        request: {
          method: e.method,
          url: e.url,
          httpVersion: 'HTTP/1.1',
          headers: asHeaders(e.requestHeaders),
          queryString: queryString(e.url),
          cookies: [],
          headersSize: -1,
          bodySize: e.requestBody !== undefined ? Buffer.byteLength(e.requestBody, 'utf8') : -1,
          ...(e.requestBody !== undefined
            ? {
                postData: {
                  mimeType: e.requestHeaders?.['content-type'] ?? '',
                  text: e.requestBody,
                },
              }
            : {}),
        },
        response: {
          status: e.status ?? 0,
          statusText: e.statusText ?? '',
          httpVersion: 'HTTP/1.1',
          headers: asHeaders(e.responseHeaders),
          cookies: [],
          content: {
            size: Number(e.responseHeaders?.['content-length'] ?? -1),
            mimeType: e.responseHeaders?.['content-type'] ?? '',
          },
          redirectURL: e.responseHeaders?.['location'] ?? '',
          headersSize: -1,
          bodySize: -1,
        },
        cache: {},
        timings: {
          send: 0,
          wait: e.duration ?? 0,
          receive: 0,
        },
      })),
    },
  };
}

function cookieBackend(ctx: Ctx): CookieBackend {
  if (ctx.bridgeMode) {
    const bridge = requireBridge(ctx);
    return {
      activeUrl: async () => String(await bridgeEval(ctx, 'location.href')),
      list: async (urls) => {
        const r = (urls
          ? await bridge.send('Network.getCookies', { urls })
          : await bridge.send('Network.getAllCookies')) as { cookies?: Array<Record<string, unknown>> };
        return (r.cookies ?? []).map(fromCdpCookie);
      },
      remove: async (c) => { await bridge.send('Network.deleteCookies', { ...c }); },
    };
  }
  return {
    activeUrl: async () => (await activePage(ctx)).url(),
    list: async (urls) => {
      const context = (await activePage(ctx)).context();
      return (urls ? await context.cookies(urls) : await context.cookies()) as unknown as Cookie[];
    },
    remove: async (c) => { await (await activePage(ctx)).context().clearCookies(c); },
  };
}

register('cookies', async (ctx, _args, opts) => listCookies(cookieBackend(ctx), opts));

register('cookies.delete', async (ctx, args, opts) => {
  markDelivered();
  try {
    return await deleteCookie(cookieBackend(ctx), String(args[0] ?? ''), opts);
  } catch (err) {
    if (err instanceof CookieDeleteError) throw new DaemonError(err.message, 2);
    throw err;
  }
});

// `auth export`: a Playwright storageState file for headless suites. The
// file is written HERE, not in the CLI, so cookie and localStorage values
// never travel back over the RPC socket (see src/auth-export.ts). Not
// retry-safe: a replay after the file landed would hit O_EXCL.
function authSource(ctx: Ctx): AuthSource {
  const cookies = async () => cookieBackend(ctx).list(null);
  if (ctx.bridgeMode) {
    return {
      cookies,
      // The bridge evaluates only in the tab it controls, so that tab must
      // already be at the origin. Never navigate it for an export.
      localStorage: async (origin) => {
        const at = originOf(String(await bridgeEval(ctx, 'location.href')));
        if (at !== origin) {
          throw new AuthExportError(
            `the controlled tab is at ${at ?? 'a non-web page'}, not ${origin}. Open ${origin} in a tab and ` +
              '`ghax tab <id>` to it first; ghax does not navigate your tabs for an export.',
          );
        }
        return parseLocalStorage(await bridgeEval(ctx, LOCAL_STORAGE_EXPR), origin);
      },
    };
  }
  return {
    cookies,
    localStorage: async (origin) => {
      const page = (await allPages(ctx)).find((p) => originOf(p.url()) === origin);
      if (!page) {
        throw new AuthExportError(
          `no open tab at ${origin}. Open it in the browser first; ghax does not navigate your tabs for an export.`,
        );
      }
      return parseLocalStorage(await page.evaluate(LOCAL_STORAGE_EXPR), origin);
    },
  };
}

register('auth.export', async (ctx, _args, opts) => {
  try {
    return await exportAuth(authSource(ctx), opts);
  } catch (err) {
    if (err instanceof AuthExportError) throw new DaemonError(err.message, 2);
    throw err;
  }
});

register('storage', async (ctx, args) => {
  const area = String(args[0] ?? 'local');
  const op = String(args[1] ?? 'get');
  if (!['local', 'session'].includes(area)) {
    throw new Error(`Unknown storage area: ${area} (expected local or session)`);
  }
  const api = area === 'local' ? 'localStorage' : 'sessionStorage';
  if (op !== 'get' && op !== 'keys') markDelivered();
  // Bridge: no Playwright page, so run the same expression through
  // Runtime.evaluate on the controlled tab. Same expressions, same output.
  const page = ctx.bridgeMode ? null : await activePage(ctx);
  const evalAndReturn = async (expr: string) => {
    if (ctx.bridgeMode) return await bridgeEval(ctx, expr);
    return await page!.evaluate(expr);
  };

  switch (op) {
    case 'get': {
      const key = args[2] !== undefined ? String(args[2]) : null;
      if (key === null) {
        // Dump the whole store.
        return await evalAndReturn(`(() => {
          const out = {};
          for (let i = 0; i < ${api}.length; i++) {
            const k = ${api}.key(i);
            if (k) out[k] = ${api}.getItem(k);
          }
          return out;
        })()`);
      }
      return await evalAndReturn(`${api}.getItem(${JSON.stringify(key)})`);
    }
    case 'set': {
      const key = args[2] !== undefined ? String(args[2]) : '';
      const value = args[3] !== undefined ? String(args[3]) : '';
      if (!key) throw new Error('Usage: storage <area> set <key> <value>');
      await evalAndReturn(`${api}.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)})`);
      return { ok: true };
    }
    case 'remove': {
      const key = args[2] !== undefined ? String(args[2]) : '';
      if (!key) throw new Error('Usage: storage <area> remove <key>');
      await evalAndReturn(`${api}.removeItem(${JSON.stringify(key)})`);
      return { ok: true };
    }
    case 'clear': {
      await evalAndReturn(`${api}.clear()`);
      return { ok: true };
    }
    case 'keys': {
      return await evalAndReturn(`(() => {
        const out = [];
        for (let i = 0; i < ${api}.length; i++) {
          const k = ${api}.key(i);
          if (k !== null) out.push(k);
        }
        return out;
      })()`);
    }
    default:
      throw new Error(`Unknown storage op: ${op} (expected get/set/remove/clear/keys)`);
  }
});

register('viewport', async (ctx, args) => {
  const spec = String(args[0] ?? '');
  const m = spec.match(/^(\d+)x(\d+)$/);
  if (!m) throw new Error('Usage: viewport <WxH>, e.g. 1440x900');
  markDelivered();
  const page = await activePage(ctx);
  const width = Number(m[1]);
  const height = Number(m[2]);
  await page.setViewportSize({ width, height });
  return { width, height };
});

const RESPONSIVE_PRESETS: Array<{ name: string; width: number; height: number }> = [
  { name: 'mobile', width: 375, height: 667 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'desktop', width: 1440, height: 900 },
];

register('responsive', async (ctx, args, opts) => {
  const prefix = String(args[0] ?? opts.prefix ?? `/tmp/ghax-responsive-${Date.now()}`);
  const page = await activePage(ctx);
  const before = page.viewportSize();
  const results: Array<{ name: string; width: number; height: number; path: string }> = [];
  try {
    for (const preset of RESPONSIVE_PRESETS) {
      await page.setViewportSize({ width: preset.width, height: preset.height });
      // Let layout settle — some CSS grid + responsive components need a paint.
      await page.waitForTimeout(200);
      const outPath = `${prefix}-${preset.name}.png`;
      await page.screenshot({ path: outPath, fullPage: Boolean(opts.fullPage || opts['full-page']) });
      results.push({ ...preset, path: outPath });
    }
  } finally {
    if (before) await page.setViewportSize(before).catch(() => undefined);
  }
  return results;
});

register('diff', async (ctx, args) => {
  const [a, b] = [args[0], args[1]].map((x) => (x ? String(x) : ''));
  if (!a || !b) throw new Error('Usage: diff <url1> <url2>');
  const page = await activePage(ctx);
  const textOf = async (url: string) => {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return await page.evaluate(() => document.body.innerText);
  };
  const textA = await textOf(a);
  const textB = await textOf(b);
  // Minimal line-based diff. Kept inline to avoid pulling in a diff library
  // for v0.2 — we can upgrade to jsdiff later if users ask.
  const la = textA.split('\n');
  const lb = textB.split('\n');
  const out: string[] = [`--- ${a}`, `+++ ${b}`];
  const max = Math.max(la.length, lb.length);
  for (let i = 0; i < max; i++) {
    if (la[i] === lb[i]) continue;
    if (la[i] !== undefined) out.push(`- ${la[i]}`);
    if (lb[i] !== undefined) out.push(`+ ${lb[i]}`);
  }
  return { diff: out.join('\n'), linesA: la.length, linesB: lb.length };
});

register('is', async (ctx, args) => {
  const check = String(args[0] ?? '');
  const target = String(args[1] ?? '');
  if (!check) throw new Error('Usage: is <visible|enabled|checked|hidden|disabled> <@ref|selector>');
  requireTarget('is', target);
  const page = await activePage(ctx);
  const loc = await resolveRef(ctx, target, page);
  let result: boolean;
  switch (check) {
    case 'visible':
      result = await loc.isVisible();
      break;
    case 'hidden':
      result = await loc.isHidden();
      break;
    case 'enabled':
      result = await loc.isEnabled();
      break;
    case 'disabled':
      result = await loc.isDisabled();
      break;
    case 'checked':
      result = await loc.isChecked();
      break;
    case 'editable':
      result = await loc.isEditable();
      break;
    default:
      throw new Error(`Unknown check: ${check}`);
  }
  return { check, target, result };
});

// ─── expect — checks a plan carries with it ────────────────────
//
// Pure logic (parse, poll, result) is in src/expect.ts. This is the
// transport glue: CDP asks Playwright, the bridge asks the page itself.

type ExpectResultLike = { code?: string; message?: string; expect?: string; expected?: unknown; actual?: unknown; elapsedMs?: number };

// Real functions, not source strings: Playwright's locator.evaluate(string)
// evaluates the string as an expression and never calls the function it
// yields, so every selector probe came back "absent". The bridge gets the
// same function as source via toString(), so the two transports can't drift.
// Keep them self-contained (no closures, no helpers): they run in the page.
const VIS_FN = (el: Element): string => {
  const s = getComputedStyle(el); const r = el.getBoundingClientRect();
  return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0 ? 'visible' : 'hidden';
};
const VALUE_FN = (el: Element): string => ('value' in el ? String((el as HTMLInputElement).value) : String(el.textContent ?? ''));
const TEXT_FN = (el: Element): string => (el as HTMLElement).innerText;
type ProbeFn = (el: Element) => string;

function expectProbes(ctx: Ctx): ExpectProbes {
  const isRef = (t: string) => REF_RE.test(t);
  const pageEval = async (js: string): Promise<unknown> =>
    ctx.bridgeMode ? bridgeEval(ctx, js) : evalWithNavRetry(await activePage(ctx), js);
  // A ref whose element is gone is "absent", not an error: `hidden @e3` after a
  // dialog closes is the normal way to say it worked.
  const goneRef = (err: unknown): boolean =>
    (err as { code?: string } | null)?.code === 'STALE_REF';

  // Runs `fnSrc(el)` on the target. undefined: nothing matched.
  const onTarget = async (target: string, fn: ProbeFn): Promise<unknown> => {
    const fnSrc = fn.toString();
    if (ctx.bridgeMode) {
      if (isRef(target)) {
        try {
          return await bridgeCallOn(verbBridge(ctx), await resolveBridgeTarget(ctx, target), `function() { return (${fnSrc})(this); }`, [], target);
        } catch (err) {
          if (goneRef(err)) return undefined;
          throw err;
        }
      }
      return await bridgeEval(ctx, `(() => { const el = document.querySelector(${JSON.stringify(target)}); return el ? (${fnSrc})(el) : undefined; })()`);
    }
    const page = await activePage(ctx);
    let loc: Locator;
    try { loc = await resolveRef(ctx, target, page); } catch (err) {
      if (goneRef(err)) return undefined;
      throw err;
    }
    if (await loc.count() === 0) return undefined;
    return await loc.first().evaluate(fn, undefined, { timeout: 1000 });
  };

  return {
    url: async () => ctx.bridgeMode ? String(await bridgeEval(ctx, 'location.href')) : (await activePage(ctx)).url(),
    title: async () => ctx.bridgeMode ? String(await bridgeEval(ctx, 'document.title')) : await (await activePage(ctx)).title(),
    text: async (selector) => {
      if (!selector) return String(await pageEval('document.body ? document.body.innerText : ""'));
      const r = await onTarget(selector, TEXT_FN);
      return r == null ? null : String(r);
    },
    visibility: async (target) => {
      const r = await onTarget(target, VIS_FN);
      return (r == null ? 'absent' : r) as VisState;
    },
    count: async (selector) => ctx.bridgeMode
      ? Number(await bridgeEval(ctx, `document.querySelectorAll(${JSON.stringify(selector)}).length`))
      : await (await activePage(ctx)).locator(selector).count(),
    value: async (target) => {
      const r = await onTarget(target, VALUE_FN);
      return r == null ? null : String(r);
    },
    evaluate: pageEval,
  };
}

register('expect', async (ctx, _args, opts) => {
  let spec;
  try { spec = parseExpect(opts); } catch (err) {
    // Misuse of the verb, not a failed check: exit 1 like any usage error.
    throw new DaemonError((err as Error).message, 1);
  }
  return runExpect(spec, expectProbes(ctx));
});

register('wait', async (ctx, args, opts) => {
  // `--stable` works on BOTH transports: the observer runs in-page either way,
  // only the result transport differs. Keeping one implementation avoids
  // maintaining the subtlest heuristic in the codebase twice.
  if (opts.stable) {
    const stabilityOpts = {
      quietMs: opts.quiet !== undefined ? Number(opts.quiet) : undefined,
      timeoutMs: opts.timeout !== undefined ? Number(opts.timeout) : undefined,
      minNodes: opts['min-nodes'] !== undefined ? Number(opts['min-nodes']) : undefined,
      selector: typeof args[0] === 'string' && !/^\d+$/.test(String(args[0])) ? String(args[0]) : null,
    };
    if (ctx.bridgeMode) return await waitForStability(ctx, stabilityOpts);
    const page = await activePage(ctx);
    const expr = stabilityExpression({
      quietMs: stabilityOpts.quietMs ?? 500,
      timeoutMs: stabilityOpts.timeoutMs ?? 10_000,
      minNodes: stabilityOpts.minNodes ?? 0,
      selector: stabilityOpts.selector,
    });
    return await page.evaluate(expr) as StabilityResult;
  }
  if (ctx.bridgeMode) {
    const bridge = verbBridge(ctx);
    if (opts.networkidle) {
      await bridge.send('Network.enable');
      const deadline = Date.now() + 30_000;
      const inFlight = () => verbPeerState(ctx, bridge).networkRequests.size;
      let idleSince = inFlight() === 0 ? Date.now() : 0;
      while (Date.now() < deadline) {
        if (inFlight() === 0) {
          if (!idleSince) idleSince = Date.now();
          if (Date.now() - idleSince >= 500) return { ok: true };
        } else {
          idleSince = 0;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('wait --networkidle timed out after 30000ms');
    }
    if (opts.load) {
      if (await bridgeEvaluate(bridge, 'document.readyState === "complete"').catch(() => false)) return { ok: true };
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { off(); reject(new Error('wait --load timed out after 30000ms')); }, 30_000);
        // The pinned peer's load, not whichever browser is active by then.
        const off = bridge.bridge.onEvent((ev: BridgeEvent) => {
          if (bridge.instanceId !== null && ev.instanceId !== bridge.instanceId) return;
          if (ev.method === 'Page.loadEventFired') { clearTimeout(timer); off(); resolve(); }
        });
      });
      return { ok: true };
    }
    const a = args[0];
    if (typeof a === 'string' && /^\d+$/.test(a)) {
      await new Promise((resolve) => setTimeout(resolve, Number(a)));
      return { ok: true };
    }
    if (typeof a === 'string') {
      const result = await bridge.send('Runtime.evaluate', {
        expression: `(async () => {
          const selector = ${JSON.stringify(a)};
          const deadline = Date.now() + 30000;
          while (Date.now() < deadline) {
            const el = document.querySelector(selector);
            if (el) { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); if (s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0) return true; }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          return false;
        })()`,
        awaitPromise: true,
        returnByValue: true,
      }, 31_000);
      const visible = Boolean((result as { result?: { value?: unknown } }).result?.value);
      if (!visible) throw new Error(`wait selector timed out after 30000ms: ${a}`);
      return { ok: true };
    }
    throw new Error('Usage: wait <selector|ms|--networkidle|--load>');
  }
  const page = await activePage(ctx);
  if (opts.networkidle) {
    await page.waitForLoadState('networkidle');
    return { ok: true };
  }
  if (opts.load) {
    await page.waitForLoadState('load');
    return { ok: true };
  }
  const a = args[0];
  if (typeof a === 'string' && /^\d+$/.test(a)) {
    await page.waitForTimeout(Number(a));
    return { ok: true };
  }
  if (typeof a === 'string') {
    await page.locator(a).first().waitFor({ state: 'visible' });
    return { ok: true };
  }
  throw new Error('Usage: wait <selector|ms|--networkidle|--load>');
});

// ─── Extension commands ────────────────────────────────────────

register('ext.list', async (ctx) => {
  const targets = await ctx.pool.list();
  const byExt = new Map<string, { id: string; targets: CdpTargetInfo[] }>();
  for (const t of targets) {
    if (!t.extensionId) continue;
    const entry = byExt.get(t.extensionId) || { id: t.extensionId, targets: [] };
    entry.targets.push(t);
    byExt.set(t.extensionId, entry);
  }
  const entries = Array.from(byExt.values());
  const out = [] as Array<{
    id: string;
    name: string;
    version: string;
    targetCount: number;
    enabled: boolean;
    note?: string;
    targets: Array<{ id: string; type: string; title: string; url: string }>;
  }>;
  const manifests = await Promise.all(entries.map((e) => readManifest(ctx.pool, e.targets)));
  for (const [i, e] of entries.entries()) {
    const { version, note, ...read } = manifests[i];
    const name = read.name || e.targets.find((t) => t.type === 'page')?.title || e.targets[0]?.title || '';
    out.push({
      id: e.id,
      name,
      version,
      targetCount: e.targets.length,
      // Chrome's /json/list only surfaces enabled extensions' targets, so
      // anything we see here is enabled by definition. The field is here
      // for future compat when we teach ghax to read chrome://extensions.
      enabled: true,
      ...(note ? { note } : {}),
      targets: e.targets.map((t) => ({ id: t.id, type: t.type, title: t.title, url: t.url })),
    });
  }
  return out;
});

register('ext.targets', async (ctx, args) => {
  const extId = String(args[0] ?? '');
  if (!extId) throw new Error('Usage: ext targets <ext-id>');
  const ts = await ctx.pool.findByExtensionId(extId);
  return ts.map((t) => ({ id: t.id, type: t.type, title: t.title, url: t.url }));
});

class DaemonError extends Error {
  constructor(message: string, public exitCode: number) {
    super(message);
  }
}

/**
 * A verb that acts on an element got no target, or an empty one. The usual
 * cause is an unset shell variable (`ghax click "$REF"`), so say that
 * instead of printing the usage line. Exit 2 like other bad-argument errors.
 */
function requireTarget(verb: string, target: string | null | undefined): asserts target is string {
  if (!target || !target.trim()) {
    throw new DaemonError(`${verb}: target is empty — pass an @ref or selector (unset shell variable?)`, 2);
  }
}

/**
 * A bridge-mode error that carries a machine-readable `code` and a
 * human-facing `hint` (the recovery verb / next step), surfaced by the CLI
 * on its own line. Phase 0 of the bridge-reliability plan
 * (docs/design/plan/08-bridge-reliability.md §2.7) — the codes that need the
 * instance state machine land in Phase 1; these are the ones expressible
 * today (no extension connected, unattachable controlled tab).
 */
class BridgeError extends Error {
  constructor(message: string, public code: string, public hint?: string) {
    super(message);
  }
}

/**
 * Wrap a raw chrome.debugger / bridge failure with a code + recovery hint.
 * Recognizes the two failure shapes that reach an operator today: an
 * unattachable controlled tab (chrome://, edge://, a chrome-extension:// page,
 * or a cert interstitial) and "no extension connected".
 */
function bridgeError(raw: unknown, ctx?: { tab?: string | null }): BridgeError {
  const message = (raw as { message?: string } | null)?.message ?? String(raw);
  // Chrome uses a DISTINCT string when the blocker is another extension's
  // frame inside an otherwise-normal page, vs the tab itself being a
  // browser-internal page ("Cannot access chrome:// and edge:// URLs"). They
  // need different advice: switching tabs fixes the second and does nothing
  // for the first. Observed on the authenticated Autotask Onyx app (Hudu
  // Assist's frame). The extension already removes such frames and retries
  // before this reaches us (attachStrippingForeignFrames in
  // extension/errors.js), so arriving here means that did not work.
  if (/chrome-extension:\/\/ URL of different extension/i.test(message)) {
    return new BridgeError(
      message,
      'BRIDGE_TAB_EXTENSION_FRAME',
      'another extension owns a frame in this page, and chrome.debugger refuses to attach to the whole tab. '
      + 'The bridge already tried removing that frame and retrying: either it found none it could reach, '
      + 'the extension kept putting it back, or frame stripping is off (chrome.storage.local '
      + '`ghaxStripExtensionFrames: false`). Disable the injecting extension for this site, '
      + 'or drive the page over the CDP transport instead (`ghax attach --launch`, scratch profile). '
      + 'If you see this right after a navigation, reload the bridge extension: an old one has no frame stripping.',
    );
  }
  if (/cannot (?:access|attach to)|not attachable|chrome-extension:\/\/|chrome:\/\/|edge:\/\//i.test(message)) {
    const where = ctx?.tab ? `controlled tab ${ctx.tab}` : 'the controlled tab';
    return new BridgeError(
      message,
      'BRIDGE_TAB_UNATTACHABLE',
      `${where} is not attachable (browser-internal page). Run \`ghax bridge control --active\` or \`ghax tab <id>\` to point the bridge at a normal tab.`,
    );
  }
  if (/no extension connected|extension is not initialized|bridge is not initialized/i.test(message)) {
    return new BridgeError(
      message,
      'BRIDGE_NOT_CONNECTED',
      'Load extension/ unpacked in edge://extensions, then click "Control this tab" in the ghax bridge popup (or run `ghax bridge control --active`). If it was connected before, wait and retry: on a busy Mac it can take a minute or two to come back.',
    );
  }
  return new BridgeError(message, 'BRIDGE_ERROR');
}

// evalInTarget (below) throws DaemonError on exceptionDetails so silent
// swallowing can't mask thrown expressions — ext.storage previously
// returned {ok:true} on a thrown expr. Callers that want the old
// behaviour wrap in try/catch.
async function withCdpSession<T>(
  page: Page,
  fn: (session: import('playwright').CDPSession) => Promise<T>,
): Promise<T> {
  const session = traceSend(await page.context().newCDPSession(page));
  try {
    return await fn(session);
  } finally {
    await session.detach().catch(() => undefined);
  }
}

async function getSwTarget(
  ctx: Ctx,
  extId: string,
): Promise<{ target: CdpTarget; info: CdpTargetInfo }> {
  const sws = await ctx.pool.findByExtensionId(extId, 'service_worker');
  if (sws.length === 0) throw new DaemonError(`No service worker for ${extId}`, 3);
  const info = sws[0];
  const target = await within((async () => {
    const t = await ctx.pool.get(info);
    await t.send('Runtime.enable');
    return t;
  })(), 10_000, `the service worker of ${extId}`);
  return { target, info };
}

async function evalInTarget<T = unknown>(
  target: CdpTarget,
  expression: string,
  opts: { awaitPromise?: boolean; wrapIife?: boolean; errorPrefix?: string; fallbackDescription?: boolean } = {},
): Promise<T | string | undefined> {
  const expr = opts.wrapIife ? `(async () => { return (${expression}); })()` : expression;
  const res = (await target.send('Runtime.evaluate', {
    expression: expr,
    awaitPromise: opts.awaitPromise ?? false,
    returnByValue: true,
  })) as { result?: { value?: T; description?: string }; exceptionDetails?: unknown };
  if (res.exceptionDetails) {
    throw new DaemonError(
      `${opts.errorPrefix ?? 'eval'} threw: ${JSON.stringify(res.exceptionDetails)}`,
      4,
    );
  }
  // `returnByValue: true` drops any result CDP can't JSON-encode (functions,
  // undefined, chrome.runtime, BigInt, Map/Set, etc.) — the caller gets
  // undefined. Opt-in fallback returns `description`, which CDP populates
  // with a stringified preview for those cases. Used by ext.sw.eval where
  // inspection of non-serialisable globals is the whole point.
  if (opts.fallbackDescription && res.result?.value === undefined) {
    return res.result?.description;
  }
  return res.result?.value;
}

register('ext.reload', async (ctx, args) => {
  const extId = String(args[0] ?? '');
  if (!extId) throw new Error('Usage: ext reload <ext-id>');
  markDelivered();
  const { target } = await getSwTarget(ctx, extId);
  // Read content_scripts so we can warn — reload disconnects us before the promise resolves.
  let manifestCs: unknown[] = [];
  try {
    const value = await evalInTarget<string>(
      target,
      'JSON.stringify(chrome.runtime.getManifest().content_scripts || [])',
    );
    manifestCs = JSON.parse(value || '[]') as unknown[];
  } catch {
    // non-fatal; hint relies on it but reload itself doesn't
  }
  // Fire-and-forget: reload kills the WebSocket before the promise resolves.
  target.send('Runtime.evaluate', { expression: 'chrome.runtime.reload()' }).catch(() => undefined);
  // Remove stale target from pool so next call re-connects.
  ctx.pool.close();
  return {
    ok: true,
    hint: manifestCs.length > 0
      ? `Extension declares ${manifestCs.length} content_scripts — run 'ghax ext hot-reload ${extId}' to also refresh them in open tabs.`
      : null,
  };
});

interface ManifestContentScript {
  matches: string[];
  js?: string[];
  css?: string[];
  run_at?: string;
  all_frames?: boolean;
}

async function findSwTarget(pool: CdpPool, extId: string): Promise<CdpTargetInfo | null> {
  const targets = await pool.findByExtensionId(extId, 'service_worker');
  return targets[0] ?? null;
}

async function waitForSw(pool: CdpPool, extId: string, timeoutMs: number): Promise<CdpTargetInfo> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const t = await findSwTarget(pool, extId);
    if (t?.webSocketDebuggerUrl) return t;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new DaemonError(`Service worker for ${extId} did not return within ${timeoutMs}ms`, 5);
}

register('ext.hot-reload', async (ctx, args, opts) => {
  const startedAt = Date.now();
  const extId = String(args[0] ?? '');
  if (!extId) throw new Error('Usage: ext hot-reload <ext-id>');
  markDelivered();
  const waitSeconds = opts.wait === undefined ? 5 : Number(opts.wait);
  const noInject = Boolean(opts.noInject ?? opts['no-inject']);
  const verbose = Boolean(opts.verbose);

  const sw = await findSwTarget(ctx.pool, extId);
  if (!sw?.webSocketDebuggerUrl) throw new DaemonError(`Extension ${extId} has no service worker target`, 3);

  // Step 1–3: read the manifest before reload.
  const oldTarget = await ctx.pool.get(sw);
  await oldTarget.send('Runtime.enable');
  let contentScripts: ManifestContentScript[] = [];
  let oldVersion = '';
  try {
    const value = await evalInTarget<string>(
      oldTarget,
      'JSON.stringify({v: chrome.runtime.getManifest().version, cs: chrome.runtime.getManifest().content_scripts || []})',
    );
    const parsed = JSON.parse(value || '{}') as { v?: string; cs?: ManifestContentScript[] };
    oldVersion = parsed.v ?? '';
    contentScripts = parsed.cs ?? [];
  } catch (err: any) {
    throw new DaemonError(`Could not read manifest: ${err.message}`, 4);
  }

  // Step 4: fire reload without awaiting — the SW disconnects before the promise resolves.
  oldTarget.send('Runtime.evaluate', { expression: 'chrome.runtime.reload()' }).catch(() => undefined);
  // Drop the stale WebSocket; a new one will open on the new SW target.
  ctx.pool.close();

  // Step 5–6: wait, then re-discover the new SW target.
  await new Promise((r) => setTimeout(r, waitSeconds * 1000));
  const newSw = await waitForSw(ctx.pool, extId, waitSeconds * 2000);
  const newTarget = await ctx.pool.get(newSw);
  await newTarget.send('Runtime.enable');

  // Read the new version for reporting.
  let newVersion = '';
  try {
    newVersion =
      (await evalInTarget<string>(newTarget, 'chrome.runtime.getManifest().version')) || '';
  } catch {
    // non-fatal
  }

  if (noInject || contentScripts.length === 0) {
    return {
      ok: true,
      swVersion: newVersion,
      previousVersion: oldVersion,
      tabs: [],
      reinjected: 0,
      failed: 0,
      skipped: true,
      durationMs: Date.now() - startedAt,
    };
  }

  // Step 7: for each content_scripts entry, inject into matching tabs.
  interface InjectResult {
    tabId: number;
    url?: string;
    status: 'ok' | 'error';
    error?: string;
  }
  const allResults: InjectResult[] = [];
  for (const cs of contentScripts) {
    if (!cs.matches || cs.matches.length === 0) continue;
    const jsFiles = cs.js ?? [];
    const cssFiles = cs.css ?? [];
    // Build one eval expression that does the query + per-tab injection and returns a result array.
    const expr = `
      (async () => {
        const tabs = await chrome.tabs.query({ url: ${JSON.stringify(cs.matches)} });
        const out = [];
        for (const t of tabs) {
          try {
            ${jsFiles.length > 0
              ? `await chrome.scripting.executeScript({ target: { tabId: t.id${cs.all_frames ? ', allFrames: true' : ''} }, files: ${JSON.stringify(jsFiles)} });`
              : ''}
            ${cssFiles.length > 0
              ? `await chrome.scripting.insertCSS({ target: { tabId: t.id${cs.all_frames ? ', allFrames: true' : ''} }, files: ${JSON.stringify(cssFiles)} });`
              : ''}
            out.push({ tabId: t.id, url: t.url, status: 'ok' });
          } catch (e) {
            out.push({ tabId: t.id, url: t.url, status: 'error', error: String(e && e.message || e) });
          }
        }
        return JSON.stringify(out);
      })()
    `;
    const value = await evalInTarget<string>(newTarget, expr, {
      awaitPromise: true,
      errorPrefix: 'hot-reload inject',
    });
    const results = JSON.parse(value || '[]') as InjectResult[];
    allResults.push(...results);
    if (verbose) {
      // Verbose output is surfaced via log — the structured response carries the per-tab detail.
      // Structured logging happens through the main log stream which the CLI doesn't see,
      // so we just include verbose=true in the response; CLI rendering handles display.
    }
  }

  const reinjected = allResults.filter((r) => r.status === 'ok').length;
  const failed = allResults.filter((r) => r.status === 'error').length;

  return {
    ok: failed === 0,
    swVersion: newVersion,
    previousVersion: oldVersion,
    tabs: allResults,
    reinjected,
    failed,
    skipped: false,
    durationMs: Date.now() - startedAt,
    ...(verbose ? { verbose: true } : {}),
  };
});

async function ensureSwLogSubscription(ctx: Ctx, extId: string): Promise<SwLogSubscription> {
  const existing = ctx.swLogs.get(extId);
  if (existing) {
    // Check if the underlying target is still alive. After a hot-reload the
    // SW target id changes, so the old subscription is dead.
    const targets = await ctx.pool.list();
    if (targets.some((t) => t.id === existing.targetId && t.type === 'service_worker')) {
      return existing;
    }
    ctx.swLogs.delete(extId);
  }

  const { target, info: targetInfo } = await getSwTarget(ctx, extId);
  const buf = new CircularBuffer<ConsoleEntry>(BUFFER_CAP);
  target.on((event) => {
    if (event.method === 'Runtime.consoleAPICalled') {
      const p = event.params as {
        type?: string;
        args?: Array<{ value?: unknown; description?: string }>;
        timestamp?: number;
      };
      const text = (p.args || [])
        .map((a) => (a.value !== undefined ? stringifyArg(a.value) : (a.description ?? '')))
        .join(' ');
      const entry: ConsoleEntry = {
        timestamp: p.timestamp ? Math.round(p.timestamp) : Date.now(),
        level: (p.type as ConsoleEntry['level']) ?? 'log',
        text,
        source: 'service_worker',
        targetId: targetInfo.id,
      };
      buf.push(entry);
      const listeners = ctx.swLogListeners.get(extId);
      if (listeners) for (const l of listeners) l(entry);
    } else if (event.method === 'Runtime.exceptionThrown') {
      const p = event.params as { exceptionDetails?: { text?: string; exception?: { description?: string } } };
      const text = p.exceptionDetails?.exception?.description
        ?? p.exceptionDetails?.text
        ?? '[unknown SW exception]';
      const entry: ConsoleEntry = {
        timestamp: Date.now(),
        level: 'error',
        text: `[exception] ${text}`,
        source: 'service_worker',
        targetId: targetInfo.id,
      };
      buf.push(entry);
      const listeners = ctx.swLogListeners.get(extId);
      if (listeners) for (const l of listeners) l(entry);
    }
  });
  const sub: SwLogSubscription = { targetId: targetInfo.id, buf };
  ctx.swLogs.set(extId, sub);
  return sub;
}

function stringifyArg(v: unknown): string {
  if (v === null || v === undefined) return String(v);
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

register('ext.sw.logs', async (ctx, args, opts) => {
  const extId = String(args[0] ?? '');
  if (!extId) throw new Error('Usage: ext sw <ext-id> logs [--last N] [--errors]');
  const sub = await ensureSwLogSubscription(ctx, extId);
  const n = opts.last ? Number(opts.last) : 200;
  const entries = sub.buf.last(n);
  const errorsOnly = Boolean(opts.errors);
  return errorsOnly ? entries.filter((e) => e.level === 'error') : entries;
});

register('ext.sw.eval', async (ctx, args) => {
  const extId = String(args[0] ?? '');
  const js = String(args[1] ?? '');
  if (!extId || !js) throw new Error('Usage: ext sw <ext-id> eval <js>');
  markDelivered();
  const { target } = await getSwTarget(ctx, extId);
  const value = await evalInTarget(target, js, {
    awaitPromise: true,
    wrapIife: true,
    errorPrefix: 'SW eval',
    fallbackDescription: true,
  });
  return value ?? null;
});

register('ext.storage', async (ctx, args) => {
  const extId = String(args[0] ?? '');
  const area = String(args[1] ?? 'local');
  const op = String(args[2] ?? 'get');
  if (!extId) throw new Error('Usage: ext storage <ext-id> [local|session|sync] [get|set|clear] [key] [value]');
  if (!['local', 'session', 'sync'].includes(area)) throw new Error(`Unknown area: ${area}`);
  if (op !== 'get') markDelivered();
  const { target } = await getSwTarget(ctx, extId);

  let expr: string;
  if (op === 'get') {
    const key = args[3] ? JSON.stringify(String(args[3])) : 'null';
    expr = `chrome.storage.${area}.get(${key})`;
  } else if (op === 'set') {
    const key = String(args[3] ?? '');
    const value = String(args[4] ?? '');
    if (!key) throw new Error('Usage: ext storage <ext-id> <area> set <key> <value>');
    let parsed: unknown = value;
    try {
      parsed = JSON.parse(value);
    } catch {
      // leave as string
    }
    expr = `chrome.storage.${area}.set(${JSON.stringify({ [key]: parsed })})`;
  } else if (op === 'clear') {
    expr = `chrome.storage.${area}.clear()`;
  } else {
    throw new Error(`Unknown op: ${op}`);
  }
  const value = await evalInTarget(target, expr, {
    awaitPromise: true,
    wrapIife: true,
    errorPrefix: 'ext storage',
  });
  return value ?? { ok: true };
});

register('ext.message', async (ctx, args) => {
  const extId = String(args[0] ?? '');
  const payloadRaw = String(args[1] ?? '');
  if (!extId || !payloadRaw) throw new Error('Usage: ext message <ext-id> <json-payload>');
  markDelivered();
  let payload: unknown;
  try {
    payload = JSON.parse(payloadRaw);
  } catch {
    // Allow raw strings too — wrap as {data: <string>}
    payload = payloadRaw;
  }
  const { target } = await getSwTarget(ctx, extId);
  // chrome.runtime.sendMessage from inside the SW with a recipient extension
  // ID round-trips through the extension's own onMessage listeners. For
  // cross-extension messaging, the SW would need to already be authorised.
  const expr = `
    (async () => {
      try {
        const resp = await chrome.runtime.sendMessage(${JSON.stringify(extId)}, ${JSON.stringify(payload)});
        return { ok: true, response: resp === undefined ? null : resp };
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }
    })()
  `;
  const value = await evalInTarget(target, expr, {
    awaitPromise: true,
    errorPrefix: 'ext message',
  });
  return value ?? null;
});

// Shared eval-in-extension-page helper. `filter` decides which of the
// extension's `page` targets we talk to; the CLI wraps this with distinct
// verbs (panel, popup, options) so the user's intent is explicit.
async function extViewEval(
  ctx: Ctx,
  extId: string,
  js: string,
  filter: (url: string) => boolean,
  label: string,
): Promise<unknown> {
  if (!extId || !js) throw new Error(`Usage: ext ${label} <ext-id> eval <js>`);
  const pages = (await ctx.pool.findByExtensionId(extId, 'page')).filter((t) => filter(t.url));
  if (pages.length === 0) {
    throw new DaemonError(
      `No ${label} page open for ${extId}. Open it first (e.g. via gesture click on the extension icon).`,
      3,
    );
  }
  const target = await ctx.pool.get(pages[0]);
  await target.send('Runtime.enable');
  const value = await evalInTarget(target, js, {
    awaitPromise: true,
    wrapIife: true,
    errorPrefix: `${label} eval`,
  });
  return value ?? null;
}

// The three ext-view eval verbs differ only in label + URL filter.
// Popups are transient (target only exists while open); options pages
// are normal tabs (options.html / options_ui); panels live in the
// side panel frame (sidepanel.html).
const EXT_VIEW_FILTERS: Array<{ label: string; match: RegExp }> = [
  { label: 'panel', match: /\/sidepanel\.html|sidePanel|panel\.html/i },
  { label: 'popup', match: /\/popup\.html|\/popup\.htm|default_popup/i },
  { label: 'options', match: /\/options\.html|\/options\/|options_ui/i },
];

for (const { label, match } of EXT_VIEW_FILTERS) {
  register(`ext.${label}.eval`, async (ctx, args) => {
    const extId = String(args[0] ?? '');
    const js = String(args[1] ?? '');
    return extViewEval(ctx, extId, js, (url) => match.test(url), label);
  });
}

// ─── Gesture commands (real Input.dispatch*) ───────────────────

/**
 * Run `fn` with a raw CDP sender for the active tab: the bridge's
 * `chrome.debugger` relay in bridge mode, a short-lived Playwright CDP
 * session otherwise. Gestures are the same Input.dispatch* calls either way.
 * `on` subscribes to events on that same session (drag needs
 * Input.dragIntercepted from the session that enabled interception).
 */
async function withInput<T>(ctx: Ctx, fn: (send: InputSend, on: InputOn) => Promise<T>): Promise<T> {
  if (ctx.bridgeMode) {
    // Pinned to the verb's peer, so a concurrent `bridge use` can't split
    // one gesture across two browsers.
    const io = bridgeInputIO(verbBridge(ctx));
    return fn(io.send, io.on);
  }
  const page = await activePage(ctx);
  return withCdpSession(page, (session) => {
    const on: InputOn = (method, listener) => {
      const l = (params: unknown) => listener((params ?? {}) as Record<string, unknown>);
      session.on(method as never, l as never);
      return () => { session.off(method as never, l as never); };
    };
    return fn((method, params) => session.send(method as never, params as never), on);
  });
}

async function gestureViewport(ctx: Ctx): Promise<{ width: number; height: number }> {
  if (ctx.bridgeMode) {
    const v = await bridgeEvaluate(verbBridge(ctx), '({ width: innerWidth, height: innerHeight })').catch(() => null) as
      { width?: number; height?: number } | null;
    return { width: v?.width || 1280, height: v?.height || 720 };
  }
  const page = await activePage(ctx);
  // innerWidth/innerHeight, not viewportSize(): that is null unless emulation
  // was set, so it ignores a real window resize (`window size`).
  const v = await page.evaluate('({ width: innerWidth, height: innerHeight })').catch(() => null) as
    { width?: number; height?: number } | null;
  if (v?.width && v?.height) return { width: v.width, height: v.height };
  return page.viewportSize() ?? { width: 1280, height: 720 };
}

/**
 * Viewport point at the centre of `target` (@ref or selector), scrolled into
 * view first. Aims at the visible part (box ∩ viewport) so an element taller
 * than the window still gets a point the wheel can land on.
 */
async function gestureTargetPoint(ctx: Ctx, target: string): Promise<{ x: number; y: number }> {
  let box: { x: number; y: number; width: number; height: number } | null;
  if (ctx.bridgeMode) {
    // bridgeBox scrolls into view if needed, then reads the box model.
    box = await bridgeBox(verbBridge(ctx), await resolveBridgeTarget(ctx, target), target);
  } else {
    const loc = await resolveRef(ctx, target, await activePage(ctx));
    await loc.scrollIntoViewIfNeeded();
    box = await loc.boundingBox();
  }
  if (!box || box.width <= 0 || box.height <= 0) {
    throw new Error(`gesture: ${target} has no visible box to aim at`);
  }
  const vp = await gestureViewport(ctx);
  // Centre of box ∩ viewport, so a partly visible element is hit on its
  // visible part, not at a clamped point that may sit outside it.
  const left = Math.max(box.x, 0);
  const top = Math.max(box.y, 0);
  const right = Math.min(box.x + box.width, vp.width);
  const bottom = Math.min(box.y + box.height, vp.height);
  if (right <= left || bottom <= top) {
    throw new Error(`gesture: ${target} is outside the viewport after scrolling`);
  }
  return { x: (left + right) / 2, y: (top + bottom) / 2 };
}

function parseGesturePoint(spec: string): { x: number; y: number } {
  const [xs, ys] = spec.split(',').map((s) => s.trim());
  const x = Number(xs);
  const y = Number(ys);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`Invalid coords: ${spec}`);
  return { x, y };
}

// hover, drag, gesture click/dblclick/tripleclick/rightclick/hover: src/input.ts.
registerInput<Ctx>({
  register, withInput, verbBridge, resolveBridgeTarget, resolveRef, activePage, requireTarget, parseGesturePoint,
});

// ─── Profiling ─────────────────────────────────────────────────

interface MetricsSnapshot {
  at: number;
  metrics: Record<string, number>;
}

function metricsToMap(result: unknown): Record<string, number> {
  const r = result as { metrics?: Array<{ name: string; value: number }> };
  const out: Record<string, number> = {};
  for (const m of r.metrics || []) out[m.name] = m.value;
  return out;
}

async function takeMetricsViaSession(session: {
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
}): Promise<Record<string, number>> {
  await session.send('Performance.enable');
  const result = await session.send('Performance.getMetrics');
  return metricsToMap(result);
}

async function captureHeapSnapshot(
  cdpSession: { send: (m: string, p?: Record<string, unknown>) => Promise<unknown>; on?: unknown },
  outPath: string,
): Promise<void> {
  // Both the Playwright CDPSession and our raw CdpTarget wrap the same
  // protocol. HeapProfiler streams chunks via HeapProfiler.addHeapSnapshotChunk
  // events rather than returning the payload from takeHeapSnapshot directly,
  // so we need an event listener regardless of the session flavour.
  const listener = (event: unknown) => {
    const e = event as { method?: string; params?: { chunk?: string } };
    if (e.method === 'HeapProfiler.addHeapSnapshotChunk' && e.params?.chunk) {
      fs.appendFileSync(outPath, e.params.chunk);
    }
  };
  const off = attachSessionListener(cdpSession, listener);
  try {
    await cdpSession.send('HeapProfiler.enable');
    await cdpSession.send('HeapProfiler.collectGarbage');
    // Truncate the file before streaming in new chunks.
    fs.writeFileSync(outPath, '');
    await cdpSession.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  } finally {
    off();
  }
}

type CdpSend = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

function asCdpSend(session: unknown): { send: CdpSend } {
  return session as { send: CdpSend };
}

function attachSessionListener(sess: unknown, cb: (event: unknown) => void): () => void {
  // Playwright CDPSession: has `.on(eventName, handler)` — we hook the
  // wildcard 'HeapProfiler.addHeapSnapshotChunk' event.
  const s = sess as {
    on?: (e: string, h: (p: unknown) => void) => void;
    off?: (e: string, h: (p: unknown) => void) => void;
  };
  if (s.on && typeof s.on === 'function' && typeof s.off === 'function') {
    const h = (params: unknown) => cb({ method: 'HeapProfiler.addHeapSnapshotChunk', params });
    s.on('HeapProfiler.addHeapSnapshotChunk', h);
    return () => s.off!('HeapProfiler.addHeapSnapshotChunk', h);
  }
  // Raw CdpTarget: its .on takes a CdpEvent consumer that fires for every event.
  const t = sess as { on?: (h: (e: unknown) => void) => () => void };
  if (t.on) {
    return t.on(cb);
  }
  return () => undefined;
}

register('profile', async (ctx, _args, opts) => {
  const durationMs = opts.duration ? Number(opts.duration) * 1000 : 0;
  const heap = Boolean(opts.heap);
  const extId = opts.extension ? String(opts.extension) : null;

  const dir = `${ctx.stateDir}/profiles`;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const base = `${dir}/${extId ? `ext-${extId}-${ts}` : `tab-${ts}`}`;

  let startMetrics: Record<string, number> = {};
  let endMetrics: Record<string, number> | null = null;
  let target = extId ? `ext:${extId}` : 'active-tab';
  let heapPath: string | null = null;

  if (extId) {
    const sws = await ctx.pool.findByExtensionId(extId, 'service_worker');
    if (sws.length === 0) throw new DaemonError(`No service worker for ${extId}`, 3);
    const swTarget = await ctx.pool.get(sws[0]);
    startMetrics = await takeMetricsViaSession(swTarget);
    if (durationMs > 0) {
      await new Promise((r) => setTimeout(r, durationMs));
      endMetrics = await takeMetricsViaSession(swTarget);
    }
    if (heap) {
      heapPath = `${base}.heapsnapshot`;
      await captureHeapSnapshot(swTarget, heapPath);
    }
  } else {
    const page = await activePage(ctx);
    await withCdpSession(page, async (session) => {
      const sendable = asCdpSend(session);
      startMetrics = await takeMetricsViaSession(sendable);
      if (durationMs > 0) {
        await new Promise((r) => setTimeout(r, durationMs));
        endMetrics = await takeMetricsViaSession(sendable);
      }
      if (heap) {
        heapPath = `${base}.heapsnapshot`;
        await captureHeapSnapshot(sendable, heapPath);
      }
    });
    target = `tab:${page.url()}`;
  }

  const deltas: Record<string, number> = {};
  if (endMetrics) {
    for (const k of Object.keys(endMetrics)) {
      const s = startMetrics[k] ?? 0;
      deltas[k] = endMetrics[k] - s;
    }
  }

  const report = {
    at: new Date().toISOString(),
    target,
    durationMs,
    start: { at: Date.now() - durationMs, metrics: startMetrics } satisfies MetricsSnapshot,
    end: endMetrics ? ({ at: Date.now(), metrics: endMetrics } satisfies MetricsSnapshot) : null,
    deltas: endMetrics ? deltas : null,
    heapSnapshotPath: heapPath,
  };
  const reportPath = `${base}.json`;
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  return { reportPath, ...report };
});

// ─── accessibility (alias a11y) — axe-core audit ───────────────────────
//
// Works on both transports (bridge path: accessibilityAuditBridge below).
// Injects the vendored, unmodified axe-core (vendor/axe-core/axe.min.js,
// pinned v4.14.1) into the active page and runs it. The ~0.65 MB source is
// shipped in 128 KB chunks through page.evaluate so a transport with a
// message size cap (the bridge) never sees one huge payload.
// Output is slimmed: passes/inapplicable are dropped, nodes capped at 10 per
// rule. `failed` is true only for serious/critical violations; the Rust CLI
// maps it to exit code 1. `incomplete` means "needs review", never fails.

const A11Y_DEFAULT_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const A11Y_MAX_NODES = 10;
const A11Y_CHUNK = 128 * 1024;

function axeSource(): string {
  if (typeof __GHAX_AXE_SOURCE__ !== 'undefined') return __GHAX_AXE_SOURCE__;
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../vendor/axe-core/axe.min.js', '../../vendor/axe-core/axe.min.js']) {
    const p = path.join(here, rel);
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
  }
  throw new DaemonError('accessibility: axe-core source not found (vendor/axe-core/axe.min.js). Rebuild with npm run build.', 4);
}

interface A11yNode { target: unknown; html?: string; failureSummary?: string }
interface A11yRule { id: string; impact?: string | null; help: string; helpUrl: string; nodes: A11yNode[] }

function slimAxeRules(rules: A11yRule[]) {
  return rules.map((r) => ({
    id: r.id,
    impact: r.impact ?? null,
    help: r.help,
    helpUrl: r.helpUrl,
    nodeCount: r.nodes.length,
    nodes: r.nodes.slice(0, A11Y_MAX_NODES).map((n) => ({
      target: n.target,
      html: (n.html ?? '').slice(0, 200),
      failureSummary: n.failureSummary ?? '',
    })),
  }));
}

// Iframes: the vendored axe is injected into every frame in page.frames()
// (axe's iframe support needs axe present in each frame) and run once from
// the top frame, so same-origin iframe content is audited in one pass.
// Frames that cannot be injected (detached, navigating) are listed in
// skippedFrames. The page's own window.axe is never trusted: the prior value
// is stashed, the vendored copy replaces it, and the prior value is restored.
type A11yFrame = ReturnType<Page['frames']>[number];

async function injectAxe(frame: A11yFrame, src: string, nonce: string): Promise<void> {
  await frame.evaluate((n: string) => {
    const w = window as any;
    w.__ghaxAxeNonce = n;
    w.__ghaxAxePrev = { had: Object.prototype.hasOwnProperty.call(w, 'axe'), val: w.axe };
    w.__ghaxAxeBuf = [];
  }, nonce);
  for (let i = 0; i < src.length; i += A11Y_CHUNK) {
    await frame.evaluate((c: string) => { (window as any).__ghaxAxeBuf.push(c); }, src.slice(i, i + A11Y_CHUNK));
  }
  await frame.evaluate(() => {
    const w = window as any;
    const code = w.__ghaxAxeBuf.join('');
    delete w.__ghaxAxeBuf;
    delete w.axe; // a page stub or a <div id="axe"> must not shadow the vendored copy
    // Intentional: axe-core is vendored, unmodified, and reassembled from chunks.
    // oxlint-disable-next-line no-eval
    (0, eval)(code);
  });
}

// Only touches frames still carrying this run's nonce, so a page that
// navigated mid-audit never loses its own window.axe.
async function restoreAxe(frame: A11yFrame, nonce: string): Promise<void> {
  await frame.evaluate((n: string) => {
    const w = window as any;
    if (w.__ghaxAxeNonce !== n) return;
    delete w.__ghaxAxeNonce;
    const prev = w.__ghaxAxePrev;
    delete w.__ghaxAxePrev;
    delete w.axe;
    if (prev && prev.had) w.axe = prev.val;
  }, nonce);
}

type A11yRaw = { stale?: boolean; unknownTags?: string[]; ruleCount: number; axeVersion: string; url?: string; violations?: A11yRule[]; incomplete?: A11yRule[] };

const a11yUnknownTags = (t: string[]) =>
  new DaemonError(`accessibility: unknown --tags ${t.join(',')} (try wcag2a, wcag2aa, wcag21aa, wcag22aa, best-practice)`, 2);
const a11yChanged = (where: string) =>
  new DaemonError(`accessibility: page changed during accessibility audit (navigation in ${where}), re-run`, 4);

function a11yReport(raw: A11yRaw, tags: string[], skippedFrames: Array<{ url: string; reason: string }>) {
  const violations = slimAxeRules(raw.violations ?? []);
  const incomplete = slimAxeRules(raw.incomplete ?? []);
  return {
    url: raw.url,
    tags,
    axeVersion: raw.axeVersion,
    ruleCount: raw.ruleCount,
    skippedFrames,
    violations,
    incomplete,
    counts: { violations: violations.length, incomplete: incomplete.length },
    failed: violations.some((v) => v.impact === 'serious' || v.impact === 'critical'),
  };
}

async function accessibilityAudit(ctx: Ctx, opts: Record<string, unknown>): Promise<unknown> {
  if (opts.tags !== undefined && (typeof opts.tags !== 'string' || !opts.tags.trim())) {
    throw new DaemonError('accessibility: --tags needs a comma-separated value, e.g. --tags wcag2a,wcag2aa', 2);
  }
  const tags = typeof opts.tags === 'string'
    ? opts.tags.split(',').map((t) => t.trim()).filter(Boolean)
    : A11Y_DEFAULT_TAGS;
  if (!tags.length) throw new DaemonError('accessibility: --tags needs a comma-separated value, e.g. --tags wcag2a,wcag2aa', 2);
  const url = typeof opts.url === 'string' && opts.url ? opts.url : null;
  if (ctx.bridgeMode) return accessibilityAuditBridge(ctx, tags, url);
  const page = await activePage(ctx);
  if (url) {
    await page.goto(url, { waitUntil: 'load' });
  }
  const src = axeSource();
  const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  const injected: A11yFrame[] = [];
  const attempted: A11yFrame[] = [];
  const skippedFrames: Array<{ url: string; reason: string }> = [];
  // A navigation, attach or detach between injection and the end of axe.run
  // can yield a false clean (the new page's own axe, or a child frame axe
  // silently drops), so any such event fails the audit.
  let changedIn: string | null = null;
  const onChange = (f: A11yFrame) => { if (changedIn === null) changedIn = f.url() || 'about:blank'; };
  page.on('framenavigated', onChange);
  page.on('frameattached', onChange);
  page.on('framedetached', onChange);
  const changedError = () => a11yChanged(changedIn ?? page.url());
  try {
    for (const f of page.frames()) {
      if (f.isDetached()) { skippedFrames.push({ url: f.url(), reason: 'detached' }); continue; }
      attempted.push(f);
      try {
        await injectAxe(f, src, nonce);
        injected.push(f);
      } catch (e) {
        skippedFrames.push({ url: f.url(), reason: (e as Error).message.split('\n')[0] });
      }
    }
    const top = page.mainFrame();
    if (changedIn !== null) throw changedError();
    if (!injected.includes(top)) throw new DaemonError('accessibility: could not inject axe-core into the top frame', 4);
    let raw: A11yRaw;
    try {
      raw = await top.evaluate(async ([runTags, n]: [string[], string]) => {
        const w = window as any;
        if (w.__ghaxAxeNonce !== n) return { stale: true, ruleCount: 0, axeVersion: '' };
        const axe = w.axe;
        const unknownTags = runTags.filter((t) => axe.getRules([t]).length === 0);
        if (unknownTags.length) return { unknownTags, ruleCount: 0, axeVersion: axe.version as string };
        const ruleCount = axe.getRules(runTags).length;
        const r = await axe.run(document, { runOnly: { type: 'tag', values: runTags } });
        if (w.__ghaxAxeNonce !== n) return { stale: true, ruleCount: 0, axeVersion: '' };
        return { ruleCount, axeVersion: axe.version as string, url: location.href, violations: r.violations, incomplete: r.incomplete };
      }, [tags, nonce] as [string[], string]);
    } catch (e) {
      if (changedIn !== null) throw changedError();
      throw e;
    }
    if (raw.unknownTags?.length) throw a11yUnknownTags(raw.unknownTags);
    if (raw.stale || changedIn !== null) throw changedError();
    return a11yReport(raw, tags, skippedFrames);
  } finally {
    page.off('framenavigated', onChange);
    page.off('frameattached', onChange);
    page.off('framedetached', onChange);
    for (const f of attempted) {
      try { await restoreAxe(f, nonce); } catch { /* frame detached or navigated away */ }
    }
  }
}

// Bridge path. Same steps as above, over Runtime.evaluate through the relay:
// every frame whose default execution context the page state tracks (the
// main frame and same-process iframes) gets the vendored axe in A11Y_CHUNK
// pieces, one Runtime.evaluate each, well under the bridge's message size,
// and axe.run starts in the top frame. Out-of-process (cross-origin) iframes
// live in targets the tab's debugger session doesn't see, so they are listed
// in skippedFrames and axe's wait for them is shortened. A navigation, frame
// attach or detach on the pinned peer during the audit fails it (exit 4), and
// the nonce is re-checked inside the page before and after axe.run.
const A11Y_MISMATCH = 'bridge: frame count mismatch, some frames may be unaudited';
async function accessibilityAuditBridge(ctx: Ctx, tags: string[], url: string | null): Promise<unknown> {
  const bridge = verbBridge(ctx);
  if (url) {
    markDelivered();
    clearSnapshotRefs(ctx, 'the tab navigated (accessibility --url)');
    await bridgeGoto(bridge, url);
  }
  const src = axeSource();
  const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  const J = JSON.stringify;
  const skippedFrames: Array<{ url: string; reason: string }> = [];
  let changedIn: string | null = null;
  const off = bridge.bridge.onEvent((ev: BridgeEvent) => {
    if (bridge.instanceId !== null && ev.instanceId !== bridge.instanceId) return;
    if (ev.method !== 'Page.frameNavigated' && ev.method !== 'Page.frameAttached' && ev.method !== 'Page.frameDetached') return;
    const p = ev.params as { frame?: { url?: string }; frameId?: string };
    if (changedIn === null) changedIn = p.frame?.url || (p.frameId ? `frame ${p.frameId}` : 'about:blank');
  });
  const attempted: string[] = [];
  const evalIn = (uid: string, expr: string, timeoutMs?: number) =>
    bridgeEvaluate(bridge, expr, { uniqueContextId: uid, timeoutMs });
  try {
    type FrameNode = { frame?: { id?: string; url?: string }; childFrames?: FrameNode[] };
    const tree = await bridge.send('Page.getFrameTree', {}) as { frameTree?: FrameNode };
    const contexts = verbPeerState(ctx, bridge).contexts;
    const frameIds: string[] = [];
    const collect = (n: FrameNode | undefined) => {
      if (n?.frame?.id) frameIds.push(n.frame.id);
      for (const c of n?.childFrames ?? []) collect(c);
    };
    collect(tree.frameTree);
    // The page state can lag a navigation (a main-frame frameNavigated clears
    // contexts that were announced just before it), so when any frame has no
    // tracked default context, have Runtime re-announce every live one.
    if (frameIds.some((id) => !contexts.has(id))) {
      await reannounceRuntime(ctx, bridge);
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline && frameIds.some((id) => !contexts.has(id))) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    const topUid = (tree.frameTree?.frame?.id && contexts.get(tree.frameTree.frame.id)?.uniqueId)
      || await mainFrameContextId(ctx, 1000, bridge);
    if (!topUid) throw new DaemonError('accessibility: no live execution context in the top frame, re-run', 4);
    // childUrls: the frame-tree children of this frame. Out-of-process iframes
    // are missing from the tab's frame tree, so each injected frame also
    // reports its own <iframe>/<frame> elements and the surplus is skipped.
    const frames: Array<{ uid: string; url: string; childUrls: string[] }> = [];
    const walk = (n: FrameNode | undefined) => {
      const uid = n?.frame?.id ? contexts.get(n.frame.id)?.uniqueId : undefined;
      const childUrls = (n?.childFrames ?? []).map((c) => c.frame?.url ?? '');
      if (n === tree.frameTree) frames.push({ uid: topUid, url: n?.frame?.url ?? '', childUrls });
      else if (uid) frames.push({ uid, url: n?.frame?.url ?? '', childUrls });
      else skippedFrames.push({ url: n?.frame?.url ?? '', reason: 'bridge: iframes not audited' });
      for (const c of n?.childFrames ?? []) walk(c);
    };
    walk(tree.frameTree);
    for (const f of frames) {
      attempted.push(f.uid);
      try {
        const elementUrls = await evalIn(f.uid, `(() => { const w = window; w.__ghaxAxeNonce = ${J(nonce)}; w.__ghaxAxePrev = { had: Object.prototype.hasOwnProperty.call(w, 'axe'), val: w.axe }; w.__ghaxAxeBuf = []; const out = []; const seen = (r) => { for (const e of r.querySelectorAll('iframe, frame')) out.push(e.src || 'about:blank'); for (const h of r.querySelectorAll('*')) if (h.shadowRoot) seen(h.shadowRoot); }; seen(document); return out; })()`) as string[];
        const known = [...f.childUrls];
        const unmatched = (elementUrls ?? []).filter((u) => {
          const i = known.indexOf(u);
          if (i < 0) return true;
          known.splice(i, 1);
          return false;
        });
        const surplus = (elementUrls ?? []).length - f.childUrls.length;
        for (let i = 0; i < surplus; i++) skippedFrames.push({ url: unmatched[i] ?? '', reason: 'bridge: iframes not audited' });
        // Fewer reachable elements than frame-tree children: some live in
        // closed shadow roots, so the cross-origin count can't be reconciled.
        if (surplus < 0 && !skippedFrames.some((x) => x.reason === A11Y_MISMATCH)) {
          skippedFrames.push({ url: '', reason: A11Y_MISMATCH });
        }
        for (let i = 0; i < src.length; i += A11Y_CHUNK) {
          await evalIn(f.uid, `window.__ghaxAxeBuf.push(${J(src.slice(i, i + A11Y_CHUNK))}), true`);
        }
        // A page stub or a <div id="axe"> must not shadow the vendored copy.
        await evalIn(f.uid, `(() => { const w = window; const code = w.__ghaxAxeBuf.join(''); delete w.__ghaxAxeBuf; delete w.axe; (0, eval)(code); return true; })()`);
      } catch (e) {
        if (f.uid === topUid) {
          if (changedIn !== null || isStaleContextError(e)) throw a11yChanged(changedIn ?? 'the top frame');
          throw new DaemonError(`accessibility: could not inject axe-core into the top frame: ${(e as Error).message.split('\n')[0]}`, 4);
        }
        skippedFrames.push({ url: f.url, reason: (e as Error).message.split('\n')[0] });
      }
    }
    if (changedIn !== null) throw a11yChanged(changedIn);
    const runOpts = skippedFrames.length ? ', frameWaitTime: 5000' : '';
    let raw: A11yRaw;
    try {
      raw = await evalIn(topUid, `(async () => {
        const w = window; const n = ${J(nonce)}; const runTags = ${J(tags)};
        if (w.__ghaxAxeNonce !== n) return { stale: true, ruleCount: 0, axeVersion: '' };
        const axe = w.axe;
        const unknownTags = runTags.filter((t) => axe.getRules([t]).length === 0);
        if (unknownTags.length) return { unknownTags, ruleCount: 0, axeVersion: axe.version };
        const ruleCount = axe.getRules(runTags).length;
        const r = await axe.run(document, { runOnly: { type: 'tag', values: runTags }${runOpts} });
        if (w.__ghaxAxeNonce !== n) return { stale: true, ruleCount: 0, axeVersion: '' };
        return { ruleCount, axeVersion: axe.version, url: location.href, violations: r.violations, incomplete: r.incomplete };
      })()`, 120_000) as A11yRaw;
    } catch (e) {
      if (changedIn !== null || isStaleContextError(e)) throw a11yChanged(changedIn ?? 'the top frame');
      throw e;
    }
    if (raw.unknownTags?.length) throw a11yUnknownTags(raw.unknownTags);
    if (raw.stale || changedIn !== null) throw a11yChanged(changedIn ?? 'the top frame');
    return a11yReport(raw, tags, skippedFrames);
  } finally {
    off();
    // Only frames still carrying this run's nonce, so a page that navigated
    // mid-audit never loses its own window.axe.
    for (const uid of attempted) {
      await evalIn(uid, `(() => { const w = window; if (w.__ghaxAxeNonce !== ${J(nonce)}) return; delete w.__ghaxAxeNonce; const prev = w.__ghaxAxePrev; delete w.__ghaxAxePrev; delete w.__ghaxAxeBuf; delete w.axe; if (prev && prev.had) w.axe = prev.val; })()`)
        .catch(() => { /* frame detached or navigated away */ });
    }
  }
}

// `a11y` stays registered so an older CLI keeps working against this daemon.
register('accessibility', (ctx, _args, opts) => accessibilityAudit(ctx, opts));
register('a11y', (ctx, _args, opts) => accessibilityAudit(ctx, opts));

// ─── perf — Core Web Vitals + navigation timing ────────────────
//
// Reads the page's own performance timeline rather than setting up an
// observer mid-session. That means results reflect what's happened since
// page load, which is what users want 99% of the time ("how did this page
// load just now?").
//
// LCP is the most recent `largest-contentful-paint` entry. CLS is the sum
// of all `layout-shift` values excluding those with `hadRecentInput` (per
// web-vitals spec). FCP comes from the `paint` entries. TTFB is derived
// from the single `navigation` entry. INP requires user input to fire, so
// it's null for headless/scripted sessions and noted as such.
//
// Users can pass --wait <ms> to settle late paints (common for SPAs that
// finish hydrating after the load event). Without --wait we just read
// whatever's currently in the timeline.

register('perf', async (ctx, _args, opts) => {
  const waitMs = opts.wait ? Number(opts.wait) : 0;
  const page = await activePage(ctx);
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
  const result = await page.evaluate(async () => {
    const nav = (performance.getEntriesByType('navigation')[0] ?? null) as
      | PerformanceNavigationTiming
      | null;
    const paints = performance.getEntriesByType('paint') as PerformanceEntry[];
    const fcp = paints.find((p) => p.name === 'first-contentful-paint')?.startTime ?? null;
    const fp = paints.find((p) => p.name === 'first-paint')?.startTime ?? null;

    // LCP, CLS, and longtask entries don't live in the default performance
    // timeline buffer — they only surface via a PerformanceObserver set up
    // with `buffered: true`. Browsers deliver those buffered entries on the
    // next task, not synchronously, so we set up all three observers and
    // wait a common window before reading. Inline rather than a helper to
    // keep the function source trivially serializable for page.evaluate.
    const lcpBuf: any[] = [];
    const clsBuf: any[] = [];
    const longtaskBuf: any[] = [];
    const startObserver = (type: string, buf: any[]) => {
      try {
        const obs = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) buf.push(e);
        });
        obs.observe({ type, buffered: true });
        return obs;
      } catch {
        return null;
      }
    };
    const lcpObs = startObserver('largest-contentful-paint', lcpBuf);
    const clsObs = startObserver('layout-shift', clsBuf);
    const ltObs = startObserver('longtask', longtaskBuf);
    await new Promise((r) => setTimeout(r, 300));
    lcpObs?.disconnect();
    clsObs?.disconnect();
    ltObs?.disconnect();
    const lcpEntries = lcpBuf as Array<{ renderTime: number; loadTime: number; size: number; url?: string }>;
    const clsEntries = clsBuf as Array<{ value: number; hadRecentInput: boolean }>;
    const longTaskEntries = longtaskBuf as Array<{ startTime: number; duration: number }>;

    const lastLcp = lcpEntries[lcpEntries.length - 1];
    const lcp = lastLcp ? (lastLcp.renderTime || lastLcp.loadTime) : null;
    const lcpSize = lastLcp ? lastLcp.size : null;
    const lcpUrl = lastLcp?.url ?? null;
    const cls = clsEntries.reduce((acc, s) => acc + (s.hadRecentInput ? 0 : s.value), 0);
    const ttfb = nav ? nav.responseStart - nav.requestStart : null;
    const longTasks = longTaskEntries.map((t) => ({
      startTime: t.startTime,
      duration: t.duration,
    }));
    // Navigation timing breakdown — all relative to navigationStart (which
    // is startTime=0 for the navigation entry).
    const navTiming = nav
      ? {
          redirectMs: nav.redirectEnd - nav.redirectStart,
          dnsMs: nav.domainLookupEnd - nav.domainLookupStart,
          tcpMs: nav.connectEnd - nav.connectStart,
          tlsMs: nav.secureConnectionStart > 0 ? nav.connectEnd - nav.secureConnectionStart : 0,
          ttfbMs: nav.responseStart - nav.requestStart,
          responseMs: nav.responseEnd - nav.responseStart,
          domInteractiveMs: nav.domInteractive,
          domContentLoadedMs: nav.domContentLoadedEventEnd,
          loadMs: nav.loadEventEnd,
          transferSize: nav.transferSize,
          encodedBodySize: nav.encodedBodySize,
          decodedBodySize: nav.decodedBodySize,
        }
      : null;
    return {
      url: location.href,
      title: document.title,
      cwv: {
        lcp,
        lcpSize,
        lcpUrl,
        fcp,
        fp,
        cls: Number(cls.toFixed(4)),
        ttfb,
        inp: null as number | null, // requires user input to fire; null in headless
      },
      navTiming,
      longTaskCount: longTasks.length,
      longTaskTotalMs: longTasks.reduce((a, t) => a + t.duration, 0),
    };
  });
  return result;
});

// ─── Recording ─────────────────────────────────────────────────

register('record.start', async (ctx, args) => {
  const name = String(args[0] ?? `rec-${Date.now()}`);
  ctx.recording = { name, startedAt: Date.now(), steps: [] };
  return { name, startedAt: ctx.recording.startedAt };
});

register('record.stop', async (ctx) => {
  if (!ctx.recording) throw new Error('No recording in progress');
  const rec = ctx.recording;
  ctx.recording = null;
  const dir = `${ctx.stateDir}/recordings`;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const outPath = `${dir}/${rec.name}.json`;
  fs.writeFileSync(outPath, JSON.stringify(rec, null, 2), { mode: 0o600 });
  return { name: rec.name, path: outPath, steps: rec.steps.length };
});

register('record.status', async (ctx) => {
  if (!ctx.recording) return { recording: false };
  return {
    recording: true,
    name: ctx.recording.name,
    startedAt: ctx.recording.startedAt,
    steps: ctx.recording.steps.length,
  };
});

register('gesture.key', async (ctx, args) => {
  const key = String(args[0] ?? '');
  if (!key) throw new Error('Usage: gesture key <key>');
  markDelivered();
  await withInput(ctx, async (send) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key });
  });
  return { ok: true };
});

// Wheel events go to whatever is under the pointer, so scrolling a panel
// (not the page) means aiming at it: --on <@ref|selector> puts the wheel at
// that element's centre. Without --on it stays the viewport centre.
register('gesture.scroll', async (ctx, args, opts) => {
  const dir = String(args[0] ?? '').toLowerCase();
  const amount = args[1] !== undefined ? Number(args[1]) : 300;
  if (!['up', 'down', 'left', 'right'].includes(dir)) {
    throw new Error('Usage: gesture scroll <up|down|left|right> [amount=300] [--on <@ref|selector>]');
  }
  if (!Number.isFinite(amount)) throw new Error(`Invalid scroll amount: ${args[1]}`);
  const on = opts.on;
  let point: { x: number; y: number };
  if (on !== undefined) {
    if (typeof on !== 'string') requireTarget('gesture scroll --on', null);
    requireTarget('gesture scroll --on', on as string);
    point = await gestureTargetPoint(ctx, on as string);
  } else {
    const vp = await gestureViewport(ctx);
    point = { x: vp.width / 2, y: vp.height / 2 };
  }
  const deltaX = dir === 'left' ? -amount : dir === 'right' ? amount : 0;
  const deltaY = dir === 'up' ? -amount : dir === 'down' ? amount : 0;
  markDelivered();
  await withInput(ctx, async (send) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX, deltaY });
  });
  return { ok: true, direction: dir, amount, x: point.x, y: point.y, ...(on !== undefined ? { on } : {}) };
});

// ─── HTTP server ───────────────────────────────────────────────

// Set download behaviour once, at attach, on our owned browser-level CDP
// session (see the Downloads comment above for why once is enough now). The
// point of the call is `eventsEnabled`: without it Chromium sends no
// download events and `ghax downloads` stays empty. With no
// `--downloads-dir` the browser keeps its own setting ('default'), so an
// attach no longer silently changes where the user's downloads go;
// `ctx.downloadsDir` (~/Downloads) is then only the best guess used to
// report finalPath.
async function setDownloadBehavior(ctx: Ctx): Promise<void> {
  if (!ctx.browserSession) return;
  await ctx.browserSession.send('Browser.setDownloadBehavior', ctx.downloadsDirExplicit
    ? { behavior: 'allow', downloadPath: ctx.downloadsDir, eventsEnabled: true }
    : { behavior: 'default', eventsEnabled: true });
}

// Wire the browser-level download events into ctx.downloads. Kept on the
// long-lived ctx.browserSession so events keep flowing for the daemon's life.
function wireDownloadEvents(ctx: Ctx): void {
  const session = ctx.browserSession;
  if (!session) return;
  session.on('Browser.downloadWillBegin', (e: any) => {
    const entry: DownloadEntry = {
      guid: String(e.guid ?? ''),
      url: String(e.url ?? ''),
      suggestedFilename: String(e.suggestedFilename ?? ''),
      finalPath: null,
      state: 'inProgress',
      totalBytes: null,
      receivedBytes: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };
    ctx.downloads.push(entry);
  });
  session.on('Browser.downloadProgress', (e: any) => {
    const guid = String(e.guid ?? '');
    const entry = ctx.downloads.findMostRecent((d) => d.guid === guid);
    if (!entry) return;
    if (e.state === 'inProgress' || e.state === 'completed' || e.state === 'canceled') {
      entry.state = e.state;
    }
    if (typeof e.totalBytes === 'number') entry.totalBytes = e.totalBytes;
    if (typeof e.receivedBytes === 'number') entry.receivedBytes = e.receivedBytes;
    entry.updatedAt = Date.now();
    if (entry.state === 'completed') {
      // With behavior 'allow', Chromium writes the file under its
      // suggested name and de-dupes collisions itself. Resolve the real
      // on-disk path best-effort: prefer the suggested name, otherwise
      // find the freshest `base (n).ext` sibling Chromium may have chosen.
      entry.finalPath = resolveDownloadedPath(ctx.downloadsDir, entry.suggestedFilename);
    }
  });
}

// Best-effort resolution of where a completed download actually landed.
// 'allow' behaviour means Chromium owns the final name; on a collision it
// appends ` (1)`, ` (2)`, … before the extension. We return the suggested
// path if present, else the newest matching de-duped sibling, else the
// suggested path anyway (so callers always get a stable, sensible value).
function resolveDownloadedPath(dir: string, suggestedRaw: string): string {
  // suggestedFilename comes from the page/server (Browser.downloadWillBegin)
  // and must never be trusted as a path: a hostile site can suggest
  // "../../.zshrc". Chromium sanitizes the name it actually writes, but the
  // finalPath we report must stay inside the downloads dir too — automation
  // downstream moves/deletes finalPath and must not be steerable outside it.
  const suggested = path.basename(suggestedRaw.replace(/\0/g, '')) || 'download';
  const exact = path.join(dir, suggested);
  try {
    if (fs.existsSync(exact)) return exact;
    const ext = path.extname(suggested);
    const base = suggested.slice(0, suggested.length - ext.length);
    const re = new RegExp(`^${escapeRegExp(base)} \\(\\d+\\)${escapeRegExp(ext)}$`);
    const candidates = fs
      .readdirSync(dir)
      .filter((f) => re.test(f))
      .map((f) => {
        const full = path.join(dir, f);
        let mtime = 0;
        try {
          mtime = fs.statSync(full).mtimeMs;
        } catch {
          /* ignore */
        }
        return { full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
    if (candidates.length > 0) return candidates[0].full;
  } catch {
    /* ignore — return the suggested path below */
  }
  return exact;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveDownloadsDir(): string {
  const raw = process.env.GHAX_DOWNLOADS_DIR;
  const dir = raw && raw.trim() ? raw.trim() : path.join(os.homedir(), 'Downloads');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* best-effort — Chromium will error visibly if the dir is unwritable */
  }
  return dir;
}

async function main() {
  const cfg = resolveConfig();
  const cdpHttpUrl = process.env.GHAX_CDP_HTTP_URL;
  const cdpBrowserUrl = process.env.GHAX_CDP_BROWSER_URL;
  const browserKind = process.env.GHAX_BROWSER_KIND || 'chromium';
  // GHAX_CAPTURE_BODIES is absent (no capture), "*" (capture all),
  // or a glob-ish pattern like "*/api/*" (capture URLs matching).
  // We treat it as a simple glob: '*' → any, otherwise the pattern is
  // converted to a RegExp with * → .* for matching URL substrings.
  const captureBodiesPattern = process.env.GHAX_CAPTURE_BODIES ?? null;
  // Bridge mode (`ghax attach --extension`) — see the module doc comment
  // and bridge.ts. No CDP endpoint is required in this mode: there is no
  // `connectOverCDP` at all, so GHAX_CDP_HTTP_URL/GHAX_CDP_BROWSER_URL are
  // only mandatory on the normal path.
  const bridgeMode = process.env.GHAX_BRIDGE === '1';
  // The BASE of the scan window. Unless the user asked for a specific port,
  // the bridge walks up from here until it finds a free one — that's what lets
  // a second agent's daemon coexist with the first (see bridge.ts
  // `Bridge.create` and docs/design/plan/09-bridge-multi-agent.md).
  const bridgePortBase = Number(process.env.GHAX_BRIDGE_PORT) || 9223;
  const bridgePortExplicit = process.env.GHAX_BRIDGE_PORT_EXPLICIT === '1';
  let bridgePort = bridgePortBase;
  const bridgeNonce = crypto.randomBytes(32).toString('hex');
  if (!bridgeMode && (!cdpHttpUrl || !cdpBrowserUrl)) {
    console.error('ghax daemon: missing GHAX_CDP_HTTP_URL / GHAX_CDP_BROWSER_URL env');
    process.exit(4);
  }

  const logStream = fs.createWriteStream(cfg.daemonLog, { flags: 'a', mode: 0o600 });
  // pid (and the bridge port once bound) on every line: even with one log
  // per state file, a log copied into a report must say which daemon spoke.
  let logTag = `pid ${process.pid}`;
  const log = (msg: string) => {
    const line = `[${new Date().toISOString()}] [${logTag}] ${msg}\n`;
    try {
      logStream.write(line);
    } catch {
      // best-effort
    }
  };
  log(
    `daemon starting: ghax-daemon ${BUILD_INFO.version} (${BUILD_INFO.gitSha} ${BUILD_INFO.buildDate})`,
  );
  log(bridgeMode ? `daemon starting in bridge mode, wsPort=${bridgePortBase}${bridgePortExplicit ? '' : '+'}` : `daemon starting, cdpHttp=${cdpHttpUrl}`);

  // Defense-in-depth: a stray async throw (e.g. inside a CDP event handler,
  // where there's no promise for the caller to await) must not silently kill
  // the daemon and leave the RPC socket dangling. Log it and survive — a
  // browser-automation daemon that stays up is far more useful than one that
  // dies mid-session. The stderr capture file is unlinked once the daemon is
  // healthy, so without this the stack would vanish into a deleted fd.
  process.on('unhandledRejection', (reason) => {
    log(`UNHANDLED REJECTION: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
  });
  process.on('uncaughtException', (err) => {
    log(`UNCAUGHT EXCEPTION: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  });

  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let bridge: Bridge | null = null;

  if (bridgeMode) {
    // Opt-in pairing code (GHAX_BRIDGE_PAIR_CODE). Closes the localhost
    // "any local process can drive the browser" gap; off unless requested.
    const pairCode = process.env.GHAX_BRIDGE_PAIR_CODE || null;
    let started: Bridge;
    // Always bind in the 9223-9262 window so a scanning extension finds us; the
    // native host finds us through the registry entry whatever the port, and
    // checks we are us with this nonce (src/native-messaging.ts nativeProof).
    try {
      started = await Bridge.create(bridgePortBase, log, {
        ...(pairCode ? { pairCode } : {}),
        nativeNonce: bridgeNonce,
        // An explicitly requested port must not silently land elsewhere.
        scan: !bridgePortExplicit,
      });
    } catch (err) {
      // No usable port means no bridge at all — exiting with the reason on
      // stderr is what surfaces it through the CLI's spawn-failure path.
      const message = (err as { message?: string } | null)?.message ?? String(err);
      log(`bridge: ${message}`);
      console.error(`ghax daemon: ${message}`);
      process.exit(5);
    }
    bridge = started;
    bridgePort = started.port;
    logTag = `pid ${process.pid} :${bridgePort}`;
    if (pairCode) log(`bridge: pairing required — extensions must supply the code`);
    log(`bridge: listening on ws://127.0.0.1:${bridgePort} — waiting for extension`);
    started.on('hello', (info: { agent?: string; version?: string }) => {
      log(`bridge: extension connected (${info.agent ?? 'unknown'} v${info.version ?? '?'})`);
    });
    started.on('controlled', (tabId: number | null) => {
      log(`bridge: controlled tab = ${tabId ?? 'none'}`);
    });
    started.on('disconnect', () => {
      log('bridge: extension disconnected — waiting for reconnect');
    });
    // `ghax attach --extension --control-active` sets this so the extension
    // drives the browser's active tab immediately on connect — no popup
    // click. Stored (not sent) here; the Bridge's `hello` handler sends it
    // once the extension is live, and re-asserts it on every reconnect.
    const bindFilter = process.env.GHAX_BRIDGE_BROWSER;
    const bindsAll = Boolean(bindFilter && bindFilter.trim().toLowerCase() === 'all');
    if (process.env.GHAX_BRIDGE_CONTROL === 'active') {
      started.setDesiredControl({ action: 'control-active' });
      log(bindsAll
        ? 'bridge: will control the active tab on connect (--control-active) — first bound browser only'
        : 'bridge: will control the active tab on connect (--control-active)');
    }
    // `ghax attach --extension --browser edge|chrome|<label>` restricts which
    // instance may bind, so a second browser (or a forgotten install in
    // another profile) parks instead of racing for the session. `all` binds
    // every browser instead.
    if (bindFilter && bindFilter.trim()) {
      started.setBindFilter(bindFilter);
      log(bindsAll
        ? 'bridge: binding every browser that connects (--browser all)'
        : `bridge: only '${bindFilter}' may bind — other instances will park`);
    }
  } else {
    // noDefaults: attach to the user's browser without Playwright's default
    // overrides on the existing context (download behaviour, focus
    // emulation, media emulation). Those overrides were written for browsers
    // Playwright launches, not a session the user keeps working in.
    browser = await chromium.connectOverCDP(cdpHttpUrl!, { noDefaults: true });
    const contexts = browser.contexts();
    context = contexts[0] ?? (await browser.newContext());

    // If the user quits the browser (or it crashes) while we're attached,
    // Playwright fires `disconnected` on the Browser object. Without this
    // listener, subsequent commands throw a raw "Target page has been closed"
    // stack trace. Here we catch the event and shut the daemon cleanly — the
    // state file gets cleared, and the next `ghax attach` starts fresh.
    browser.on('disconnected', () => {
      log('browser disconnected — shutting down daemon');
      // shutdown() is defined further down in the outer scope via closure;
      // call it via setImmediate to avoid running inside a Playwright event
      // handler which can re-enter odd code paths during teardown.
      setImmediate(() => {
        void shutdown('browser-disconnected');
      });
    });
  }

  const ctx: Ctx = {
    browser,
    context,
    cdpHttpUrl: cdpHttpUrl ?? '',
    cdpBrowserUrl: cdpBrowserUrl ?? (bridgeMode ? `bridge://127.0.0.1:${bridgePort}` : ''),
    browserKind,
    bridgeMode,
    bridge,
    pool: new CdpPool(cdpHttpUrl ?? ''),
    consoleBuf: new CircularBuffer<ConsoleEntry>(BUFFER_CAP),
    networkBuf: new CircularBuffer<NetworkEntry>(BUFFER_CAP),
    sourceMapCache: new SourceMapCache(),
    captureBodiesRe: captureBodiesPattern !== null ? globToRegExp(captureBodiesPattern) : null,
    activePageId: null,
    openedTabs: new Set(),
    activeTabClosed: false,
    lastTabListing: null,
    refs: new Map(),
    bridgeRefs: new Map(),
    refRegistry: new RefRegistry(),
    snapshotScope: null,
    snapshotDocId: null,
    goneScopes: new Map(),
    lastSnapshotMarker: null,
    bridgePeers: new Map(),
    instrumented: new WeakSet<Page>(),
    startedAt: Date.now(),
    stateDir: cfg.stateDir,
    recording: null,
    swLogs: new Map(),
    consoleListeners: new Set(),
    networkListeners: new Set(),
    swLogListeners: new Map(),
    downloadsDir: resolveDownloadsDir(),
    downloadsDirExplicit: Boolean(process.env.GHAX_DOWNLOADS_DIR?.trim()),
    downloads: new CircularBuffer<DownloadEntry>(200),
    browserSession: null,
  };

  if (bridgeMode && bridge) {
    wireBridgeEvents(ctx);
    // Only the ACTIVE peer's tab changes are ours: a non-active peer's tab id
    // composed with the active alias would point at the wrong browser.
    // (Per-peer page state resets in wireBridgePageEvents for every peer.)
    bridge.onActive('controlled', (tabId: number | null) => {
      clearSnapshotRefs(ctx, 'the controlled tab changed');
      ctx.activePageId = tabId === null ? null : bridgeTabId(ctx, tabId);
    });
    // Domains go on per peer, active or not: a browser that is never made
    // active still feeds console/network. A 'switch' changed no tab, so the
    // peer's domains are already on.
    bridge.on('controlled', (tabId: number | null, instanceId: string, reason?: ControlledReason) => {
      if (tabId !== null && reason !== 'switch') void enableBridgeDomains(bridge, instanceId);
    });
    bridge.on('hello', (_info: unknown, instanceId: string) => {
      if (bridge.controlledTabOf(instanceId) !== null) void enableBridgeDomains(bridge, instanceId);
    });
    // A browser restarted behind a known instance: its old tab numbers mean
    // nothing, so a `#n` from before must ask for a fresh `ghax tabs`.
    bridge.on('peer-restart', (instanceId: string) => {
      ctx.lastTabListing = null;
      pruneOpenedTabs(ctx, bridge.identityOf(instanceId)?.alias);
    });
    // Ownership must not outlive the browser instance that held the tab.
    bridge.on('expired', (instanceId: string) => pruneOpenedTabs(ctx, bridge.identityOf(instanceId)?.alias));
    if (bridge.controlledTabId !== null && bridge.boundInstanceId) {
      ctx.activePageId = bridgeTabId(ctx, bridge.controlledTabId);
      void enableBridgeDomains(bridge, bridge.boundInstanceId);
    }
  }

  if (!bridgeMode && browser) {
    // One browser-level session for the daemon's life: enables download
    // events (and, with --downloads-dir, points downloads there).
    try {
      ctx.browserSession = traceSend(await browser.newBrowserCDPSession());
      wireDownloadEvents(ctx);
      await setDownloadBehavior(ctx);
      log(ctx.downloadsDirExplicit
        ? `download behavior → allow, dir=${ctx.downloadsDir}`
        : 'download behavior → browser default (events on)');
    } catch (err) {
      log(`WARN: failed to set download behavior: ${String(err)}`);
    }

    // Instrument the first page now so console/network start capturing immediately.
    const pages = await allPages(ctx);
    if (pages.length > 0) {
      ctx.activePageId = await pageTargetId(pages[0]);
      await instrumentPage(ctx, pages[0]);
    }
  }

  let lastActivity = Date.now();
  const dispatch = async (cmd: string, args: unknown[], opts: Record<string, unknown>) => {
    const handler = handlers.get(cmd);
    if (!handler) throw new Error(`Unknown command: ${cmd}`);
    // A CLI that borrowed this daemon from another directory marks every
    // call. Enforce the read-only allowlist here too (an older or other
    // client could skip the CLI check), and leave the owner's session alone:
    // no idle-timer bump, no recorded step, no `tab #n` listing overwrite.
    const borrowed = opts.borrowed === true;
    if (borrowed) {
      assertBorrowAllowed(cmd, opts);
      return handler(ctx, args, opts);
    }
    lastActivity = Date.now();
    const result = await handler(ctx, args, opts);
    if (ctx.recording) {
      const step = recordableStep(cmd, args, opts);
      if (step) ctx.recording.steps.push({ ...step, at: Date.now() });
    }
    return result;
  };

  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const readBody = (req: http.IncomingMessage): Promise<string> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
      req.on('error', reject);
    });

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const url = req.url || '/';
    if (url === '/health' && req.method === 'GET') {
      json(res, 200, {
        ok: true,
        pid: process.pid,
        uptimeMs: Date.now() - ctx.startedAt,
        browserKind,
      });
      return;
    }
    // Bridge-mode-only: `ghax attach --extension` polls this until the
    // extension's `hello` handshake lands (see attach.rs). Harmless (and
    // always `connected:false`) outside bridge mode.
    if (url === '/bridge-status' && req.method === 'GET') {
      json(res, 200, {
        ok: true,
        bridgeMode,
        // The port actually bound, which may not be the one requested when
        // another agent's daemon already holds it.
        bridgePort: ctx.bridge?.port ?? null,
        connected: ctx.bridge?.anyConnected ?? false,
        // Raw chrome tab id (number); `activeTabId` is the `<alias>:<n>` form.
        controlledTabId: ctx.bridge?.controlledTabId ?? null,
        activeTabId: ctx.activePageId,
        extensionInfo: ctx.bridge?.extensionInfo ?? null,
        state: ctx.bridge?.state ?? 'UNBOUND',
        instances: ctx.bridge?.instances() ?? [],
        livelockSuspected: ctx.bridge?.livelockSuspected ?? false,
        // First-bind outcome: `attach --extension` fails fast on
        // no-candidate / ambiguous instead of waiting out its 60s.
        selection: ctx.bridge?.selection ?? { state: 'idle' },
      });
      return;
    }
    // `ghax version --full` reads this to answer "which daemon bundle is the
    // RUNNING daemon actually executing" — the exact question the stale-binary
    // trap turns into a two-hour debugging session. The daemon hashes its own
    // entry file (process.argv[1]); the CLI compares it against the bundle that
    // resolves now and flags a mismatch.
    if (url === '/version' && req.method === 'GET') {
      const bundlePath = process.argv[1] ?? '';
      let bundleSha256 = '';
      try {
        bundleSha256 = crypto.createHash('sha256').update(fs.readFileSync(bundlePath)).digest('hex');
      } catch {
        // Bundle unreadable from here (unusual) — report empty, don't crash.
      }
      json(res, 200, {
        ok: true,
        bundlePath,
        bundleSha256,
        version: BUILD_INFO.version,
        gitSha: BUILD_INFO.gitSha,
        buildDate: BUILD_INFO.buildDate,
        bridgeMode,
        controlledTabId: ctx.bridge?.controlledTabId ?? null,
        extensionInfo: ctx.bridge?.extensionInfo ?? null,
      });
      return;
    }
    if (url === '/shutdown' && req.method === 'POST') {
      json(res, 200, { ok: true });
      setTimeout(() => requestShutdown('shutdown-request'), 20);
      return;
    }

    // ─── Server-Sent Events endpoints ─────────────────────────
    //
    // Each endpoint:
    //   1. Sets text/event-stream headers.
    //   2. Registers a listener against the appropriate in-memory source.
    //   3. Writes `data: <json>\n\n` per event.
    //   4. Sends a `:ping` line every 15s to keep proxies / long-lived
    //      intermediaries from killing the connection.
    //   5. On `close`, removes the listener so the buffer GC can reclaim.
    //
    // The CLI side (streamSse) fetches with a reader and prints lines.
    if (url.startsWith('/sse/') && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const write = (obj: unknown) => {
        try {
          res.write(`data: ${JSON.stringify(obj)}\n\n`);
        } catch {
          // socket closed — cleanup via req close handler
        }
      };
      const keepAlive = setInterval(() => {
        try {
          res.write(':ping\n\n');
        } catch {
          // ignore
        }
      }, 15_000);

      let cleanup: () => void = () => undefined;

      if (url === '/sse/console') {
        ctx.consoleListeners.add(write);
        cleanup = () => ctx.consoleListeners.delete(write);
      } else if (url === '/sse/network') {
        ctx.networkListeners.add(write);
        cleanup = () => ctx.networkListeners.delete(write);
      } else if (url.startsWith('/sse/ext-sw-logs/')) {
        if (ctx.bridgeMode) {
          write({ error: 'ext.sw.logs: not supported over the extension bridge yet' });
          clearInterval(keepAlive);
          res.end();
          return;
        }
        const extId = decodeURIComponent(url.slice('/sse/ext-sw-logs/'.length));
        try {
          // Force the subscription to exist before attaching the listener.
          await ensureSwLogSubscription(ctx, extId);
        } catch (err: any) {
          write({ error: err.message });
          clearInterval(keepAlive);
          res.end();
          return;
        }
        let listeners = ctx.swLogListeners.get(extId);
        if (!listeners) {
          listeners = new Set();
          ctx.swLogListeners.set(extId, listeners);
        }
        listeners.add(write);
        cleanup = () => listeners!.delete(write);
      } else {
        res.writeHead(404);
        res.end('Unknown SSE stream');
        clearInterval(keepAlive);
        return;
      }

      req.on('close', () => {
        clearInterval(keepAlive);
        cleanup();
      });
      return;
    }
    if (url === '/rpc' && req.method === 'POST') {
      let body: { cmd?: string; args?: unknown[]; opts?: Record<string, unknown> };
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        json(res, 400, { ok: false, error: 'Invalid JSON body' });
        return;
      }
      if (!body.cmd) {
        json(res, 400, { ok: false, error: 'Missing cmd' });
        return;
      }
      // --trace: diff the CDP counters around this one RPC and ship the
      // delta beside `data`, so stdout (which prints `data`) never changes.
      // Concurrent RPCs on the same daemon would bleed into each other's
      // numbers; one agent per daemon is the supported shape anyway.
      const rpcOpts = { ...body.opts };
      const wantTrace = rpcOpts.trace === true;
      delete rpcOpts.trace;
      const stats = ctx.bridge ? ctx.bridge.cdpStats : daemonCdpStats;
      const before = wantTrace ? stats.snapshot() : null;
      const startedAt = performance.now();
      const buildTrace = () => {
        if (!before) return {};
        const delta = diffStats(before, stats.snapshot());
        return {
          trace: {
            transport: ctx.bridgeMode ? 'bridge' : 'cdp',
            handlerMs: Math.round((performance.now() - startedAt) * 10) / 10,
            ...delta,
            ...(ctx.bridgeMode ? {} : { note: 'playwright-internal protocol traffic not counted' }),
          },
        };
      };
      try {
        const data = await withDispatchScope(body.cmd!, rpcOpts, () => dispatch(body.cmd!, body.args ?? [], rpcOpts));
        json(res, 200, { ok: true, data, ...buildTrace() });
      } catch (err: any) {
        log(`rpc ${body.cmd} failed: ${err.message}`);
        const exitCode = typeof err?.exitCode === 'number' ? err.exitCode : undefined;
        const code = typeof err?.code === 'string' ? err.code : undefined;
        const hint = typeof err?.hint === 'string' ? err.hint : undefined;
        const details = err?.details && typeof err.details === 'object' ? err.details : undefined;
        json(res, 500, {
          ok: false,
          error: err.message || String(err),
          retry: retryOf(err, body.cmd ?? "", rpcOpts),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(code !== undefined ? { code } : {}),
          ...(hint !== undefined ? { hint } : {}),
          ...(details !== undefined ? { details } : {}),
          ...buildTrace(),
        });
      }
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  };
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err: unknown) => {
      log(`http handler failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      if (!res.headersSent) json(res, 500, { ok: false, error: 'internal daemon error, see the daemon log' });
      else res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  const port = addr.port;
  if (!Number.isFinite(port) || port <= 0) {
    throw new Error(`http.createServer returned invalid port: ${port}`);
  }
  const state: DaemonState = {
    pid: process.pid,
    port,
    browserUrl: cdpBrowserUrl ?? `bridge://127.0.0.1:${bridgePort}`,
    browserKind: browserKind as DaemonState['browserKind'],
    attachedAt: new Date().toISOString(),
    cwd: process.cwd(),
  };
  writeState(cfg, state);
  // Discovery entry for CLIs whose cwd resolves to a different state file.
  // Removed in the exit hook so every clean exit path (shutdown, idle, a
  // process.exit elsewhere) cleans up; a SIGKILL leaves it for readers to prune.
  const registryFile = registerDaemon({
    pid: process.pid,
    port,
    // Absolute: a reader in another cwd must be able to open it.
    stateFile: path.resolve(cfg.stateFile),
    cwd: process.cwd(),
    browserKind,
    bridgePort: bridgeMode ? bridgePort : null,
    ...(bridgeMode ? { bridgeNonce } : {}),
    startedAt: new Date(ctx.startedAt).toISOString(),
    name: AGENT_NAME,
  });
  process.on('exit', () => unregisterDaemon(registryFile));
  log(`listening on 127.0.0.1:${port}`);

  // Idle watchdog.
  const idleTimer = setInterval(() => {
    if (Date.now() - lastActivity > IDLE_MS) {
      log(`idle for ${IDLE_MS / 1000}s — shutting down`);
      requestShutdown('idle');
    }
  }, 60_000);

  // Sync entry point for timers and signal handlers. shutdown() ends in
  // process.exit(0); if it throws first, log and exit non-zero instead of
  // leaving the daemon half torn down.
  function requestShutdown(reason: string): void {
    shutdown(reason).catch((err: unknown) => {
      log(`shutdown failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      process.exit(1);
    });
  }

  let shuttingDown = false;
  async function shutdown(reason: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`shutdown: ${reason}`);
    clearInterval(idleTimer);
    try {
      ctx.pool.close();
      ctx.sourceMapCache.destroy();
      if (bridge) bridge.close();
      if (browser) await browser.close().catch(() => undefined);
    } catch {
      // ignore
    }
    // Only clear the state file if it still points to us.
    const current = readState(cfg);
    if (current && current.pid === process.pid) {
      try {
        fs.unlinkSync(cfg.stateFile);
      } catch {
        // ignore
      }
    }
    server.close();
    logStream.end();
    process.exit(0);
  }

  process.on('SIGINT', () => requestShutdown('SIGINT'));
  process.on('SIGTERM', () => requestShutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('ghax daemon fatal:', err);
  process.exit(1);
});

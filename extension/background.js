/**
 * ghax bridge — background service worker.
 *
 * Relays CDP commands between ghax daemons (over localhost WebSockets,
 * see src/bridge.ts) and the tabs they control (via chrome.debugger,
 * which — unlike --remote-debugging-port — is not blocked on Edge 150+ /
 * Chrome 136+'s default profile).
 *
 * MULTIPLEXED (v0.3): this worker holds ONE `BridgeConnection` per daemon,
 * discovered by dialling the port range base..base+PORT_RANGE-1, and one
 * chrome.debugger attachment per connection's controlled tab. That is what
 * lets several agents — each with its own GHAX_STATE_FILE and therefore its
 * own daemon — drive the same browser on different tabs. A module-level
 * `tabOwners` registry keeps two agents off one tab; see
 * docs/design/plan/09-bridge-multi-agent.md.
 *
 * TRANSPORT (v0.21): daemons are found through the native messaging host
 * `com.kepptic.ghax` (src/native-host.ts) when it is installed: one
 * chrome.runtime.connectNative channel, over which the host lists the daemons
 * in the daemon registry (~/.ghax/daemons) and relays each one's WebSocket frames tagged with
 * its port. A `NativeSocket` stands in for the WebSocket, so BridgeConnection
 * and the daemon-side protocol are the same on both transports. When the host
 * is missing (connectNative fails), the old port scan runs instead; see
 * docs/design/plan/12-native-messaging.md.
 *
 * Wire format (see src/bridge.ts for the daemon side), per connection:
 *   -> daemon, on connect:   {"type":"hello","agent":"ghax-ext","version":"...","controlledTabId":N|null,
 *                             "gitSha?":"...","buildDate?":"..."}  (provenance fields omitted when
 *                             extension/build-info.js hasn't been built yet, see getBuildInfo())
 *   <- daemon, disposition:  {"type":"hello-ack","role":"bound"|"parked","daemonId":"...","sessionToken?":"..."}
 *                            (`daemonId` identifies the daemon PROCESS; a change
 *                             on a port means a different agent, see applyRole)
 *   <- daemon, a CDP cmd:    {"id":<n>,"method":"Page.navigate","params":{...}}
 *   -> daemon, its reply:    {"id":<n>,"result":{...}}
 *                            {"id":<n>,"error":{"message":"...","phase":"attach"|"dispatch"|"dispatch-detached"}}
 *   -> daemon, a CDP event:  {"type":"event","method":"...","params":{...}}
 *   <> keepalive:            -> {"type":"ping"}   <- {"type":"pong"} (both ignored)
 *   <- daemon, control:      {"type":"control","id":<n>,"action":"control-active"|"control-tab"|"stop"|
 *                             "list-tabs"|"new-window"|"new-tab"|"close-tab"|"reload"|"window-bounds","tabId?":N,
 *                             "focus?":bool (control-tab only),"url?":"...","windowId?":N (new-tab,
 *                             window-bounds),"width?":N,"height?":N (window-bounds)}
 *   -> daemon, control ack:  {"type":"control-ack","id":<n>,"ok":bool,"tabId?":N,"error?":"..."}
 *      "reload" is the odd one out: it acks BEFORE doing the thing (see
 *      handleControl), because chrome.runtime.reload() kills this worker
 *      outright — there is no "after" to ack from. No bound-role check either:
 *      unlike control-active/control-tab it needs no chrome.debugger
 *      attachment, so a parked connection can still ask for it.
 *   -> daemon, control note: {"type":"controlled","tabId":N|null}   (pushed on any change)
 * `list-tabs` acks additionally carry `controlledBy` per tab: the bridge port
 * of the agent that owns it, or null, plus `windowId`, `windowActive` (the
 * window's foreground tab) and `index` (position in
 * its window). `hello` also carries `profile` (same value as `label`, the
 * popup's "Profile name") and `brandVersion`; the daemon mints tab ids
 * `<alias>:<tabId>` from them (docs/design/plan/11-multi-browser.md).
 *
 * MV3 service workers are EPHEMERAL — Chrome evicts them after ~30s idle.
 * Two mechanisms keep this bridge alive and self-healing:
 *   1. A `chrome.alarms` alarm (needs the "alarms" permission) — alarms
 *      WAKE an evicted SW; a bare setInterval dies with the worker. The
 *      handler reconnects every connection whose socket is gone.
 *   2. An application-level `{type:"ping"}` every ~15s per open socket —
 *      active WS traffic extends the SW's lifetime between evictions.
 * Control targets are persisted per port in chrome.storage.local
 * (`controlledTabs: {"9223": {daemonId, tabId}}`) so a respawned worker knows
 * which tab each connection was driving; on reconnect it re-attaches
 * proactively (and the daemon also re-asserts — see gap 3 in src/bridge.ts).
 * The entry is keyed by DAEMON identity as well as port because ports are
 * pool slots: the next agent to bind a port a previous one freed is a
 * different agent, and must not inherit its tab. onStartup/onInstalled also
 * kick a connect.
 */

import './build-info.js';
import {
  isTemporarilyUnattachable,
  isDetachedMidCommand,
  attachStrippingForeignFrames,
  stripForeignExtensionFrames,
} from './errors.js';
import { CONNECT_HOLD_MS, WORK_HOLD_MS, createRenewer, holdExpression } from './hold.js';

const DEFAULT_PORT = 9223;
/**
 * How many consecutive ports are scanned for daemons, starting at the
 * configured base. MUST match BRIDGE_PORT_RANGE in src/bridge.ts — the daemon
 * walks the same window looking for a free port, so a smaller range here means
 * a daemon that bound the high end is never found.
 */
const PORT_RANGE = 40;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 8000;
const PING_INTERVAL_MS = 15000;
/** ghax's own window for new-tab: small, but wide enough for a desktop layout. */
const OWN_WINDOW_SIZE = { width: 1024, height: 700 };
/**
 * How long after a command a page's "Leave site?" counts as caused by it. Long
 * for the two that return before the page has left; it ends when the next page
 * starts to load. Page.navigate returns after that, so it needs no extra time.
 */
const LEAVING_METHODS = new Set(['Page.reload', 'Page.navigateToHistoryEntry']);
const LEAVE_MS = 10_000;
const MAY_LEAVE_MS = 1_000;
const RUNNING_LEAVE_MS = 30_000;
/** Emptying a page before closing it: well inside the daemon's 10 s limit. */
const EMPTY_TAB_MS = 4_000;
/** Closing it: a "Leave site?" prompt a person is looking at can hold it up. */
const REMOVE_TAB_MS = 4_000;
const FOCUS_WAIT_MS = 1_000;
const NAVIGATION_TIMEOUT_MS = 8000;
/**
 * How long a command may keep retrying a transient attach refusal.
 *
 * Deliberately SHORT. Measured recovery from a genuine mid-navigation refusal
 * is sub-second and almost always succeeds on the first retry. The failure
 * mode this must not indulge is the *permanent* refusal — a page containing
 * another extension's frame is never going to become attachable, and a long
 * budget just adds latency to a guaranteed failure (2s per command, measured
 * on the authenticated Autotask app before this was tuned down).
 */
const ATTACH_RETRY_BUDGET_MS = 400;
/**
 * Consecutive failed dials before a connection hands its tab back to the pool.
 *
 * Ownership must survive a TRANSIENT outage — a daemon restart, or the browser
 * suspending the worker — or a reconnecting agent would lose its tab to a
 * rival mid-session. Only a daemon that stays unreachable across several scan
 * rounds is treated as gone for good. The desired tab id is KEPT either way,
 * so a returning daemon reclaims it if nobody else took it.
 */
const DEAD_DIAL_THRESHOLD = 4;
/**
 * How long a BASE-PORT connection waits for a disposition before assuming the
 * pre-v2 legacy contract. Mirrored by test/bridge-multi-sim.ts, which models
 * the same fallback to guard the base-port restriction in `connect()`.
 */
const LEGACY_FALLBACK_MS = 1000;
// Chrome clamps repeating alarms to a 30s (0.5 min) floor, so a single alarm
// leaves a worst-case ~30s wake gap after the daemon restarts and the socket
// closes. TWO alarms phase-offset by 15s halve that to ~15s — the cheap half
// of the keepalive story (plan §3.7; the offscreen document further down is for priority, not for this). Both fire the
// same handler; whichever lands first reconnects, the other no-ops.
const KEEPALIVE_ALARM_A = 'ghax-bridge-keepalive';   // unchanged name: survives upgrade
const KEEPALIVE_ALARM_B = 'ghax-bridge-keepalive-b';
const KEEPALIVE_ALARMS = new Set([KEEPALIVE_ALARM_A, KEEPALIVE_ALARM_B]);
const KEEPALIVE_PERIOD_MIN = 0.5;

/**
 * Wait this long for the host's `host-hello` before falling back to the scan.
 * Long, because on a busy Mac the host is just slow, and giving up closes the
 * channel that keeps this worker running. A missing host fails at once instead.
 */
const NATIVE_HELLO_TIMEOUT_MS = 20_000;
/** While on the scan fallback, retry the native host this often (host installed later). */
const NATIVE_RETRY_MS = 5 * 60_000;
const NATIVE_HOST_NAME = 'com.kepptic.ghax';

const DORMANT_ALARM = 'ghax-bridge-dormant-retry';
const DORMANT_RETRY_MIN = 5;

/** port → BridgeConnection. One entry per scanned port, daemon present or not. */

const connections = new Map();
/**
 * tabId → the BridgeConnection driving it. The whole point of this registry:
 * `attachTo()` swallows "already attached", which is only safe for a tab this
 * connection owns — without the registry, agent B's attach to agent A's tab
 * would silently succeed and both would dispatch into the same page.
 */
const tabOwners = new Map();
let basePort = DEFAULT_PORT;

// ─── Native messaging transport ────────────────────────────────

/**
 * 'native' — the host answered; daemons come from its `daemons` list.
 * 'scan'   — the host is missing or died; dial base..base+PORT_RANGE-1.
 * null     — still deciding (connectNative in flight). Nothing is dialled.
 */
let transport = null;
/** The chrome.runtime.Port to the host while transport is (or may become) native. */
let nativePort = null;
/** Ports the host last listed as live daemons. */
let nativeDaemonPorts = new Set();
/**
 * sid → NativeSocket. Each dial gets a fresh relay id, so a superseded relay
 * still closing on the host can never deliver `closed` (or frames) to its
 * replacement on the same port.
 */
const nativeSockets = new Map();
let nativeSidSeq = 0;
/** `${sid}:${id}` → pieces of a frame the host split under Chrome's 1 MiB cap. */
const nativeChunks = new Map();
let nativeLastAttempt = 0;
let nativeStarting = null;

/**
 * A WebSocket look-alike over the native channel: the same readyState values
 * and the open/message/close/error events BridgeConnection listens for, so
 * the connection logic doesn't know which transport it is on.
 */
class NativeSocket {
  constructor(port) {
    this.port = port;
    this.sid = ++nativeSidSeq;
    this.readyState = WebSocket.CONNECTING;
    this.listeners = { open: [], message: [], close: [], error: [] };
  }

  addEventListener(type, fn) {
    this.listeners[type]?.push(fn);
  }

  emit(type, ev = {}) {
    for (const fn of this.listeners[type] ?? []) {
      try { fn(ev); } catch { /* a listener's bug must not break the relay */ }
    }
  }

  send(data) {
    if (this.readyState !== WebSocket.OPEN) return;
    nativePost({ type: 'send', sid: this.sid, data });
  }

  close() {
    if (this.readyState === WebSocket.CLOSING || this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSING;
    nativePost({ type: 'close', sid: this.sid });
    // The host confirms with `closed`; if the channel is already gone, finish now.
    if (!nativePort) this.finish();
  }

  /** The relay is gone: settle CLOSED and fire `close` exactly once. */
  finish() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    nativeSockets.delete(this.sid);
    for (const k of [...nativeChunks.keys()]) if (k.startsWith(`${this.sid}:`)) nativeChunks.delete(k);
    this.emit('close', {});
  }
}

function nativePost(msg) {
  try {
    nativePort?.postMessage(msg);
  } catch {
    // Port already disconnected; onDisconnect does the cleanup.
  }
}

function openNativeSocket(port) {
  const sock = new NativeSocket(port);
  nativeSockets.set(sock.sid, sock);
  nativePost({ type: 'connect', port, sid: sock.sid });
  return sock;
}

/** Reassemble a frame the host split; returns the whole frame or null. */
function assembleNative(msg) {
  if (!msg.chunk) return msg.data;
  const key = `${msg.sid}:${msg.chunk.id}`;
  const parts = nativeChunks.get(key) ?? [];
  parts[msg.chunk.i] = msg.data;
  nativeChunks.set(key, parts);
  let have = 0;
  for (const p of parts) if (p !== undefined) have++;
  if (have < msg.chunk.n) return null;
  nativeChunks.delete(key);
  return parts.join('');
}

function onNativeMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'daemons') {
    nativeDaemonPorts = new Set(
      (Array.isArray(msg.daemons) ? msg.daemons : []).map((d) => Number(d?.port)).filter((p) => Number.isInteger(p) && p > 0),
    );
    if (transport === 'native') void ensureConnections();
    return;
  }
  const sock = nativeSockets.get(Number(msg.sid));
  if (!sock) return;
  if (msg.type === 'open') {
    if (sock.readyState !== WebSocket.CONNECTING) return;
    sock.readyState = WebSocket.OPEN;
    sock.emit('open', {});
  } else if (msg.type === 'message' && typeof msg.data === 'string') {
    const data = assembleNative(msg);
    if (data !== null && sock.readyState === WebSocket.OPEN) sock.emit('message', { data });
  } else if (msg.type === 'closed') {
    sock.finish();
  }
}

/**
 * Try the native host once. Resolves 'native' when it says host-hello in time,
 * else 'scan'. Switching transport drops every connection: the scan holds one
 * per window slot, native exactly one per daemon the host lists.
 */
function startNative() {
  if (nativeStarting) return nativeStarting;
  nativeLastAttempt = Date.now();
  nativeStarting = new Promise((resolve) => {
    let port;
    let settled = false;
    let timer = null;
    const settle = (t) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      nativeStarting = null;
      setTransport(t);
      resolve(t);
    };
    timer = setTimeout(() => {
      try { port?.disconnect(); } catch { /* ignore */ }
      if (nativePort === port) nativePort = null;
      settle('scan');
    }, NATIVE_HELLO_TIMEOUT_MS);
    try {
      port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    } catch {
      settle('scan');
      return;
    }
    nativePort = port;
    port.onMessage.addListener((msg) => {
      if (nativePort !== port) return;
      if (msg?.type === 'host-hello') settle('native');
      onNativeMessage(msg);
    });
    port.onDisconnect.addListener(() => {
      // Reading lastError marks it handled ("host not found" is expected here).
      void chrome.runtime.lastError;
      if (nativePort !== port) return;
      nativePort = null;
      for (const sock of [...nativeSockets.values()]) sock.finish();
      nativeDaemonPorts = new Set();
      if (!settled) {
        settle('scan');
        return;
      }
      // The host died mid-session: try it again right away, scan if it's gone.
      transport = null;
      void startNative().then(() => ensureConnections());
    });
  });
  return nativeStarting;
}

function setTransport(next) {
  if (transport === next) return;
  transport = next;
  for (const conn of connections.values()) conn.dispose();
  connections.clear();
  void setStatus();
}

async function getPort() {
  const { bridgePort } = await chrome.storage.local.get('bridgePort');
  const port = Number(bridgePort);
  return Number.isFinite(port) && port > 0 ? port : DEFAULT_PORT;
}

// ─── Staying responsive on a busy Mac (see hold.js) ────────────

const renewer = createRenewer();
const EXTENSION_KEY = 'extension';
let holdQueue = Promise.resolve();

async function holdAllowed() {
  const { os } = await chrome.runtime.getPlatformInfo();
  if (os !== 'mac') return false; // measured on macOS only
  const { ghaxSilentHold } = await chrome.storage.local.get('ghaxSilentHold');
  return ghaxSilentHold !== false;
}

/** Keep this extension's process out of the background for `ms`. Never throws. */
function holdExtension(ms) {
  if (!renewer.due(EXTENSION_KEY, ms)) return;
  holdQueue = holdQueue.then(async () => {
    if (!(await holdAllowed())) return;
    // The document closes itself at its deadline, so "is it open?" can change
    // between asking and acting: message it, and create it if nobody answers.
    const answered = await chrome.runtime.sendMessage({ ghaxHoldMs: ms }).catch(() => undefined);
    if (answered !== undefined) return;
    await chrome.offscreen.createDocument({
      url: `offscreen.html?ms=${ms}`,
      // Not AUDIO_PLAYBACK: the browser closes such a document after 30 s
      // without audible sound (measured). This one keeps the worker running.
      reasons: ['WORKERS'],
      justification: 'Keeps the bridge responsive while ghax is working on a busy Mac.',
    });
  }).catch(() => renewer.forget(EXTENSION_KEY));
}

/**
 * End the extension's stream now: the kill switch was set. NOT called when a
 * socket drops, because that is when a starved bridge needs the stream most.
 */
function releaseExtension() {
  renewer.forget(EXTENSION_KEY);
  holdQueue = holdQueue
    .then(() => chrome.runtime.sendMessage({ ghaxHoldMs: 0 }))
    .catch(() => undefined);
}

/**
 * What ghax opened: `windows` maps a window id to the daemon that opened it,
 * `tabs` lists tab ids, `gestured` the tabs whose stream needed a gesture, and
 * `daemons` the ones that have been bound here. In storage.session, so it survives a worker respawn
 * and ends with the browser, like the ids themselves.
 */
async function getOpened() {
  const { ghaxOpened } = await chrome.storage.session.get('ghaxOpened').catch(() => ({}));
  return {
    windows: ghaxOpened?.windows ?? {},
    tabs: ghaxOpened?.tabs ?? [],
    gestured: ghaxOpened?.gestured ?? [],
    daemons: ghaxOpened?.daemons ?? [],
  };
}

let openedQueue = Promise.resolve();
/** Read-change-write, one at a time: two agents can open windows at once. */
function changeOpened(change) {
  openedQueue = openedQueue.then(async () => {
    const opened = await getOpened();
    change(opened);
    await chrome.storage.session.set({ ghaxOpened: opened });
  }).catch(() => undefined);
  return openedQueue;
}

/** The window an earlier new-tab of this daemon opened, if it is still there. */
async function ownWindowOf(daemonId) {
  if (!daemonId) return null;
  await openedQueue;
  const { windows } = await getOpened();
  for (const [id, owner] of Object.entries(windows)) {
    if (owner !== daemonId) continue;
    const win = await chrome.windows.get(Number(id)).catch(() => null);
    if (win) return win.id;
  }
  return null;
}

/**
 * Bring a tab ghax opened to the front OF ITS OWN WINDOW, when this daemon
 * opened that window. A tab behind another one is hidden, and starved. Never
 * raises the window, and never touches a tab or window the user opened.
 */
async function showInOwnWindow(tabId, daemonId) {
  const tab = await chrome.tabs.get(tabId);
  const { windows, tabs } = await getOpened();
  if (tab.active || !daemonId || windows[tab.windowId] !== daemonId || !tabs.includes(tabId)) return;
  await chrome.tabs.update(tabId, { active: true });
}

// ─── Tab-ownership registry ────────────────────────────────────

/** Tabs a connection is closing right now: nobody else may claim them. */
const closingTabs = new Map();

/**
 * The connection that owns `tabId`, or null. Self-heals a stale entry: a
 * connection that no longer names the tab as its control target has no claim
 * on it, whatever the map says.
 */
function ownerOf(tabId) {
  const owner = tabOwners.get(tabId);
  if (!owner) return null;
  if (owner.controlledTabId !== tabId) {
    tabOwners.delete(tabId);
    return null;
  }
  return owner;
}

function conflictError(tabId, owner) {
  // Tagged so callers can tell "someone else has this tab" (keep wanting it,
  // report the conflict) from "this tab is gone" (forget it). tabId/ownerPort
  // let describeConflict() rebuild the message with the tab's full identity.
  return Object.assign(
    new Error(
      `tab ${tabId} is already controlled by another ghax agent (bridge port ${owner.port}) — `
      + `pick another tab or run 'ghax bridge control --stop' there`,
    ),
    { ghaxConflict: true, tabId, ownerPort: owner.port },
  );
}

/**
 * The conflict message with the tab's full identity: title, browser and
 * profile. A bare "tab 42" is ambiguous once two browsers are in play (both
 * can have a tab 42), so every refusal names which one. Async because the
 * title needs chrome.tabs.get; the sync throw sites keep the short form and
 * the control channel upgrades it here before it goes to the daemon.
 */
async function describeConflict(err) {
  const identity = await getIdentity().catch(() => ({ browser: '', label: '' }));
  const tab = await chrome.tabs.get(err.tabId).catch(() => null);
  const title = tab?.title ? ` ${JSON.stringify(tab.title.slice(0, 60))}` : '';
  const where = `${identity.browser || 'browser'} · ${identity.label || '(no profile name)'}`;
  return `tab ${err.tabId}${title} in ${where} is already controlled by another ghax agent `
    + `(bridge port ${err.ownerPort}) — pick another tab or run 'ghax bridge control --stop' there`;
}

/** Created once per browser session; '' when storage.session is unavailable. */
async function getSessionNonce() {
  try {
    if (!chrome.storage.session) return '';
    const { ghaxSessionNonce } = await chrome.storage.session.get('ghaxSessionNonce');
    if (typeof ghaxSessionNonce === 'string' && ghaxSessionNonce) return ghaxSessionNonce;
    const fresh = crypto.randomUUID();
    await chrome.storage.session.set({ ghaxSessionNonce: fresh });
    return fresh;
  } catch {
    return '';
  }
}

/** Take ownership of `tabId`, or throw if a different connection holds it. */
function claimTab(conn, tabId) {
  const owner = ownerOf(tabId);
  if (owner && owner !== conn) throw conflictError(tabId, owner);
  const closing = closingTabs.get(tabId);
  if (closing && closing !== conn) throw conflictError(tabId, closing);
  tabOwners.set(tabId, conn);
}

/**
 * Persist each connection's control target as `{daemonId, tabId}`.
 *
 * The daemon id is half the key: a bare tab id keyed by port alone says "some
 * agent was driving tab 42 here", which the NEXT agent on that port would read
 * as its own. `daemonId: null` (a pre-daemonId daemon) is recorded honestly and
 * never restored — see restorePersistedTab.
 */
async function saveControlledTabs() {
  const map = {};
  for (const [port, conn] of connections) {
    if (conn.controlledTabId != null) {
      map[String(port)] = { daemonId: conn.daemonId ?? null, tabId: conn.controlledTabId };
    }
  }
  await chrome.storage.local.set({ controlledTabs: map });
}

/**
 * Pre-v0.3 installs persisted a single `controlledTabId`. That value belonged
 * to whatever daemon was on the base port, so that's where it migrates — with
 * no daemon id, because there is no way to learn which daemon it belonged to.
 * An entry like that is never restored (an unknown daemon is not this one);
 * migrating it anyway is what retires the pre-v0.3 key for good.
 */
async function migrateLegacyControlledTab() {
  const { controlledTabs, controlledTabId } = await chrome.storage.local.get([
    'controlledTabs', 'controlledTabId',
  ]);
  if (typeof controlledTabId !== 'number') return;
  const map = (controlledTabs && typeof controlledTabs === 'object') ? { ...controlledTabs } : {};
  if (map[String(basePort)] === undefined) {
    map[String(basePort)] = { daemonId: null, tabId: controlledTabId };
  }
  await chrome.storage.local.set({ controlledTabs: map });
  await chrome.storage.local.remove('controlledTabId');
}

async function setStatus() {
  // Polled by the popup rather than pushed — the popup may open well after
  // a status change happens, and MV3 has no persistent connection to a
  // closed popup to push to anyway.
  await chrome.storage.local.set({
    bridgeStatus: {
      connections: [...connections.values()].map((c) => c.statusRow()),
      transport,
      updatedAt: Date.now(),
    },
  });
}

/**
 * This install's stable identity. `chrome.runtime.id` is derived from the
 * unpacked path, so every profile loading the same directory reports the
 * SAME id — useless for telling two browsers apart. A UUID minted once into
 * chrome.storage.local is per-profile, which is exactly the identity the
 * daemon's registry needs.
 *
 * Deliberately install-wide, not per-connection: each daemon keeps its OWN
 * peer registry, so the same instanceId reaching all of them is correct — it
 * says "one browser", which is the truth they each need.
 */
/**
 * `npm run build` rewrites `extension/build-info.js` ({version, gitSha,
 * buildDate} as `self.GHAX_BUILD_INFO`, the same triple the daemon stamps
 * into dist/ghax-daemon.mjs, see scripts/build-daemon.mjs). It is pulled in
 * by the static import at the top of this file, so the values are captured
 * when the service worker script is LOADED and cached with it. A worker that
 * was never reloaded keeps running old code AND reporting the old version,
 * which is what lets `ghax version --full` flag the mismatch. (Fetching a
 * JSON file at runtime reported the new on-disk version for old code.)
 * The checked-in stub sets it to null: an unbuilt checkout omits the fields
 * from `hello`, same as a pre-provenance extension build.
 */
async function getBuildInfo() {
  const info = self.GHAX_BUILD_INFO;
  if (info && typeof info.gitSha === 'string' && typeof info.buildDate === 'string') {
    return info;
  }
  return null;
}

async function getIdentity() {
  const stored = await chrome.storage.local.get(['ghaxInstanceId', 'ghaxLabel']);
  let instanceId = stored.ghaxInstanceId;
  if (typeof instanceId !== 'string' || !instanceId) {
    instanceId = crypto.randomUUID();
    await chrome.storage.local.set({ ghaxInstanceId: instanceId });
  }
  const browser = detectBrowser();
  return {
    instanceId,
    label: typeof stored.ghaxLabel === 'string' ? stored.ghaxLabel : '',
    browser,
    brandVersion: detectBrandVersion(browser),
  };
}

/** Major version of the detected brand, e.g. "150" for Edge 150. '' if unknown. */
function detectBrandVersion(browser) {
  const brands = (globalThis.navigator?.userAgentData?.brands) ?? [];
  const want = browser === 'edge' ? 'edge' : browser === 'chrome' ? 'google chrome' : 'chromium';
  const hit = brands.find((b) => String(b?.brand ?? '').toLowerCase().includes(want));
  return hit?.version ? String(hit.version) : '';
}

function detectBrowser() {
  const brands = (globalThis.navigator?.userAgentData?.brands) ?? [];
  for (const b of brands) {
    const name = String(b?.brand ?? '').toLowerCase();
    if (name.includes('edge')) return 'edge';
  }
  for (const b of brands) {
    const name = String(b?.brand ?? '').toLowerCase();
    if (name.includes('chrome') && !name.includes('chromium')) return 'chrome';
  }
  return brands.length ? 'chromium' : '';
}

/**
 * One daemon's worth of bridge state: its socket, its disposition, and the
 * single tab it drives. Everything here used to be a module global — which is
 * exactly why every relayed command landed on one tab no matter which session
 * asked for it.
 */
class BridgeConnection {
  constructor(port) {
    this.port = port;
    this.ws = null;
    // Socket generation — bumped on every connect(). Every socket's event
    // listeners capture their generation and act ONLY if they're still current.
    // This is what stops a superseded socket's late `close` from scheduling a
    // reconnect (or a stale `open` from re-pinging) after a newer socket has
    // already taken over. See docs/design/plan/08-bridge-reliability.md §1b.
    this.socketGen = 0;
    // When the streams this connection's work asked for run out. Only a
    // command moves it: a page that reloads itself gets what is left.
    this.workUntil = 0;
    // See mayLeavePage(): which tab's "Leave site?" is answered, until when.
    this.leaving = null;
    this.roleApplied = null;
    // Disposition assigned by the daemon in `hello-ack` (or a later `role`).
    // 'bound'  — we drive the controlled tab.
    // 'parked' — socket stays OPEN and pinging, but we hold NO chrome.debugger
    //            attachment and receive no CDP. Keeping the socket is what ends
    //            the livelock: our reconnect loop is satisfied, not retriggered.
    // null     — nothing answered the handshake. Holds NO attachment and drives
    //            nothing (see assertBound); on the base port only, it becomes
    //            'bound' after LEGACY_FALLBACK_MS for pre-v2 daemons.
    this.bridgeRole = null;
    // Identity of the daemon currently on this port, from `hello-ack`/`role`.
    // A change means a DIFFERENT agent took the slot, not that ours came back —
    // the tab we were driving goes back to the pool before we drive for the new
    // one. null for a pre-daemonId daemon, which therefore never restores a
    // persisted tab (an unidentified daemon can't prove the tab is its own).
    this.daemonId = null;
    // Set when the daemon explicitly REJECTED us (auth/protocol). Distinct from
    // parked: a rejected client stops the fast reconnect loop entirely and
    // retries once every DORMANT_RETRY_MIN minutes, so a rejection can't become
    // a hot loop.
    this.dormantReason = null;
    this.reconnectDelay = RECONNECT_BASE_MS;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.controlledTabId = null;
    this.attached = false;
    this.reattachTimer = null;
    this.navigationInProgress = false;
    this.detachedReason = null;
    /** The tab the last successful chrome.debugger.attach was for. */
    this.sessionTabId = null;
    /** Counts successful chrome.debugger attaches; names a session to the daemon. */
    this.sessionSeq = 0;
    /** The one attach in progress for ensureAttached, shared by concurrent commands. */
    this.attachInFlight = null;
    /** Consecutive dials that never reached OPEN — see DEAD_DIAL_THRESHOLD. */
    this.failedDials = 0;
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  statusRow() {
    return {
      port: this.port,
      connected: this.connected,
      role: this.bridgeRole,
      dormantReason: this.dormantReason,
      controlledTabId: this.controlledTabId,
      attached: this.attached,
      detachedReason: this.detachedReason,
    };
  }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }

  // Push the current controlled tab to the daemon so /bridge-status can
  // report it and gap-3 re-assert logic can reason about it.
  reportControlled() {
    this.send({ type: 'controlled', tabId: this.controlledTabId });
  }

  startPing() {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) this.send({ type: 'ping' });
      else this.stopPing();
    }, PING_INTERVAL_MS);
  }

  stopPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  /**
   * Re-adopt the tab this connection was driving FOR THIS DAEMON.
   *
   * Only callable once `daemonId` is known, i.e. from applyRole — a connection
   * must not claim a tab before it knows which daemon it is talking to. A
   * persisted entry from another daemon (or from one that never identified
   * itself) is discarded rather than restored: the port it was saved under is a
   * pool slot, so the entry says nothing about whether this agent owns the tab.
   */
  async restorePersistedTab() {
    if (this.controlledTabId != null || !this.daemonId) return;
    const { controlledTabs } = await chrome.storage.local.get('controlledTabs');
    const saved = controlledTabs?.[String(this.port)];
    if (!saved || saved.daemonId !== this.daemonId || typeof saved.tabId !== 'number') return;
    // Another agent may have taken the tab while this daemon was away. Don't
    // steal it back silently — the next explicit control action reports the
    // conflict instead.
    if (ownerOf(saved.tabId)) return;
    this.controlledTabId = saved.tabId;
    tabOwners.set(saved.tabId, this);
  }

  /**
   * Detach ONLY from a tab this connection still owns.
   *
   * chrome.debugger sessions are per (extension, tab) and every connection in
   * this worker shares one, so an unguarded detach tears down whatever agent is
   * actually driving that tab — mid-command. `attached` is not the test:
   * releaseControl() deliberately keeps `controlledTabId` after handing the
   * ownership entry back, so a returning connection still names a tab that now
   * belongs to someone else.
   */
  async detachOwnedTab() {
    const tabId = this.controlledTabId;
    if (tabId == null || tabOwners.get(tabId) !== this) return;
    await chrome.debugger.detach({ tabId }).catch(() => undefined);
  }

  async persistTab(tabId) {
    const previous = this.controlledTabId;
    if (previous != null && previous !== tabId && tabOwners.get(previous) === this) {
      tabOwners.delete(previous);
    }
    this.controlledTabId = tabId;
    if (tabId != null) tabOwners.set(tabId, this);
    await saveControlledTabs();
  }

  async connect() {
    // Treat CLOSING as occupied, not free. A socket the daemon just evicted sits
    // in CLOSING until its close event fires; the OLD guard (OPEN/CONNECTING
    // only) let connect() open a SECOND socket in that window while the daemon
    // still held the first — which the daemon logs as "connection replaced" and
    // which self-sustains churn with no rival present. Wait for `close`; its
    // handler schedules the reconnect. See plan §1b.
    if (this.ws && (this.ws.readyState === WebSocket.OPEN
                 || this.ws.readyState === WebSocket.CONNECTING
                 || this.ws.readyState === WebSocket.CLOSING)) return;
    // Transport not decided yet (host starting or restarting): wait, never
    // dial a raw socket that the native path would then have to replace.
    if (transport === null) {
      this.scheduleReconnect();
      return;
    }
    // The handshake is where a starved bridge fails first. Native only: there
    // the port belongs to a daemon that exists. Only on the first dial, so a
    // dead daemon can't keep the stream alive.
    if (transport === 'native' && this.failedDials === 0) holdExtension(CONNECT_HOLD_MS);
    const gen = ++this.socketGen;
    let socket;
    try {
      socket = transport === 'native'
        ? openNativeSocket(this.port)
        : new WebSocket(`ws://127.0.0.1:${this.port}`);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;
    let opened = false;

    socket.addEventListener('open', async () => {
      if (gen !== this.socketGen) return; // superseded before we even opened
      opened = true;
      this.failedDials = 0;
      this.reconnectDelay = RECONNECT_BASE_MS;
      holdExtension(CONNECT_HOLD_MS);
      // Identify FIRST, then claim and attach only once the daemon has told us
      // WHO it is and that we're the driver (see applyRole). Neither the tab nor
      // the attachment may be taken before the handshake: a peer destined to be
      // parked would grab a chrome.debugger attachment anyway, and a tab
      // restored before the daemon identifies itself may belong to a different
      // agent that held this port earlier.
      const identity = await getIdentity();
      const session = chrome.storage.session
        ? await chrome.storage.session.get('ghaxSessionToken').catch(() => ({}))
        : {};
      // Pairing code, if the user set one in the popup. Ignored by daemons that
      // don't require pairing; required by those started with a pair code.
      const { ghaxPairToken } = await chrome.storage.local.get('ghaxPairToken');
      const buildInfo = await getBuildInfo();
      const sessionNonce = await getSessionNonce();
      this.send({
        type: 'hello',
        agent: 'ghax-ext',
        version: chrome.runtime.getManifest().version,
        // How this socket reached the daemon: 'native' (host relay) or 'scan'.
        transport: transport === 'native' ? 'native' : 'scan',
        instanceId: identity.instanceId,
        browser: identity.browser,
        label: identity.label,
        // `profile` is the same user-set "Profile name" as `label`, under the
        // name tab identity uses (docs/design/plan/11-multi-browser.md).
        // Daemons predating it read `label`; newer ones prefer `profile`.
        profile: identity.label,
        // Lets the daemon find this profile's storage dir on disk and read the
        // browser's own name for the profile when no label is set
        // (src/browser-profiles.ts). Same for every profile of one unpacked dir.
        extensionId: chrome.runtime.id,
        brandVersion: identity.brandVersion,
        // New per browser session (chrome.storage.session dies with the
        // browser, survives a service-worker respawn). Tab ids restart with
        // the browser; the daemon uses this to refuse a stale `#n`.
        ...(sessionNonce ? { sessionNonce } : {}),
        // The tab we WANT. Provisional in both directions: the attachment awaits
        // the disposition, and the tab itself is dropped if the ack turns out to
        // come from a different daemon — applyRole always follows with a
        // `controlled` push carrying what this connection actually holds.
        controlledTabId: this.controlledTabId,
        resumeToken: session?.ghaxSessionToken ?? null,
        ...(typeof ghaxPairToken === 'string' && ghaxPairToken ? { pairToken: ghaxPairToken } : {}),
        // Omitted entirely (not sent as "unknown") when build-info.js isn't
        // there yet — an extension loaded before its first `npm run build`.
        // The daemon side (src/bridge.ts hello handler) already treats a
        // missing field as "unknown", so there's no wire-protocol reason to
        // send the string.
        ...(buildInfo ? { gitSha: buildInfo.gitSha, buildDate: buildInfo.buildDate } : {}),
      });
      this.startPing();
      void setStatus();
      // Pre-v2 daemons never answer `hello`, so on the BASE PORT ONLY, silence
      // is read as the legacy contract (we are the one and only driver) and an
      // old daemon keeps working with a new extension.
      //
      // Nowhere else, because silence is not consent: a daemon that requires a
      // pairing code answers `hello-reject`, so treating no answer as a grant
      // bypasses the gate entirely. The scan window is squattable — the other
      // ports are normally FREE, and any local process can accept a socket on
      // one, say nothing, and inherit full CDP over the user's real
      // authenticated browser. Pre-v2 daemons predate the scan window and only
      // ever listened on the configured base port, so the restriction costs no
      // real compatibility.
      // Never on the native transport: every daemon in the registry is v0.21+
      // and answers hello.
      if (transport !== 'native' && this.port === basePort) {
        setTimeout(() => {
          if (gen === this.socketGen && this.bridgeRole === null && this.ws?.readyState === WebSocket.OPEN) {
            void this.applyRole('bound', undefined, undefined);
          }
        }, LEGACY_FALLBACK_MS);
      }
    });

    socket.addEventListener('message', (ev) => {
      if (gen !== this.socketGen) return; // a newer socket owns this connection now
      void this.handleMessage(String(ev.data));
    });

    socket.addEventListener('close', () => {
      // Only the current generation may clear `ws`, stop pinging, or schedule a
      // reconnect. A superseded socket closing is a no-op — otherwise its late
      // close would race a healthy newer socket back into the reconnect loop.
      if (gen !== this.socketGen) return;
      if (this.ws === socket) this.ws = null;
      this.stopPing();
      // Role is per-connection: the next handshake re-negotiates it. Without
      // this reset a reconnecting peer would keep acting on a stale disposition.
      this.bridgeRole = null;
      if (!opened) {
        // Connection refused — on a scanned port with no daemon this is the
        // normal, ~1ms outcome, and the backoff below keeps it cheap.
        this.failedDials++;
        if (this.failedDials === DEAD_DIAL_THRESHOLD) void this.releaseControl();
      }
      void setStatus();
      this.scheduleReconnect();
    });

    // 'close' always fires after 'error' for the WHATWG WebSocket — no
    // separate handling needed here beyond not crashing the worker.
    socket.addEventListener('error', () => undefined);
  }

  scheduleReconnect() {
    // The fast 500ms→8s backoff is correct for "daemon isn't listening yet".
    // It is NOT correct after an explicit rejection — goDormant owns that path.
    if (this.reconnectTimer || this.dormantReason) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
      void this.connect();
    }, this.reconnectDelay);
  }

  /**
   * Apply a disposition from the daemon. This is the ONLY place that decides
   * whether we hold a tab and a debugger attachment — both are taken strictly
   * after the daemon has identified itself and told us we're the driver
   * (previously we attached before even sending hello, which meant a would-be
   * parked peer grabbed an attachment anyway).
   */
  async applyRole(role, sessionToken, daemonId) {
    const nextDaemonId = typeof daemonId === 'string' && daemonId ? daemonId : null;
    // Being picked as the driver is the start of an agent's work. Once per
    // daemon: an idle agent's flapping socket must not hold the stream.
    if (role === 'bound' && nextDaemonId) {
      void changeOpened((o) => {
        if (o.daemons.includes(nextDaemonId)) return;
        o.daemons = [...o.daemons, nextDaemonId].slice(-50);
        holdExtension(WORK_HOLD_MS);
      });
    }
    if (nextDaemonId !== this.daemonId) {
      // A DIFFERENT daemon now holds this port. Nothing detaches when a daemon
      // exits, so without this the tab (and its live debugger session) would be
      // silently inherited by whichever unrelated agent next lands on the slot.
      await this.releaseControl();
      this.controlledTabId = null;
      this.daemonId = nextDaemonId;
      // Deliberately NOT persisted here: the stored entry still names the
      // daemon that owned the tab, which is exactly what makes it discardable.
      // Rewriting the map now would erase the entry a RESUMING daemon (fresh
      // worker, same id) is about to restore from.
    }
    this.bridgeRole = role === 'bound' ? 'bound' : 'parked';
    this.dormantReason = null;
    if (typeof sessionToken === 'string' && chrome.storage.session) {
      // storage.session survives a service-worker respawn but dies with the
      // browser — exactly resume semantics.
      await chrome.storage.session.set({ ghaxSessionToken: sessionToken }).catch(() => undefined);
    }
    if (this.bridgeRole === 'bound') {
      await this.restorePersistedTab();
      if (this.controlledTabId != null && !this.attached) {
        try {
          claimTab(this, this.controlledTabId);
          await this.attachTo(this.controlledTabId);
        } catch (err) {
          if (isTemporarilyUnattachable(err)) this.scheduleReattach();
          // A tab someone else took is still the tab this agent wants: keep it
          // recorded so commands report the conflict instead of the much less
          // useful "no tab under control".
          else if (err?.ghaxConflict) this.detachedReason = err.message;
          else await this.persistTab(null);
        }
      }
      // Unconditional, because the daemon's view of which tab this connection
      // holds must be the extension's view — including "none". Hanging it off
      // the attach above meant a connection whose attachment outlived the socket
      // reported nothing at all, so the daemon drove a tab it believed was free.
      this.reportControlled();
    } else if (this.attached && this.controlledTabId != null) {
      // Demoted while driving: drop the attachment but KEEP the desired tab
      // recorded, so a later promotion restores exactly where we were.
      this.cancelReattach();
      await this.detachOwnedTab();
      this.attached = false;
    }
    await setStatus();
  }

  /**
   * The daemon rejected this client outright. Stop the fast reconnect loop —
   * retrying a rejection every 500ms is how a "no" becomes a hot loop — and
   * check back once every few minutes instead.
   */
  async goDormant(reason) {
    this.dormantReason = reason || 'rejected by the ghax daemon';
    this.bridgeRole = null;
    this.cancelReattach();
    this.stopPing();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.ws;
    this.socketGen++; // invalidate listeners so `close` can't schedule a reconnect
    this.ws = null;
    try {
      socket?.close();
    } catch {
      // ignore
    }
    // A rejected client is not coming back within this session's timeframe;
    // holding the tab (and its debugger banner) would strand it for everyone.
    await this.releaseControl();
    chrome.alarms.create(DORMANT_ALARM, { delayInMinutes: DORMANT_RETRY_MIN });
    await setStatus();
  }

  /**
   * Hand the tab back to the pool WITHOUT forgetting which tab we want. Used
   * when this connection's daemon looks gone for good (dormant, or unreachable
   * across several scan rounds): another agent may take the tab, and if none
   * does we reclaim it on reconnect.
   */
  async releaseControl() {
    this.cancelReattach();
    if (this.attached) await this.detachOwnedTab();
    this.attached = false;
    if (this.controlledTabId != null && tabOwners.get(this.controlledTabId) === this) {
      tabOwners.delete(this.controlledTabId);
    }
    await setStatus();
  }

  // Attach chrome.debugger to `tabId`, tolerating "already attached" (which
  // happens if the previous SW instance left the session live). Callers MUST
  // have claimed the tab first — the swallow above is only safe for a tab this
  // connection owns.
  //
  // A tab holding another extension's chrome-extension:// frame (Hudu Assist on
  // Autotask) is refused outright; attachStrippingForeignFrames removes those
  // frames and retries. See stripForeignFramesIn for the guards.
  async attachTo(tabId) {
    await attachStrippingForeignFrames({
      attach: async () => {
        try {
          await chrome.debugger.attach({ tabId }, '1.3');
        } catch (err) {
          const msg = err?.message ?? String(err);
          if (!/already attached/i.test(msg)) throw err;
        }
      },
      strip: () => this.stripForeignFramesIn(tabId),
      // The strip/retry backoff spans ~750ms, during which this connection can
      // lose the tab (--stop, a switch, demotion to parked, another agent).
      stillWanted: () => this.controlledTabId === tabId
        && tabOwners.get(tabId) === this
        && this.bridgeRole === 'bound',
      // A retry that landed after we lost the tab is undone, but never out from
      // under another connection that now owns (and may have attached) it.
      detach: async () => {
        const owner = tabOwners.get(tabId);
        if (owner && owner !== this) return;
        await chrome.debugger.detach({ tabId }).catch(() => undefined);
      },
      log: (hosts) => console.warn(
        `[ghax] removed ${hosts.length} foreign extension frame(s) from tab ${tabId} to allow chrome.debugger: ${[...new Set(hosts)].join(', ')}`,
      ),
    });
    this.attached = true;
    this.sessionTabId = tabId;
    this.sessionSeq += 1;
    this.detachedReason = null;
    // Focus emulation lives and dies with the debugger session. The daemon
    // turns it on when it learns of a tab, but every re-attach here (after
    // navigation, an interstitial, a SW restart, a refused command) is a new
    // session where it is off again, and a background tab then stops
    // rendering: rAF never fires and each input event waits ~1.8 s for a
    // frame. So every successful attach re-applies it. Best effort: an old
    // browser without the method still drives fine in the foreground.
    // Not waited for long: a starved page, or one behind a dialog, may not
    // answer, and every command waits for the attach (handleMessage).
    await Promise.race([
      chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, FOCUS_WAIT_MS)),
    ]);
  }

  /**
   * Remove other extensions' chrome-extension:// iframes from every frame of
   * `tabId` so chrome.debugger can attach. Resolves to the extension hosts
   * removed ([] = nothing done, and the caller rethrows the original refusal).
   *
   * This edits a page the user is looking at, so it is fenced twice:
   *   - only for a tab this connection owns (same rule as attachTo's
   *     "already attached" swallow), never for a tab another agent drives;
   *   - kill switch: chrome.storage.local `ghaxStripExtensionFrames === false`
   *     turns it off and the refusal surfaces as before.
   */
  async stripForeignFramesIn(tabId) {
    if (tabOwners.get(tabId) !== this) return [];
    const { ghaxStripExtensionFrames } = await chrome.storage.local.get('ghaxStripExtensionFrames');
    if (ghaxStripExtensionFrames === false) return [];
    if (!chrome.scripting?.executeScript) return [];
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      injectImmediately: true,
      func: stripForeignExtensionFrames,
      args: [chrome.runtime.id],
    });
    return results.flatMap((r) => (Array.isArray(r?.result) ? r.result : []));
  }

  /**
   * Attach if needed, dispatch one CDP command, and absorb transient refusals.
   *
   * Safe for every verb, including click/fill, and that is the whole point: a
   * refusal is Chrome rejecting the request outright, so the command provably
   * never executed and retrying cannot double an action. It's the same reasoning
   * docs/design/plan/08 §2.5 uses to justify the unconditional evaluate retry
   * after a stale context pin. This is NOT the retry a mid-dispatch *detach*
   * would need — that one may have landed, and goes to the retry-class table via
   * `isDetachedMidCommand` / `phase: "dispatch-detached"`.
   *
   * Bounded, because "the tab is parked on a chrome:// page" is a real state that
   * must still surface as an error rather than hang.
   */
  async relayCommand(method, params, budgetMs = ATTACH_RETRY_BUDGET_MS) {
    const deadline = Date.now() + budgetMs;
    let delay = 25;
    for (;;) {
      let phase = 'attach';
      try {
        await this.ensureAttached();
        phase = 'dispatch';
        return await chrome.debugger.sendCommand({ tabId: this.controlledTabId }, method, params);
      } catch (err) {
        if (!isTemporarilyUnattachable(err) || Date.now() >= deadline) {
          // Report which half actually failed, not which half we assumed.
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), { ghaxPhase: phase });
        }
        // A REAL detach/attach cycle, not just `attached = false`. Clearing the
        // flag alone is a no-op whenever Chrome still holds the session:
        // attachTo() swallows "already attached", so the next pass reuses the
        // very session that was just refused and fails identically. That is why
        // `ghax bridge control` recovers a stuck bridge and a retry did not —
        // switchControlTo() detaches first. Measured on the Autotask login page,
        // where one `snapshot` leaves every later command refused until a real
        // re-attach.
        //
        // Covers the refusal landing at DISPATCH as well as at attach: Chrome
        // detaches during navigation but `chrome.debugger.onDetach` is async, so
        // `attached` can still be true and sendCommand is what gets refused.
        // Ownership-guarded: the session being recycled here is shared with
        // every other connection, so a tab we no longer own must not be torn
        // down out from under the agent that does own it.
        this.attached = false;
        await this.detachOwnedTab();
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 200);
      }
    }
  }

  cancelReattach() {
    if (!this.reattachTimer) return;
    clearTimeout(this.reattachTimer);
    this.reattachTimer = null;
  }

  scheduleReattach(delay = 250) {
    if (this.reattachTimer || this.controlledTabId == null || this.attached || this.navigationInProgress) return;
    this.reattachTimer = setTimeout(async () => {
      this.reattachTimer = null;
      if (this.controlledTabId == null || this.attached) return;
      try {
        claimTab(this, this.controlledTabId);
        await this.attachTo(this.controlledTabId);
        await setStatus();
        this.reportControlled();
      } catch (err) {
        if (isTemporarilyUnattachable(err)) this.scheduleReattach(Math.min(delay * 2, 4000));
        else {
          this.detachedReason = err?.message ?? String(err);
          await setStatus();
        }
      }
    }, delay);
  }

  /**
   * Refuse anything that isn't the daemon-granted driver. `parked` is the
   * expected demotion; `null` — no disposition at all — must be refused for the
   * same reason the legacy fallback is fenced to the base port: on a scanned
   * port, silence identifies nothing, and attaching for it would hand the
   * user's real browser to whatever accepted the socket.
   */
  assertBound() {
    if (this.bridgeRole === 'bound') return;
    if (this.bridgeRole === 'parked') {
      throw new Error('this browser is parked — another browser is bound to the ghax daemon. Run `ghax bridge use <id|browser>` to switch.');
    }
    throw new Error(`no ghax daemon has granted control on port ${this.port} — the handshake was never answered. Run \`ghax attach --extension\`, and enter its pairing code in the ghax bridge popup if one was printed.`);
  }

  async ensureAttached() {
    this.assertBound();
    if (this.attached) return;
    if (this.controlledTabId == null) {
      throw new Error('no tab under control — click "Control this tab" in the ghax bridge popup, or run `ghax bridge control --active`');
    }
    const tabId = this.controlledTabId;
    // Single-flight per tab: two commands arriving after a detach both see
    // `attached === false`. Without sharing one attach, both re-attached and
    // both reported it, and the daemon's second domain-enable pass wiped the
    // contexts the first had just announced (PR #52 review).
    if (this.attachInFlight?.tabId === tabId) {
      await this.attachInFlight.promise;
      return;
    }
    const promise = this.reattachOnce(tabId);
    this.attachInFlight = { tabId, promise };
    try {
      await promise;
    } finally {
      if (this.attachInFlight?.promise === promise) this.attachInFlight = null;
    }
  }

  async reattachOnce(tabId) {
    claimTab(this, tabId);
    const hadSession = this.sessionTabId === tabId;
    await this.attachTo(tabId);
    // Same tab, NEW chrome.debugger session (after a detach, or the refusal
    // recycle in relayCommand): every domain the daemon enabled is off again
    // and its context bookkeeping is stale. This path used to re-attach
    // silently, so the daemon kept driving a session with Page/Runtime/Network
    // disabled. Tell it (TASK-020); switchControlTo reports on its own.
    // `session` numbers the debugger session so the daemon drops a duplicate.
    if (hadSession) this.send({ type: 'controlled', tabId, reattached: true, session: this.sessionSeq });
  }

  // The single code path both the popup and the daemon control channel use to
  // point this connection at a tab: check ownership, detach any prior tab,
  // persist the new one, attach, and tell the daemon.
  async switchControlTo(tabId) {
    // Before any claim is recorded, not just before the attach: an unbound
    // connection that got as far as claiming would take the tab out of the
    // ownership pool for every real agent while driving nothing itself.
    this.assertBound();
    // Checked BEFORE anything is torn down: a refused switch must leave this
    // connection exactly where it was, still driving its own tab.
    const owner = ownerOf(tabId);
    if (owner && owner !== this) throw conflictError(tabId, owner);
    // Captured for the rollback below, before anything is torn down.
    const previousTabId = this.controlledTabId;
    if (this.attached && this.controlledTabId != null && this.controlledTabId !== tabId) {
      await this.detachOwnedTab();
      this.attached = false;
    }
    // Re-checked after the await — another connection could have claimed the
    // tab while we were detaching. claimTab and persistTab run back to back so
    // the reservation and `controlledTabId` never disagree.
    claimTab(this, tabId);
    await this.persistTab(tabId);
    try {
      await this.ensureAttached();
    } catch (err) {
      // Certificate interstitials and chrome-error:// pages temporarily refuse
      // chrome.debugger.attach. Keep the tab selected and retry as it returns
      // to an attachable page instead of losing control entirely.
      if (isTemporarilyUnattachable(err)) {
        this.attached = false;
        this.scheduleReattach();
      } else {
        // Anything else is permanent — a target that will never be attachable —
        // and it propagates as a FAILED control-ack, which leaves the DAEMON
        // still believing the old tab. Ownership goes back with it: a switch
        // that half-happened means the two disagree about which document is
        // under control, so a `@e3` from the old page resolves against the new
        // one (CLAUDE.md invariant 3) with nothing to show that it moved.
        await this.persistTab(previousTabId);
        await setStatus();
        throw err;
      }
    }
    await setStatus();
    this.reportControlled();
  }

  async stopControl() {
    this.cancelReattach();
    await this.detachOwnedTab();
    this.attached = false;
    await this.persistTab(null);
    await setStatus();
    this.reportControlled();
  }

  async navigateControlledTab(params) {
    const url = params?.url;
    if (typeof url !== 'string') throw new Error('Page.navigate requires a URL');
    if (this.controlledTabId == null) {
      throw new Error('no tab under control — click "Control this tab" in the ghax bridge popup, or run `ghax bridge control --active`');
    }

    const tabId = this.controlledTabId;
    const requestedTimeout = Number(params.ghaxLoadTimeoutMs);
    const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout >= 0
      ? Math.min(requestedTimeout, 30000)
      : NAVIGATION_TIMEOUT_MS;
    const { ghaxLoadTimeoutMs: _ghaxLoadTimeoutMs, ...navigateParams } = params;
    const load = watchTabLoad(tabId, timeoutMs);
    let result = {};
    let tab = null;
    let needsReattach = false;

    this.navigationInProgress = true;
    this.cancelReattach();
    try {
      let useTabsUpdate = false;
      try {
        await this.ensureAttached();
        await chrome.debugger.sendCommand({ tabId }, 'Page.enable', {});
      } catch (err) {
        if (!isTemporarilyUnattachable(err)) throw err;
        this.attached = false;
        useTabsUpdate = true;
      }

      if (!useTabsUpdate) {
        try {
          result = await chrome.debugger.sendCommand({ tabId }, 'Page.navigate', navigateParams);
        } catch {
          // Page.navigate may commit a cert-error navigation and then lose its
          // debugger session before replying. Reissuing the same URL through
          // chrome.tabs is safe and does not require an attachable target.
          this.attached = false;
          useTabsUpdate = true;
        }
      }

      if (useTabsUpdate) await chrome.tabs.update(tabId, { url });
      tab = await load.promise;

      if (!this.attached) {
        try {
          await this.attachTo(tabId);
        } catch (err) {
          if (!isTemporarilyUnattachable(err)) throw err;
          // The requested destination may itself be a cert interstitial. Keep
          // control selected so the next goto can escape via chrome.tabs.update.
          needsReattach = true;
        }
      }
    } catch (err) {
      load.cancel();
      throw err;
    } finally {
      this.navigationInProgress = false;
      if (needsReattach) this.scheduleReattach();
    }

    await setStatus();
    return {
      ...(result ?? {}),
      ghaxFinalUrl: tab?.url ?? url,
      ghaxTitle: tab?.title ?? '',
    };
  }

  async handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    // Keepalive frames carry no work.
    if (msg.type === 'ping' || msg.type === 'pong') return;

    // Handshake disposition, and later promotion/demotion over the live socket
    // (so a rebind never requires a disconnect).
    if (msg.type === 'hello-ack' || msg.type === 'role') {
      this.roleApplied = this.applyRole(msg.role, msg.sessionToken, msg.daemonId);
      await this.roleApplied;
      return;
    }
    if (msg.type === 'hello-reject') {
      await this.goDormant(msg.message);
      return;
    }

    // The daemon sends its first command right behind the role, and applying a
    // role takes several awaits: handled earlier, that command is refused. If
    // the socket went meanwhile, the daemon has written the command off, and
    // running it now could repeat a click or take a tab for nobody.
    const { ws } = this;
    await this.roleApplied?.catch(() => undefined);
    if (this.ws !== ws || ws?.readyState !== WebSocket.OPEN) return;

    // A command means ghax is working. What the daemon re-sends by itself after
    // a reconnect (the control target, enableBridgeDomains) does not.
    const setup = String(msg.method).endsWith('.enable') || msg.method === 'Emulation.setFocusEmulationEnabled';
    if (this.bridgeRole === 'bound' && !msg.resume && !setup) {
      this.workUntil = Date.now() + WORK_HOLD_MS;
      holdExtension(WORK_HOLD_MS);
      void this.holdPage();
    }

    // Daemon → extension control channel (scriptable activation, no popup).
    if (msg.type === 'control') {
      await this.handleControl(msg);
      return;
    }

    // Everything else is a CDP command to relay: {id, method, params}.
    if (typeof msg.id !== 'number' || typeof msg.method !== 'string') return;
    // Which half of the relay failed. The daemon needs this to tell "never ran"
    // from "may have run": only the former is safe to retry for a mutating verb.
    let phase = 'attach';
    const left = this.mayLeavePage(msg.method);
    try {
      let result;
      if (msg.method === 'Page.navigate') {
        phase = 'dispatch';
        result = await this.navigateControlledTab(msg.params ?? {});
      } else {
        // Transient refusals are absorbed inside relayCommand, so a mid-
        // navigation blip never reaches the user — and never replays an action
        // that ran, because a refusal means Chrome rejected the command outright.
        phase = 'dispatch';
        result = await this.relayCommand(msg.method, msg.params ?? {});
      }
      this.send({ id: msg.id, result: result ?? {} });
    } catch (err) {
      // relayCommand knows which half actually failed; fall back to the coarse
      // outer guess for paths that don't go through it (e.g. Page.navigate).
      const actual = err?.ghaxPhase ?? phase;
      // A dispatch-phase detach is the unsafe case: the command was already on
      // the wire. Report it as such rather than letting it read like a refusal.
      const detached = actual === 'dispatch' && isDetachedMidCommand(err);
      this.send({
        id: msg.id,
        error: {
          message: err?.message ?? String(err),
          phase: detached ? 'dispatch-detached' : actual,
          // chrome.debugger.onDetach's reason, when it has fired by now, so the
          // daemon log can say WHY the session went (target_closed,
          // canceled_by_user). Best effort: onDetach may land after this.
          ...(detached && this.detachedReason ? { detachReason: this.detachedReason } : {}),
        },
      });
    } finally {
      left();
    }
  }

  async handleControl(msg) {
    const id = msg.id ?? null;
    try {
      if (msg.action === 'reload') {
        // Ack FIRST — chrome.runtime.reload() tears this worker down before
        // the event loop gets back around to anything, so there is no "after"
        // to send an ack from. The daemon on the other end reads the socket
        // close that follows as an EXPECTED consequence of the reload it just
        // asked for (see Bridge.lastReloadRequestedAt in src/bridge.ts), not a
        // rival extension taking over — same reconnect path as an ordinary
        // MV3 service-worker eviction, just self-inflicted.
        this.send({ type: 'control-ack', id, ok: true });
        setTimeout(() => chrome.runtime.reload(), 50);
        return;
      }
      if (msg.action === 'stop') {
        await this.stopControl();
        this.send({ type: 'control-ack', id, ok: true, tabId: null });
        return;
      }
      if (msg.action === 'close-tab') {
        // `ghax close-tab`: window.close() is ignored for tabs a script did not
        // open, so the daemon asks for it here. Another agent's tab is refused;
        // our own controlled tab is detached and released first so nothing
        // tries to reattach to a tab that is going away.
        this.assertBound();
        const tabId = msg.tabId;
        if (typeof tabId !== 'number') throw new Error('close-tab requires a numeric tabId');
        const owner = ownerOf(tabId);
        if (owner && owner !== this) throw conflictError(tabId, owner);
        const closing = closingTabs.get(tabId);
        if (closing && closing !== this) throw conflictError(tabId, closing);
        const wasControlled = this.controlledTabId === tabId;
        // Reserved until it is gone: the steps below await, and another agent
        // must not start working in a tab that is about to close.
        closingTabs.set(tabId, this);
        try {
          await this.emptyGesturedTab(tabId);
          if (wasControlled) await this.stopControl();
          await Promise.race([
            chrome.tabs.remove(tabId),
            new Promise((_, reject) => setTimeout(() => reject(new Error(`tab ${tabId} did not close within ${REMOVE_TAB_MS / 1000} s; its page may be asking "Leave site?"`)), REMOVE_TAB_MS)),
          ]);
        } finally {
          closingTabs.delete(tabId);
        }
        this.send({ type: 'control-ack', id, ok: true, tabId: this.controlledTabId, result: { closed: tabId } });
        return;
      }
      if (msg.action === 'list-tabs') {
        const tabs = await chrome.tabs.query({});
        this.send({
          type: 'control-ack', id, ok: true, tabId: this.controlledTabId,
          result: tabs.filter((tab) => typeof tab.id === 'number').map((tab) => {
            const owner = ownerOf(tab.id);
            return {
              id: tab.id,
              title: tab.title ?? '',
              url: tab.url ?? '',
              active: tab.id === this.controlledTabId,
              // The browser's own foreground tab in its window. `active` above
              // stays "this connection's controlled tab" for older daemons.
              windowActive: tab.active === true,
              // Which agent owns this tab, so `ghax tabs` can show the other
              // sessions' territory instead of offering a tab that will refuse.
              controlledBy: owner ? owner.port : null,
              // Where the tab sits, so `ghax tabs` can say which window.
              windowId: typeof tab.windowId === 'number' ? tab.windowId : null,
              index: typeof tab.index === 'number' ? tab.index : null,
            };
          }),
        });
        return;
      }
      if (msg.action === 'window-bounds') {
        // Read or set the OS window's outer size. chrome.windows needs no
        // manifest permission, and it is the only route: the bridge has no
        // browser-level CDP session, so Browser.setWindowBounds is out of reach.
        let windowId = msg.windowId;
        if (typeof windowId !== 'number') {
          if (this.controlledTabId === null) throw new Error('window-bounds: no controlled tab to find a window from; pass a window id');
          windowId = (await chrome.tabs.get(this.controlledTabId)).windowId;
        }
        if (typeof msg.width === 'number' && typeof msg.height === 'number') {
          // A maximized, minimized or fullscreen window ignores a size, and
          // fullscreen/maximize transitions are async: restore on its own
          // first and wait (bounded) for `normal`, then size it.
          let win = await chrome.windows.get(windowId);
          if (win.state !== 'normal') {
            await chrome.windows.update(windowId, { state: 'normal' });
            for (let i = 0; i < 20 && win.state !== 'normal'; i++) {
              await new Promise((resolve) => setTimeout(resolve, 100));
              win = await chrome.windows.get(windowId);
            }
          }
          await chrome.windows.update(windowId, { width: msg.width, height: msg.height });
        }
        const win = await chrome.windows.get(windowId);
        // The viewport can only be read from the controlled tab, so say which
        // window that is: the daemon returns viewport:null for any other.
        let controlledWindowId = null;
        if (this.controlledTabId !== null) {
          controlledWindowId = (await chrome.tabs.get(this.controlledTabId).catch(() => null))?.windowId ?? null;
        }
        this.send({
          type: 'control-ack', id, ok: true,
          result: {
            windowId: win.id, width: win.width ?? 0, height: win.height ?? 0,
            left: win.left ?? 0, top: win.top ?? 0, state: win.state ?? 'normal',
            controlledWindowId,
          },
        });
        return;
      }
      if (msg.action === 'new-window' || msg.action === 'new-tab') {
        // Neither takes focus or moves the user's active tab. On macOS a
        // new-tab without a window id goes to a small window of ghax's own,
        // because a tab behind the user's tab is hidden and starves on a busy
        // Mac (hold.js). With a window id it is an inactive tab there.
        this.assertBound();
        const url = msg.url || 'about:blank';
        const own = msg.action === 'new-tab' && typeof msg.windowId !== 'number' && await holdAllowed();
        const ownWindowId = own ? await ownWindowOf(this.daemonId) : null;
        let tab;
        if (msg.action === 'new-window' || (own && ownWindowId === null)) {
          const win = await chrome.windows.create({ url, focused: false, ...(own ? OWN_WINDOW_SIZE : {}) });
          const candidates = win.tabs?.length ? win.tabs : await chrome.tabs.query({ windowId: win.id });
          tab = candidates.find((candidate) => typeof candidate.id === 'number');
          if (own && this.daemonId) await changeOpened((o) => { o.windows[win.id] = this.daemonId; });
        } else if (ownWindowId !== null) {
          tab = await chrome.tabs.create({ url, windowId: ownWindowId, active: true });
        } else {
          const props = { url, active: false };
          if (typeof msg.windowId === 'number') props.windowId = msg.windowId;
          tab = await chrome.tabs.create(props);
        }
        if (!tab?.id) throw new Error(`${msg.action} did not create a controllable tab`);
        const openedId = tab.id;
        await changeOpened((o) => { o.tabs.push(openedId); });
        await this.switchControlTo(tab.id);
        void this.holdPage(true);
        const deadline = Date.now() + 5000;
        while (tab.status !== 'complete' && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          tab = await chrome.tabs.get(tab.id);
        }
        this.send({
          type: 'control-ack', id, ok: true, tabId: tab.id,
          result: {
            id: tab.id, title: tab.title ?? '', url: tab.url ?? msg.url ?? 'about:blank', active: true,
            windowId: typeof tab.windowId === 'number' ? tab.windowId : null,
            index: typeof tab.index === 'number' ? tab.index : null,
          },
        });
        return;
      }
      let tabId;
      if (msg.action === 'control-active') {
        // A service worker has no "current window" — currentWindow can return
        // nothing from here. lastFocusedWindow is the reliable query.
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (!tab?.id) throw new Error('no active tab in the last-focused window');
        tabId = tab.id;
      } else if (msg.action === 'control-tab') {
        if (typeof msg.tabId !== 'number') throw new Error('control-tab requires a numeric tabId');
        tabId = msg.tabId;
        // Ownership first: focusing a tab we're about to be refused would move
        // the user's window for nothing.
        const owner = ownerOf(tabId);
        if (owner && owner !== this) throw conflictError(tabId, owner);
        // Background by default: only an explicit `focus: true` (`ghax tab
        // --focus`) raises the tab and its window. Driving a tab never needs
        // focus, and several agents share one browser with the user.
        if (msg.focus === true) {
          const tab = await chrome.tabs.update(tabId, { active: true });
          if (typeof tab.windowId === 'number') await chrome.windows.update(tab.windowId, { focused: true });
        } else if (!msg.resume) {
          await showInOwnWindow(tabId, this.daemonId).catch(() => undefined);
        }
      } else {
        throw new Error(`unknown control action: ${msg.action}`);
      }
      await this.switchControlTo(tabId);
      this.send({ type: 'control-ack', id, ok: true, tabId });
    } catch (err) {
      const message = err?.ghaxConflict
        ? await describeConflict(err).catch(() => err.message)
        : err?.message ?? String(err);
      this.send({ type: 'control-ack', id, ok: false, error: message });
    }
  }

  /**
   * Keep the controlled page out of the background too, if ghax opened it. A
   * tab the user opened is left alone. Never throws and never delays a command.
   * `fresh` = the document was replaced, and its stream went with it.
   */
  async holdPage(fresh = false) {
    const tabId = this.controlledTabId;
    if (tabId == null || !this.attached) return;
    const ms = this.workUntil - Date.now();
    if (ms <= 0) return;
    const key = `tab:${tabId}`;
    if (fresh) renewer.forget(key);
    if (!renewer.due(key, ms)) return;
    try {
      const { tabs } = await getOpened();
      if (!tabs.includes(tabId) || !(await holdAllowed())) return;
      if (this.controlledTabId !== tabId || tabOwners.get(tabId) !== this) return;
      const { frameTree } = await chrome.debugger.sendCommand({ tabId }, 'Page.getFrameTree', {});
      const { executionContextId } = await chrome.debugger.sendCommand(
        { tabId }, 'Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'ghax-hold' },
      );
      const start = (userGesture) => chrome.debugger.sendCommand(
        { tabId }, 'Runtime.evaluate', { contextId: executionContextId, expression: holdExpression(ms), userGesture },
      );
      // Autoplay rules leave the stream suspended on a page nobody has used, so
      // the second try counts as a use. The page can then do for a few seconds
      // what a click allows (a pop-up), and its "Leave site?" prompt is armed;
      // mayLeavePage() has that answered when ghax is what leaves. Recorded
      // first, and in storage: the page stays armed if this worker is evicted.
      const first = await start(false);
      if (first?.result?.value === 'suspended') {
        await changeOpened((o) => { if (!o.gestured.includes(tabId)) o.gestured.push(tabId); });
        await start(true);
      }
    } catch {
      renewer.forget(key); // navigating or detached: the next command tries again
    }
  }

  /**
   * A command can leave the controlled page. Our own stream may have armed the
   * page's "Leave site?" prompt (holdPage), so for a moment that tab's prompt is
   * accepted, as if it had never been armed. Someone closing the window later
   * still gets asked. Returns the function to call when the command is done.
   */
  mayLeavePage(method) {
    if (this.leaving?.tabId !== this.controlledTabId) {
      this.leaving = { tabId: this.controlledTabId, until: 0, running: new Set() };
    }
    const leaving = this.leaving;
    const command = { startedAt: Date.now() };
    leaving.running.add(command);
    // The time counts from when the command is done: on a busy Mac a click can
    // take seconds to reach the page.
    return () => {
      leaving.running.delete(command);
      leaving.until = Math.max(leaving.until, Date.now() + (LEAVING_METHODS.has(method) ? LEAVE_MS : MAY_LEAVE_MS));
    };
  }

  /**
   * Before closing a tab whose "Leave site?" our stream armed: leave the page
   * with a debugger attached that accepts the prompt. chrome.tabs.remove waits
   * for an answer nobody else can give (measured: close-tab timed out).
   */
  async emptyGesturedTab(tabId) {
    if (!(await getOpened()).gestured.includes(tabId)) return;
    const target = { tabId };
    const accept = (source, method, params) => {
      if (source.tabId !== tabId || method !== 'Page.javascriptDialogOpening' || params?.type !== 'beforeunload') return;
      void chrome.debugger.sendCommand(target, 'Page.handleJavaScriptDialog', { accept: true }).catch(() => undefined);
    };
    let over = false;
    let borrowed = false;
    // Only a session opened here, and closingTabs keeps other agents off it.
    const giveBack = () => (borrowed ? chrome.debugger.detach(target).catch(() => undefined) : undefined);
    const empty = async () => {
      if (!(this.attached && this.controlledTabId === tabId)) {
        await chrome.debugger.attach(target, '1.3');
        borrowed = true;
        if (over) { await giveBack(); return; }
      }
      await chrome.debugger.sendCommand(target, 'Page.enable', {});
      if (over) return;
      await chrome.tabs.update(tabId, { url: 'about:blank' });
      while (!over && (await chrome.tabs.get(tabId)).url !== 'about:blank') {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    chrome.debugger.onEvent.addListener(accept);
    // A page that can't be attached or doesn't answer is closed the plain way.
    await Promise.race([
      empty().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, EMPTY_TAB_MS)),
    ]);
    over = true;
    chrome.debugger.onEvent.removeListener(accept);
    await giveBack();
  }

  /** Accept the prompt mayLeavePage() expects: this tab, in time, armed by us. */
  async answerLeavePrompt(tabId, params) {
    if (params?.type !== 'beforeunload' || tabId !== this.controlledTabId) return;
    if (this.leaving?.tabId !== tabId) return;
    // An eval that never finishes counts only for a while.
    const running = [...this.leaving.running].some((c) => Date.now() - c.startedAt < RUNNING_LEAVE_MS);
    if (!running && Date.now() >= this.leaving.until) return;
    if (!(await getOpened()).gestured.includes(tabId) || this.controlledTabId !== tabId) return;
    await chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept: true }).catch(() => undefined);
  }

  /** Tear down for good — the port left the scan range. */
  dispose() {
    this.cancelReattach();
    this.stopPing();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.socketGen++;
    const socket = this.ws;
    this.ws = null;
    try {
      socket?.close();
    } catch {
      // ignore
    }
    if (this.controlledTabId != null) {
      if (this.attached) void this.detachOwnedTab();
      if (tabOwners.get(this.controlledTabId) === this) tabOwners.delete(this.controlledTabId);
    }
    this.attached = false;
  }
}

function watchTabLoad(tabId, timeoutMs) {
  let settled = false;
  let timer;
  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });
  const finish = (tab) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    chrome.tabs.onUpdated.removeListener(onUpdated);
    resolvePromise(tab);
  };
  const onUpdated = (updatedTabId, changeInfo, tab) => {
    if (updatedTabId === tabId && changeInfo.status === 'complete') finish(tab);
  };
  chrome.tabs.onUpdated.addListener(onUpdated);
  timer = setTimeout(() => {
    void chrome.tabs.get(tabId).then(finish, () => finish(null));
  }, timeoutMs);
  return { promise, cancel: () => finish(null) };
}

// ─── Connection pool ───────────────────────────────────────────

/**
 * Ensure a connection object exists for every port in the scan window and dial
 * the ones whose socket is gone. A refused localhost connect fails in ~1ms, and
 * each connection keeps its own 500ms→8s backoff, so scanning forty ports costs
 * roughly five dials per second in steady state.
 */
async function ensureConnections() {
  if (transport === null) await startNative();
  else if (transport === 'scan' && Date.now() - nativeLastAttempt > NATIVE_RETRY_MS) await startNative();
  if (transport === 'native') {
    // The host's list is the whole truth: a daemon that left the registry is
    // gone, so its connection (and its tab ownership) goes too.
    for (const [p, conn] of [...connections]) {
      if (!nativeDaemonPorts.has(p)) {
        conn.dispose();
        connections.delete(p);
      }
    }
    for (const port of nativeDaemonPorts) dialPort(port);
    void setStatus();
    return;
  }
  await refreshBasePort();
  for (let i = 0; i < PORT_RANGE; i++) dialPort(basePort + i);
}

/** Make sure `port` has a connection and dial it if its socket is gone. */
function dialPort(port) {
  let conn = connections.get(port);
  if (!conn) {
    conn = new BridgeConnection(port);
    connections.set(port, conn);
  }
  if (conn.dormantReason) return; // rejected: wait for the slow retry
  // Reconnect only when the socket is truly gone. A CLOSING socket is handled
  // by its own close listener (which schedules the reconnect).
  if (!conn.ws || conn.ws.readyState === WebSocket.CLOSED) void conn.connect();
}

/** Pick up a base-port change from the popup and drop connections that fell out. */
async function refreshBasePort() {
  const port = await getPort();
  if (port === basePort && connections.size > 0) return;
  if (transport === 'native') {
    basePort = port;
    return;
  }
  basePort = port;
  for (const [p, conn] of [...connections]) {
    if (p < basePort || p >= basePort + PORT_RANGE) {
      conn.dispose();
      connections.delete(p);
    }
  }
}

/** The connection a portless popup action should act on. */
function pickConnection(port) {
  if (Number.isFinite(port)) return connections.get(Number(port)) ?? null;
  // 'bound' only — a connection with no disposition would just refuse the
  // action (assertBound), and picking one over a real daemon turns a working
  // popup click into an error.
  const open = [...connections.values()].filter((c) => c.connected && c.bridgeRole === 'bound');
  return open.find((c) => c.controlledTabId == null) ?? open[0] ?? null;
}

// ─── Global chrome.* listeners, routed by tab ownership ────────

chrome.debugger.onEvent.addListener((source, method, params) => {
  const conn = typeof source.tabId === 'number' ? ownerOf(source.tabId) : null;
  if (!conn) return;
  if (method === 'Page.javascriptDialogOpening') void conn.answerLeavePrompt(source.tabId, params);
  // The page the command left is gone: the next one's prompt is a person's. Not
  // on tabs.onUpdated 'loading', which can come before the old page's prompt.
  // A command still running belongs to the old page too, so all of it goes.
  if (method === 'Page.frameNavigated' && !params?.frame?.parentId && conn.leaving?.tabId === source.tabId) conn.leaving = null;
  conn.send({ type: 'event', method, params });
});

// Fires when the user clicks Chrome's "Cancel" on the debugging banner, the
// tab crashes, devtools is opened on the same tab (steals the debugger
// session), or we call chrome.debugger.detach() ourselves.
chrome.debugger.onDetach.addListener((source, reason) => {
  const conn = typeof source.tabId === 'number' ? ownerOf(source.tabId) : null;
  if (!conn) return;
  conn.attached = false;
  conn.detachedReason = reason;
  void setStatus();
  if (reason === 'target_closed') conn.scheduleReattach();
});

// A cert interstitial temporarily turns the controlled target into an
// unattachable chrome-error:// page. Any subsequent navigation/update is a
// chance to recover, including the user clicking through the interstitial.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  const conn = ownerOf(tabId);
  if (conn && !conn.attached) conn.scheduleReattach();
  // Both ends of a load: 'loading' covers a slow page, 'complete' one whose
  // document was swapped after that.
  else if (conn && changeInfo.status) void conn.holdPage(true);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.ghaxSilentHold?.newValue === false) releaseExtension();
});

chrome.windows.onRemoved.addListener((windowId) => {
  void changeOpened((o) => { delete o.windows[windowId]; });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  renewer.forget(`tab:${tabId}`);
  void changeOpened((o) => {
    o.tabs = o.tabs.filter((id) => id !== tabId);
    o.gestured = o.gestured.filter((id) => id !== tabId);
  });
  const conn = ownerOf(tabId);
  if (!conn) return;
  conn.attached = false;
  void conn.persistTab(null).then(() => {
    conn.reportControlled();
    return setStatus();
  });
});

// Keepalive alarm — resurrects an evicted SW and reconnects every connection
// whose socket is gone. Registered at top level so it re-arms on every SW spawn.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === DORMANT_ALARM) {
    // Slow retry after an explicit rejection — clear dormancy and try once.
    // One alarm covers every dormant connection; they were all rejected by
    // daemons that may have been restarted with a new pairing code together.
    for (const conn of connections.values()) {
      if (!conn.dormantReason) continue;
      conn.dormantReason = null;
      void conn.connect();
    }
    return;
  }
  if (!KEEPALIVE_ALARMS.has(alarm.name)) return;
  void ensureConnections();
});

function ensureAlarm() {
  // create() with the same name replaces any existing schedule — idempotent.
  // Alarm B is phase-offset by ~15s so the two together fire every ~15s.
  chrome.alarms.create(KEEPALIVE_ALARM_A, { periodInMinutes: KEEPALIVE_PERIOD_MIN });
  chrome.alarms.create(KEEPALIVE_ALARM_B, {
    delayInMinutes: 0.25,
    periodInMinutes: KEEPALIVE_PERIOD_MIN,
  });
}

// Messages from popup.js. Every action is scoped to one connection by `port`;
// omitting it picks a sensible default so a single-daemon setup needs no UI.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message?.action === 'control-tab') {
      const conn = pickConnection(message.port);
      if (!conn) {
        sendResponse({ ok: false, error: 'no ghax daemon connected — run `ghax attach --extension`' });
        return;
      }
      // The popup runs in a real window context, so currentWindow is valid
      // here (unlike from the SW's control-active path).
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) {
        sendResponse({ ok: false, error: 'no active tab found' });
        return;
      }
      try {
        await conn.switchControlTo(tab.id);
        sendResponse({ ok: true, port: conn.port, tabId: tab.id, title: tab.title, url: tab.url });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message ?? String(err) });
      }
      return;
    }

    if (message?.action === 'stop') {
      const conn = pickConnection(message.port);
      if (conn) await conn.stopControl();
      sendResponse({ ok: true });
      return;
    }

    if (message?.action === 'status') {
      sendResponse({
        ok: true,
        basePort,
        portRange: PORT_RANGE,
        transport,
        connections: [...connections.values()].map((c) => c.statusRow()),
      });
      return;
    }

    if (message?.action === 'reconnect') {
      // The user just entered/changed a pairing code or port. Clear dormancy on
      // every connection and dial now instead of waiting out the slow retry.
      for (const conn of connections.values()) {
        conn.dormantReason = null;
        if (conn.reconnectTimer) { clearTimeout(conn.reconnectTimer); conn.reconnectTimer = null; }
        conn.reconnectDelay = RECONNECT_BASE_MS;
      }
      await ensureConnections();
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, error: `unknown action: ${message?.action}` });
  })();
  return true; // keep the message channel open for the async sendResponse above
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  void init();
});
chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  void init();
});

async function init() {
  basePort = await getPort();
  await migrateLegacyControlledTab();
  await ensureConnections();
}

ensureAlarm();
void init();

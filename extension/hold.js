/**
 * Keeps the bridge and the pages ghax opened responsive on a busy Mac.
 *
 * macOS runs a browser process nobody is looking at at background priority,
 * on the efficiency cores only. When those are full, the bridge's own process
 * and any hidden or covered page wait for minutes: the socket drops, and every
 * command times out. Measured 2026-12-26 on an M1 Max at load 230-430: a 0.2 s
 * calculation in a hidden tab did not finish in 14 s.
 *
 * The browser does not put a process that plays audio in the background, even
 * when the audio is silence. So while ghax is working, a silent stream runs in
 * an offscreen document (for this extension) and in each page ghax opened. The
 * same calculation then takes about 25 ms in a fully covered window.
 *
 * What was measured to have NO effect: focus emulation, setWebLifecycleState,
 * startScreencast, captureScreenshot, an AudioContext without an output device.
 *
 * Cost: the Mac does not go to sleep by itself while a stream runs. So every
 * stream carries its own deadline and ends without help from the service
 * worker, which can be evicted at any time.
 *
 * What it can't do is start itself: a starved bridge has to get some time first.
 * The open native channel is what reaches it (NATIVE_HELLO_TIMEOUT_MS).
 *
 * Kill switch: chrome.storage.local `ghaxSilentHold: false`.
 */

/**
 * A command keeps the streams for this long. Agents pause between commands,
 * and once the stream ends on a busy Mac the bridge can drop and not get back
 * by itself (measured), so this is minutes, not seconds.
 */
export const WORK_HOLD_MS = 300_000;
/** A new connection has to get through the handshake and to its first command. */
export const CONNECT_HOLD_MS = 60_000;
/** Renew a running stream at most this often, so commands stay cheap. */
export const RENEW_MS = 20_000;

/**
 * Start the silent stream in the current document, or move its deadline.
 * `ms <= 0` ends it. A shorter hold never cuts a longer one short.
 *
 * Injected into pages as source text, so it must not use anything outside its
 * own body. It runs in an isolated world: the page's scripts can't see it.
 * Returns the audio state; 'suspended' means the browser refused autoplay.
 */
export function holdSilentStream(ms) {
  const now = Date.now();
  let hold = globalThis.__ghaxHold;
  if (!(ms > 0)) {
    hold?.stop();
    return 'closed';
  }
  if (!hold) {
    const ctx = new AudioContext({ latencyHint: 'playback' });
    const gain = ctx.createGain();
    gain.gain.value = 0;
    const source = ctx.createOscillator();
    source.connect(gain).connect(ctx.destination);
    source.start();
    hold = {
      ctx,
      until: 0,
      timer: null,
      stop() {
        clearTimeout(hold.timer);
        if (globalThis.__ghaxHold === hold) delete globalThis.__ghaxHold;
        void ctx.close().catch(() => undefined);
        globalThis.__ghaxHoldEnded?.();
      },
    };
    globalThis.__ghaxHold = hold;
  }
  if (hold.ctx.state === 'suspended') void hold.ctx.resume().catch(() => undefined);
  hold.until = Math.max(hold.until, now + ms);
  clearTimeout(hold.timer);
  hold.timer = setTimeout(hold.stop, hold.until - now);
  return hold.ctx.state;
}

/** The expression that runs `holdSilentStream(ms)` in a page. */
export function holdExpression(ms) {
  return `(${holdSilentStream.toString()})(${Number(ms)})`;
}

/**
 * Decides when a stream has to be started or renewed. `key` is what is held
 * (the extension, or one page). True at most once per RENEW_MS, unless the
 * new deadline is much later than the one already granted.
 */
export function createRenewer(clock = Date.now) {
  const granted = new Map();
  return {
    due(key, ms) {
      const now = clock();
      const last = granted.get(key);
      if (last && now - last.at < RENEW_MS && now + ms <= last.until + RENEW_MS) return false;
      granted.set(key, { at: now, until: Math.max(last?.until ?? 0, now + ms) });
      return true;
    },
    forget(key) { granted.delete(key); },
  };
}

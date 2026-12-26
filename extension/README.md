# ghax bridge extension

Since Edge 150 / Chrome 136, `--remote-debugging-port` is silently ignored
on the browser's **default profile** — Playwright's `chromium.connectOverCDP`
(how the ghax daemon normally attaches) can no longer reach your real,
already-logged-in session. `chrome.debugger` is not subject to that
restriction, so this MV3 extension relays CDP commands from the ghax daemon
to your real tab through it.

The bridge covers the normal page-driving surface: tabs/windows, navigation,
HTML/text/eval, accessibility snapshots and `@ref` interactions, screenshots,
keyboard input, waits, console, and network capture. Commands that require a
browser-level CDP endpoint, including the `ext` family, return an explicit
"not supported over the extension bridge yet" error.

## Load it (unpacked)

1. **Run `npm run build` first.** This writes the gitignored `extension/build-info.js` (`npm install` creates a null stub so a fresh clone loads even before a build)
   (version + git sha + build date) alongside building the daemon bundle —
   the extension's service worker reads it at startup and reports it in its
   `hello` handshake so `ghax version --full` can tell you which commit
   you're actually running. Skipping this step isn't fatal (the extension
   still works; it just can't report provenance), but do it anyway.
2. Open `edge://extensions` (or `chrome://extensions`).
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select this `extension/` directory.
5. Pin the "ghax bridge" icon to the toolbar if you want quick access.

**After every `git pull`: `npm run sync-local` (or `npm run build` +
`ghax bridge reload`).** An unpacked extension never updates itself; a
stale one is the single most common source of "it used to work" confusion
(see `CLAUDE.md` invariant 4's daemon-bundle version of the same trap).
`ghax bridge reload` asks the extension to reload itself and waits for it
to reconnect — no click in `edge://extensions`/`chrome://extensions`
needed, and no fresh `Load unpacked` either. (It works because the
extension acks the reload request *before* calling
`chrome.runtime.reload()` — the click-based path still exists as a
fallback for an extension too old to understand that message.)
`ghax version --full` also catches staleness for you: it warns on stderr
when the connected extension's version doesn't match the CLI's, and
`ghax attach --extension` prints the same warning the moment a stale
extension's `hello` lands.

## Use it

1. In a terminal: `ghax attach --extension`. It starts the daemon in bridge
   mode and waits (prints instructions + polls) for the extension to
   connect. Add `--control-active` to skip the popup entirely — the daemon
   drives the browser's **active tab** as soon as the extension connects.
2. If you did NOT pass `--control-active`: click the **ghax bridge** toolbar
   icon, then **Control this tab** on whichever real tab you want ghax to
   drive. (You can also re-point it any time with
   `ghax bridge control --active | --tab-id <n> | --stop`.)
3. Chrome/Edge will show a **persistent "\<extension\> is debugging this
   browser"** banner at the top of that tab. This is expected and is the
   point — it's the browser's built-in, always-visible consent indicator
   for anything using `chrome.debugger`. It disappears when you click
   **Stop** in the popup, run `ghax bridge control --stop`, close the tab,
   or close the browser.
4. Run normal page commands from another terminal. Start with
   `ghax snapshot -i`, then use its refs with commands such as
   `ghax click @e3` and `ghax fill @e7 'value'`.

### Browser version

The manifest sets `"minimum_chrome_version": "120"`. Chrome and Edge older than
120 refuse to load the extension. The floor comes from the 0.5-minute
`chrome.alarms` keepalive in `background.js` (needs 120); `chrome.storage.session`
needs 102 and `chrome.scripting` needs 88.

### Staying connected (MV3 service-worker eviction)

MV3 service workers are evicted after ~30s idle. The bridge keeps itself
alive and self-healing so you don't have to babysit it:

- Two `chrome.alarms` keepalives (the `"alarms"` permission), phase-offset
  by 15s, resurrect an evicted worker. Chrome clamps repeating alarms to a
  30s floor, so a single alarm left a 30s worst-case gap; two halve it.
- While connected it sends `{type:"ping"}` every ~15s; the daemon replies
  `{type:"pong"}`. Active traffic extends the worker's lifetime.
- Each connection's controlled tab id is persisted in `chrome.storage.local`
  (`controlledTabs`, keyed by daemon port and stamped with the daemon's id),
  so a respawned worker re-attaches to them, and each daemon re-asserts its
  desired control target on every reconnect. A port is a pool slot, so an
  entry stamped with a *different* daemon id is discarded rather than
  restored — the next agent to bind that port never inherits the previous
  agent's tab.
- If the worker dies mid-session, the daemon holds the session open for a
  **grace window** (20s) rather than failing outright: commands issued during
  the gap queue and run on reconnect. Read-only commands interrupted in
  flight are replayed; anything that could have mutated the page reports
  "the action MAY have landed — verify with `ghax snapshot`" instead of
  risking a double-submit.

### Staying responsive on a busy Mac

macOS runs a browser process nobody is looking at at background priority, on
the efficiency cores. When those are full, this extension and any hidden or
covered page wait for minutes. The browser exempts a process that plays audio,
so while ghax is working (`hold.js`):

- a silent stream runs in an offscreen document (the `"offscreen"`
  permission) and in each page ghax opened, in an isolated world. Tabs you
  opened never get one.
- `new-tab` uses a small unfocused window of ghax's own.
- streams end 5 minutes after the last command. Until then the Mac does not
  go to sleep by itself. Each reconnect also holds the extension for 1 minute.
- a page nobody has used may not play audio, so the stream is then started as
  a user gesture. For a few seconds the page can do what a click allows, such
  as opening a pop-up, and its "Leave site?" prompt is armed. The bridge
  accepts that prompt in such a tab while a ghax command runs and for 1 s
  after it (after `reload`, `back` and `forward`: until the next page loads,
  10 s at most).

A bridge that is already starved can't start its own stream. `wake.html` is
the push: a visible page of the extension that connects it and closes itself.
`ghax attach` prints the command that opens it when a profile has not
connected. It brings the browser to the front for a moment.

Turn all of it off with `ghaxSilentHold: false` in this extension's
`chrome.storage.local`.

Net effect: leave it idle, come back, and page commands still work — no user
action needed.

## How it fits together

```
ghax CLI (Rust)  --HTTP RPC-->  ghax daemon (Node)  --WebSocket-->  this extension  --chrome.debugger-->  your real tab
                                  (src/bridge.ts)      :9223-9262       (background.js)
```

- The daemon opens a WebSocket server on the first free port from
  `127.0.0.1:9223` up to `:9262` (base overridable via `GHAX_BRIDGE_PORT` /
  `ghax attach --extension --bridge-port`, which pins it exactly instead of
  scanning). This extension dials all ten, so several daemons — one per agent
  — can drive this browser at once. Set `bridgePort` in this extension's
  `chrome.storage.local` (the popup's base-port field) to move the whole
  window.
- The extension's background service worker connects to it and sends
  `{"type":"hello", instanceId, browser, label, profile, brandVersion, ...}` (`profile` = the popup's Profile name, same value as `label`). The daemon answers
  with `{"type":"hello-ack", role}` — see **Multiple browsers** below — and
  only once it's granted the `bound` role does the extension attach
  `chrome.debugger`. It then relays every `{id, method, params}` message as
  a `chrome.debugger.sendCommand` call against the controlled tab, replying
  `{id, result}` / `{id, error}`. CDP events (e.g. `Page.loadEventFired`)
  come back as `{"type":"event",...}`.

## Multiple agents (one browser, one daemon each)

Several agents can drive this browser at the same time, each on its own tab.
Each agent runs its own daemon (its own `GHAX_STATE_FILE`); the daemons take
adjacent ports in the scan window, and this extension holds one connection
and one `chrome.debugger` attachment per daemon.

```bash
GHAX_STATE_FILE=/tmp/ghax-a.json ghax attach --extension --control-active
GHAX_STATE_FILE=/tmp/ghax-b.json ghax attach --extension   # takes :9224
```

The popup shows one row per daemon, each with its own **Control this tab** /
**Stop**. A tab may be driven by exactly one agent: pointing a second one at
it is refused, naming the bridge port to go stop it on. `ghax tabs` reports
`controlledBy` (`{port, pid, name, cwd, self}`, or `null`) so an agent can pick a
free tab up front. `active` is the window's foreground tab. Design notes:
`docs/design/plan/09-bridge-multi-agent.md`.

## Multiple browsers (or multiple profiles)

Because MV3 extensions are per-profile, loading this directory in Edge *and*
Chrome — or in two Edge profiles — means several service workers competing
for one daemon. (This is the other axis from multi-agent above: several
browsers per daemon, rather than several daemons per browser.)

The daemon keeps a **registry** rather than one anonymous socket:

- Exactly one instance is **bound** — it drives the tab.
- Every other healthy instance is **parked**: its socket stays open and
  pinging, it stays listed, but it holds no `chrome.debugger` attachment and
  receives no CDP.

Parking is what keeps things quiet. If the daemon closed the losing socket
instead, this extension's reconnect loop would immediately dial back in, and
two installs would evict each other indefinitely.

Each install mints a `instanceId` (a UUID in `chrome.storage.local`) the
first time it runs. `chrome.runtime.id` can't serve here — it's derived from
the unpacked path, so every profile loading this same directory reports an
identical id.

```bash
ghax bridge instances                 # who's connected, who's driving
ghax bridge use chrome                # rebind (by id, browser, or label)
ghax attach --extension --browser edge  # only Edge may bind; others park
```

If `ghax bridge instances` warns that ownership is *flapping*, an
older build of this extension is still loaded in another profile — reload it
there (or disable the copies you don't drive).

## Pairing (optional hardening)

The bridge WebSocket listens on `127.0.0.1` only, but by default any local
process could connect and drive your browser. To require a code:

```bash
ghax attach --extension --pair          # prints an 8-digit code
# → "⚷  Pairing required. In the ghax bridge popup, enter this code: 314159"
```

Open the popup, type the code into the **Pairing code** field, and this
browser connects. A wrong or missing code is rejected and the extension goes
*dormant* (a slow retry every few minutes, not a fast reconnect loop) until
you enter the right one. `--pair <code>` uses a code you choose instead of a
minted one. Leave `--pair` off and nothing changes.

## Bridge-capable commands

- Tabs/windows: `status`, `tabs`, `tab`, `find`, `new-window`.
- Navigation/content: `goto`, `back`, `forward`, `reload`, `eval`, `text`,
  `html`.
- Inspection/interaction: `snapshot` (`-i`, `-C`, selector/depth/compact,
  annotated screenshot), `box`, `screenshot`, `click`, `fill`, `press`,
  `type`, `wait` (milliseconds, visible selector, load, network idle).
- Diagnostics: `console`, `network`, including the existing filters and HAR
  output. Body capture follows the daemon's `--capture-bodies` setting.
- Local orchestration: `batch`, recording state, and `bridge control`.

The extension drives one tab at a time, but `tabs`, `tab <id>`, and
`new-window <url>` can enumerate and move that control. Switching control
invalidates all snapshot refs. The `ext` family and browser-level operations
such as profiling, and viewport emulation remain on
the normal CDP-port transport and fail clearly in bridge mode.

Certificate interstitials can temporarily make a tab refuse
`chrome.debugger.attach`. Navigation falls back to `chrome.tabs.update`; the
extension retains the controlled tab and retries attach when it becomes
attachable again (for example after the user proceeds or navigates back).

## Pages with another extension's frame (the `"scripting"` permission)

Chromium refuses `chrome.debugger.attach` on any tab that holds a
`chrome-extension://` iframe from a different extension: "Cannot access a
chrome-extension:// URL of different extension". Hudu Assist does this on
authenticated Autotask. When an attach fails that way, the bridge injects a
one-shot script (`chrome.scripting.executeScript`, all frames) that removes
every iframe whose src is another extension's `chrome-extension://` URL,
closed shadow roots included, then retries the attach up to 4 times with a
short backoff. That is what the `"scripting"` permission is for.

- It only runs for a tab the asking agent owns, never one another agent drives.
- The removed extension ids are logged as a warning in the bridge's
  service-worker console.
- The other extension's widget is gone from that page until it reloads.
- Turn it off: in the bridge's service-worker console run
  `chrome.storage.local.set({ ghaxStripExtensionFrames: false })`. The
  refusal then surfaces as `BRIDGE_TAB_EXTENSION_FRAME`, as before.

## Known limits

- One controlled tab at a time; commands are not multiplexed across tabs.
- No fragmented-WebSocket-frame handling on the daemon side (see
  `src/bridge.ts`) — fine for the small JSON messages this bridge sends.

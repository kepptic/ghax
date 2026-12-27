---
name: ghax
description: Drive Chrome or Edge via CDP — tabs, accessibility-tree snapshots with @ref clicks, MV3 extension internals (service workers, sidepanels, chrome.storage, hot-reload), real user gestures. Read this BEFORE any Edge/Chrome CDP or relaunch attempt — since Edge 150/Chrome 136 the real profile can't expose CDP directly, so ghax drives the user's REAL session through its own bridge extension (`ghax attach --extension`, full verb parity) and drives fresh user-approved scratch instances via `--launch` or throwaway, self-deleting ones via `--ephemeral`. Use when the user mentions ghax, asks to QA a site, verify a deploy, test an extension they wrote, or interact with a browser dashboard. Triggers — "attach to my browser", "test the extension", "hot-reload", "click in edge", "snapshot the dashboard", "run this in the service worker", "read chrome.storage", and after `pnpm build` finishes on any extension target. Do NOT use for headless one-off testing — use playwright-cli for that.
---

# Skill: ghax

`ghax` is G's open-source developer toolkit — CLI tools (and this Claude
Code skill) that attach to the user's real working environment rather
than sandboxing. The flagship is browser driving over CDP: @ref
snapshots, MV3 extension internals, real gestures, console/network
capture — things sandboxed tools don't surface cleanly.

**Since Edge 150 / Chrome 136 the user's real (default-profile) browser
cannot expose CDP directly** — see "Browser control model" below before
doing anything. Short version: ghax drives the user's real session
through its own **bridge extension** (`ghax attach --extension`, full
command parity as of v0.5), and drives fresh user-approved scratch
instances via `ghax attach --launch`, or a throwaway browser that deletes
itself on detach via `ghax attach --ephemeral <label>` (macOS).

## When to reach for ghax

- The user says **"attach"** or approves launching a browser instance
  for automation work.
- They just ran `pnpm build` / `npm run build` on a **Chrome extension**
  target. ghax is the only tool that can hot-reload the extension AND
  re-inject content scripts into every open matching tab without
  disrupting the user's workspace.
- They ask to read or write **`chrome.storage`** (local/session/sync) for
  debugging or scripting.
- They ask to eval something in an **extension service worker** — e.g.
  "make the SW re-fetch the token" or "clear its in-memory cache".
- They ask for an **accessibility-tree snapshot with refs** (`@e1`, `@e2`)
  of a complex page so you can click "the save button" without guessing
  at selectors.
- They want to **annotate a screenshot** with @ref overlays to share a
  debugging session.

## When NOT to reach for ghax

- Quick one-off headless testing → `ghax attach --launch` (scratch profile) or **playwright-cli**.
- Programmatic test suites, tracing, video → **playwright-cli**.
- The task needs the user's real session but the **ghax bridge extension
  isn't installed** and can't be → fall back to the **Claude-in-Chrome
  extension** (`mcp__claude-in-chrome__*`) or playwright-cli with the saved
  `.auth/` storageState cookies. (With the bridge installed, real-session work is a
  ghax job — see Lane 1 below.)

## Prerequisites

### 1. `ghax` on PATH

Verify with `which ghax`. On this machine it's a copy
installed at `~/.local/bin/ghax`. If missing:

```bash
cd /Users/gr/Documents/DevOps/kepptic/products/open-source/kepptic/ghax
npm run build:all && npm run install-link
```

### 2. Browser listening on CDP

Verify with:

```bash
curl -s http://127.0.0.1:9222/json/version | head -3
```

If nothing responds, follow the relaunch procedure below.

## Browser control model since Edge 150 / Chrome 136

**CDP on the default (real) profile is no longer possible.** Edge 150
and Chrome 136+ implement Chromium's remote-debugging hardening:
`--remote-debugging-port` is silently ignored unless `--user-data-dir`
points at a **non-default** directory. Verified 2026-07-12 on Edge
150.0.4078.65: no `DevToolsActivePort` file, nothing listens, no error
printed. There is no escape hatch — the `RemoteDebuggingAllowed` policy
does not bypass it, the `DevToolsDebuggingRestrictions` feature flag
has been removed, and cloning the real profile into a custom data dir
loses every cookie and saved password to per-data-dir encryption
(also verified 2026-07-12). Don't waste a session rediscovering any of
this.

### Quick decision guide — what to look for → what to do

| Situation / symptom | Do this |
|---|---|
| Need the user's **real logged-in session** (their open tabs, SSO, cookies) | **Lane 1** — `ghax attach --extension`. Install the bridge extension once (`edge://extensions` → Load unpacked → `extension/`). |
| `ghax attach` prints "No running browser found on CDP port" / nothing on `:9222` / no `DevToolsActivePort` file | Expected on the real profile since Edge 150. Do **not** relaunch the real Edge with `--remote-debugging-port` — it's silently ignored. Use Lane 1 (bridge) for the real session, or Lane 2 (`--launch`) for a scratch instance. |
| Tempted to **copy the real profile** into a non-default `--user-data-dir` to get CDP + logins | **Don't.** The copy gets extensions/settings but **zero logins** — cookies/passwords are encrypted per data-dir and won't decrypt in a copy (verified 2026-07-12). Use the bridge. |
| Clean-room / CI / extension dev / you explicitly don't want the real session | **Lane 2** — `ghax attach --launch` (scratch profile). |
| Sign in somewhere **temporarily**, without touching any saved profile, or keep two accounts/tenants apart (InPrivate-like, but SSO works across its tabs) | **Lane 3** — `ghax attach --ephemeral <label>`. One label and one `GHAX_STATE_FILE` per account or purpose; `ghax detach` deletes the profile. To keep the login: `--launch --browser edge-beta --data-dir <dir>`. |
| Bridge verb errors "not supported over the extension bridge yet" | That verb needs browser-context (viewport/responsive, qa, perf, gestures, the `ext` family). Switch to Lane 2 (`--launch`) for it. |
| Bridge connected but `goto`/commands return "Cannot attach to this target" | The controlled tab landed on a privileged page (`chrome://`, `edge://`, cert-error/`chrome-error://` interstitial) — `chrome.debugger` can't attach there. `goto` self-recovers via `chrome.tabs.update`; if stuck, `ghax bridge control --active` after navigating the tab to a normal page. |
| Bridge error `BRIDGE_TAB_EXTENSION_FRAME` / "Cannot access a chrome-extension:// URL of different extension" | Another extension (e.g. Hudu Assist on Autotask) put its own frame in the page. The bridge already removed those frames and retried before you saw this, so it is still failing: the extension re-injects, the frame is unreachable, stripping is off (`ghaxStripExtensionFrames: false` in the bridge's `chrome.storage.local`), or the loaded bridge extension predates the fix (reload it). Next: disable that extension for the site, or use Lane 2 (`ghax attach --launch`). Switching tabs does not help. |
| A scratch (`--user-data-dir`) Edge is the only Edge running and the user says extensions/sign-ins "vanished" | Dock-icon hijack, **not** data loss — check `ps aux | grep -i "Microsoft Edge" \| grep user-data-dir`; make sure their normal (no-flags) Edge is also running. |
| `attach --extension` exits with `BRIDGE_AMBIGUOUS` | More than one browser (or profile) has the bridge extension loaded and nothing said which to drive. Re-run with `--browser edge\|chrome\|<label>`, or keep the daemon and `ghax bridge use <id\|browser\|label>`. Never pick one at random: ask the user which browser if it isn't obvious. |
| Several browsers must be driven from one daemon (compare two profiles, copy between them) | `ghax attach --extension --browser all`. `ghax tabs` then lists every bound browser (`#1..N`; a silent browser appears as a `note:` row), `ghax tab '#n'` in another browser switches the active browser and clears refs, and `console`/`network` cover the active tab only (`--tab '#n'\|<id>` for another, `--all` for every tab). `ghax bridge instances` marks the active one. |
| `attach --extension` exits with `BRIDGE_NO_CANDIDATE` | Browsers connected but none matches `--browser` by the end of the attach timeout (attach keeps waiting until then). The error lists what it saw; fix the filter, or wait for the right browser (the daemon keeps running and binds it when it connects). **If the wanted browser is running but `count windows` is 0, open a window yourself** (see "Pre-flight" below); never wait for G to do it. |
| `BRIDGE_NOT_CONNECTED` mid-session, or `attach` reports `browser chrome` when you asked for Edge | The Edge bridge dropped (usually Edge's last window closed; the process keeps running with `--no-startup-window`) and another browser grabbed port 9223. Stop at once: run nothing against the Chrome tab. `ghax detach`, run the Pre-flight below, re-attach with `--browser edge`, check `navigator.userAgent` contains `Edg/`. |
| A command says "no daemon here, using the one attached from <dir>" | Expected: this cwd has no daemon, exactly one is registered in `~/.ghax/daemons/`, and ghax used it. If that's the wrong one, set the printed `GHAX_STATE_FILE`. With several running, the error lists each one's `GHAX_STATE_FILE`; set one, don't guess. |

So there are three lanes; pick by what the task needs.

### Lane 1 — the user's real session, via the ghax bridge (v0.5+)

ghax drives the real Edge/Chrome session itself through its own MV3
extension (`extension/`, "ghax bridge"), which relays CDP to a real tab
via `chrome.debugger` — the one API the socket restriction doesn't touch
— over a localhost WebSocket. This is the primary path for real auth,
SSO cookies, and the user's open tabs; it is local (no cloud relay) and
inside the ghax CLI.

```bash
# One-time install: edge://extensions → Developer mode → Load unpacked
#   → <repo>/extension  (persists in the profile; reload after ghax updates)
ghax attach --extension --control-active   # drives the active tab, no popup
ghax snapshot -i                            # then the full verb surface works
ghax bridge control [--active | --tab-id '#n'|<id> | --stop]   # (re)point mid-session
```

**Works over the bridge:** goto/back/forward/reload, eval/text/html,
snapshot (`@e`/`@c` refs), click/fill/press/type, screenshot (+ `--region`/`--scale`)/box, `window size`, gestures,
tabs/tab/new-window/new-tab/close-tab, wait, console/network, batch, cookies (+ `cookies delete <name>`), storage (never paste cookie values or storage output into chat, commits or logs), `auth export --out <file> --domain <d>` (Playwright storageState for headless suites; file is 0600, never printed, must be gitignored if inside a repo; replaces `scripts/save-auth-state.mjs`, which needs CDP). **Not (yet) over the
bridge** — these return a clear "not supported over the extension bridge
yet": viewport/responsive, qa/perf/profile,
and the `ext` family (SW/panel/hot-reload).

Bridge caveats:

- **`window size` needs the new extension.** The bridge reaches the window
  through a `window-bounds` control action (`chrome.windows.update`). A bridge
  extension older than this errors with "run `ghax bridge reload`"; do that
  once. A headless browser ignores the resize.
- **Reload after updating ghax — no click needed.** The extension's
  service worker caches its own build-info at startup, so after a
  `git pull` + `npm run build` it keeps reporting stale (or no) provenance
  until it reloads. Run `ghax bridge reload` instead of clicking reload in
  `edge://extensions` — it asks the extension to reload itself and waits
  for it to reconnect. `npm run sync-local` runs the whole post-release
  loop (pull, rebuild, install, bridge reload) in one command. A reload
  drops every OTHER agent's `chrome.debugger` attachment on that browser
  too (one shared service worker, not per-agent sockets) — `ghax bridge
  reload` warns and needs `--force` when `ghax tabs` shows another agent's
  bridge port controlling a tab; each agent recovers automatically either
  way, same as an ordinary service-worker eviction.
- **Security (interim).** The bridge WS is localhost-only but currently
  has **no auth token** — while the daemon runs, any local process could
  connect and drive the browser. Acceptable on a single-user machine;
  a handshake token is the next hardening step. Treat
  `ghax attach --extension` as a deliberate foreground act, and prefer
  `bridge control --stop` / `ghax detach` when done.
- **Consent is visible.** Attaching shows Edge's persistent "ghax bridge
  is debugging this browser" banner — expected, not an error.
- **One controlled tab.** The bridge drives the tab you point it at
  (`--control-active` or `bridge control --tab-id`). `tabs` lists them.
- **Tab ids name the browser.** Bridge ids are `<brand>-<profile>:<chrome tab id>`
  (`edge-work:42`; `edge-3f2a1b:42` when the popup has no Profile name), because
  two browsers can both have a tab 42. Pick by `'#n'` from the last `tabs`
  or by full id. A bare `42` is refused when it matches more than one tab:
  read the listing it prints and choose, never guess.
- **Fallback:** if the bridge extension isn't installed and can't be, use
  the Claude-in-Chrome extension (same `chrome.debugger` mechanism, but
  slower cloud relay, outside ghax).

### Lane 2 — a fresh, empty CDP instance (scratch profile)

For clean-room work, extension dev/hot-reload, or when you explicitly do
NOT want the real session:

```bash
ghax attach --launch --browser edge   # scratch profile ~/.ghax/edge-profile
curl -s http://127.0.0.1:9222/json/version | head -3   # verify
```

The scratch profile persists but holds no personal data. `--data-dir
<path>` for a task-specific dir, `--load-extension` to pre-load an
unpacked extension for dev work.

Rules and caveats:

- **Never point CDP at the real profile and never give the daily-driver
  Edge a `--user-data-dir` it didn't have.** CDP scratch instances are
  always separate. (Real-session work goes through the bridge in Lane 1,
  not CDP.) The one option the real Edge starts with is
  `--disable-renderer-backgrounding`, which keeps hidden pages and the bridge
  extension running when the Mac is overloaded. If the bridge stalls, check it
  is there (`ps -Ao command | grep "MacOS/Microsoft Edge "`). It needs a
  restart of Edge to change: ask the user first, always.
- **Launching a new CDP instance requires user approval** — it spawns a
  visible second browser. Ask unless told otherwise. (The bridge, by
  contrast, drives the browser they already have.)
- **Opening a window in a given profile** (`BRIDGE_NO_CANDIDATE` ... has not
  connected): run the browser binary, e.g.
  `"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" --profile-directory="Profile 3" about:blank &`.
  Only when that profile has no window. Never open `popup.html` or another page
  of the extension to get it connected: the user sees it. On a busy Mac use
  `ghax attach --extension --timeout 180000` and wait for `session  BOUND` in
  `ghax bridge instances`.
  `open -a/-na ... --args --profile-directory=` drops the args when the browser
  is running, so the window opens in the last-used profile (measured
  2026-12-04). The error message prints the exact command.
- **Dock-icon hijack:** if a custom-data-dir instance is the only Edge
  running, the Dock icon and `open -a "Microsoft Edge"` open windows
  in the *automation* profile — to the user it looks like their
  extensions and sign-ins vanished (2026-07-12 `/tmp/edge-dag`
  incident). It isn't data loss. Check
  `ps aux | grep -i "Microsoft Edge" | grep user-data-dir` and make
  sure their normal (no-flags) Edge is running too.
- Quitting/killing any Edge instance closes its tabs — **ask first**.
- Custom data dirs must never live in `/tmp` (wiped on reboot).

### Lane 3 — a throwaway browser (`--ephemeral`, macOS, v0.23+)

A fresh Microsoft Edge Beta profile that is deleted when you detach:

```bash
export GHAX_STATE_FILE=/tmp/ghax-<session>.json   # own daemon, as always
ghax attach --ephemeral ACME01-review   # implies --launch; prints the profile folder
ghax goto https://portal.example.com    # full CDP verb surface, like Lane 2
ghax ephemeral list                     # every open one: label, port, pid, folder
ghax detach                             # closes the browser, deletes the profile
```

- **Same label = same session.** Its tabs and windows share cookies, so SSO
  works. Two labels share nothing. Attaching to an open label reuses it, unless
  another session's daemon drives it (refused, exit 2).
- **One `GHAX_STATE_FILE` per label.** A second label on an attached state file
  is refused (exit 2).
- **After 30 idle minutes the daemon exits but the browser stays open, still
  signed in.** Attach to the label again to continue, or `ghax detach` with the
  same `GHAX_STATE_FILE` to close and delete it.
- **Always pass a label.** Without one it falls back to `--name`, then
  `GHAX_AGENT`, then `scratch-<pid>`.
- **Everything in it is lost on `detach`**: logins, download history, storage.
  `ghax restart` keeps it. For a login that must be kept, use the kept Edge Beta
  profile below, never `--ephemeral`.
- **Close only your own.** `ghax ephemeral close <label>` works from anywhere,
  so check `ghax ephemeral list` first: other sessions' browsers are listed too.
- **It is Edge Beta on purpose.** A separate app from Edge, so links opened from
  other apps don't land in it (as long as Beta isn't the default browser). ghax
  refuses any other binary; don't work around that by pointing it at stable Edge.
- Can't be combined with `--data-dir`, `--load-extension` or `--extension`.
- Opens a visible window, so the Lane 2 approval rule applies.
- `Daemon did not become healthy` or a connect timeout means the browser was too
  slow to answer, usually on a heavily loaded Mac. Wait a minute and run the same
  attach again. A browser that was already open keeps its logins.
- **Never `pkill`/`pgrep -f` a ghax daemon.** Use `ghax detach` with its
  `GHAX_STATE_FILE`. On macOS an option after the pattern (`pkill -f x -n`) is
  another pattern: on 2026-12-22 that closed a signed-in browser, Docker Desktop
  and Teams.

**Kept Edge Beta profile** (same app, nothing is ever deleted): use it when a
session needs the same signed-in account every time.

```bash
export GHAX_STATE_FILE=/tmp/ghax-<session>.json
ghax attach --launch --browser edge-beta --data-dir ~/.ghax/<name>-beta-profile
ghax detach                    # leaves the browser open and the profile on disk
ghax attach --browser edge-beta --port <n>   # reattach while it is open
```

- **Moving a login from stable Edge:** close that browser, `cp -Rcp` its data dir
  to a new `-beta-profile` folder, launch Beta on the copy. Persistent cookies
  carry over on the same Mac (measured 2026-12-22); session-only cookies don't.
  Keep the original as the fallback.
- **Never open a Beta profile with stable Edge.** Beta is newer and upgrades the
  files.

## Command cheat sheet

```bash
# Connect — CDP (scratch profile)
ghax attach                              # back to the browser this state file launched or named
                                         #   before; any other running browser is refused (exit 2)
ghax attach --port 9222                  # name a running browser. Only one you or the user started
                                         #   for this work: check the profile it prints
ghax attach --launch --browser edge      # launches a scratch-profile Edge
ghax attach --launch --load-extension ./my-ext --data-dir /tmp/dev-profile
                                         # launch with an unpacked extension
                                         # pre-loaded into an isolated profile
ghax attach --ephemeral ACME01-review    # throwaway Edge Beta (macOS); detach deletes its profile
ghax attach --launch --browser edge-beta --data-dir ~/.ghax/<name>-beta-profile   # Edge Beta, profile kept
ghax ephemeral list                      # open throwaway browsers, every session's
ghax ephemeral close ACME01-review       # close one from anywhere, delete its folder
ghax status                              # tabs, targets, ext count
ghax detach                              # clean daemon shutdown

# Connect — bridge (the user's REAL session, via the ghax bridge extension)
ghax attach --extension --control-active # drive the active real tab, no popup
ghax attach --extension                  # connect only; then pick a tab:
ghax bridge control --active             #   control the current active tab
ghax bridge control --tab-id '#2'        #   control row 2 of the last `tabs`
ghax bridge control --stop               #   release the tab (banner clears)
ghax attach --extension --bridge-port N  # non-default WS port (default 9223)
ghax bridge reload                       # reload the extension, no edge://extensions click
ghax bridge reload --force               # also proceed if another agent has a tab claimed
ghax bridge profiles                     # profiles with the extension installed, window open or not (macOS); `npm run sync-local` opens a background window in the ones not connected

# Tab work
ghax tabs                                # #n  id  "title"  Browser · Profile · win N  [active]  controlledBy=you|<name>|none
ghax tabs --json                         # + index, chromeTabId, browser, profile, window, windowId; controlledBy is {port,pid,name,cwd,self}|null
                                         # `active` = the window's foreground tab (not "my tab"); mine is controlledBy=you
ghax tab '#2'                            # row 2 of the last `tabs` (refused if it closed)
ghax tab edge-work:42                    # full id: <brand>-<profile>:<chrome tab id> on the bridge
ghax tab 42                              # only if exactly one tab has id 42, else refused
ghax tab '#2' --focus                    # also raise it (default: background, no focus)
ghax new-tab https://example.com         # background tab in the current window, now yours
ghax close-tab                           # close my tab when done (window.close() is ignored); no active tab after
ghax close-tab '#3' --force              # a tab I didn't open needs --force; another agent's is always refused
ghax goto https://example.com
ghax text                                # clean page text
ghax html [<selector>]                   # innerHTML

# Snapshot + interact (the @ref workflow)
ghax snapshot -i                         # interactive-only a11y tree with @e refs
ghax snapshot -i -a -o /tmp/shot.png     # same, plus annotated screenshot
ghax snapshot -i -s '#main'              # narrow when the output ends "… N more refs omitted"
ghax snapshot -i --no-cap                # or lift the 250-ref / 32 KB default budget
ghax snapshot -i --grep 'Save|Cancel' --context 2   # only matching lines + ancestors + 2 after (before the cap; refs still resolve)
ghax find-el "save changes button"        # best matches: @e12  87  button "Save changes"  (name, role); refs are clickable at once
ghax find-el "second delete link" --top 3 --json   # ordinals pick among tied matches; no LLM, works on CDP and the bridge
ghax find-el "email field" --interactive-only      # exit 4 when nothing scores >= --min-score (20): fall back to snapshot -i
ghax find-el "billing tab" --rerank-cmd "<cmd>" --rerank-timeout 30   # optional model step: <cmd> reads {query,candidates} on stdin, prints [{ref,score}]; killed after 30 s (default 60)
ghax screenshot --path-only              # prints just the file path
ghax screenshot --region 0,0,400,300     # viewport rectangle (CSS px) at 2x; --scale 0.1..4 overrides
ghax screenshot --region 0,0,400,300 --json   # + scale/region/image: click at x = x0 + px/scale
ghax screenshot --scale 0.5              # whole viewport, half size (cheaper to read); image px = CSS px * scale, exact
ghax screenshot --scale 0.5 --json       # + origin/cssPerPx/image: click at x = origin.x + px/scale (viewport CSS px)
ghax window size                         # read the browser WINDOW's outer size + page inner size
ghax window size 1440x900                # resize the window (headed only; not viewport emulation)
ghax eval '<js>' --timeout 120000        # raise the bridge's 30 s eval deadline
ghax eval '<js>' --no-wait               # fire-and-forget on a 0 ms timer; errors -> ghax console
ghax click @e3                           # click by ref (refuses covered/disabled targets)
ghax click @e3 --force                   # skip the actionability checks
ghax click @e3 --button right            # context menu (also --button middle)
ghax click @e3 --count 2                 # double click; --count 3 = triple (select a paragraph)
ghax hover @e4                           # mouse stays there: :hover menus stay open for snapshot/screenshot
ghax drag @e7 @e9                        # drag-and-drop; from/to also take selectors or x,y
ghax drag @e7 @e9 --mode synthetic       # in-page DragEvents for react-dnd/dropzones that ignore real drags
ghax drag @e7 @e9 --hold 150            # pause 150 ms after the press and before the drop: back-to-back drags stop losing drops
ghax hit 640,300                         # elementFromPoint debug: tag, id, class, text, rect at that viewport CSS px
ghax wait 300                            # plain pause (ms) between gestures when a page animates after a drop
ghax fill @e5 "hello"                    # React-safe input fill
ghax press Enter

# Extension work (the unique-to-ghax bit)
ghax ext list                            # all installed extensions
ghax ext sw <ext-id> eval "chrome.runtime.getManifest().version"
ghax ext storage <ext-id> local get      # dump chrome.storage.local
ghax ext storage <ext-id> local set myKey '{"a":1}'
ghax ext panel <ext-id> eval "document.title"

# Extension hot-reload — THE flagship for extension devs
ghax ext hot-reload <ext-id>             # reload SW + re-inject content scripts
ghax ext hot-reload <ext-id> --verbose   # per-tab injection report

# Real user gestures (for APIs that require them)
ghax gesture click 100,200               # real Input.dispatchMouseEvent
ghax gesture dblclick 100,200
ghax gesture tripleclick 100,200         # clickCount 1..3
ghax gesture rightclick 100,200          # fires contextmenu
ghax gesture hover 100,200               # mouseMoved only
ghax gesture scroll down 400             # mouseWheel event at viewport center
ghax gesture scroll down 400 --on @e7    # aim the wheel at an element (inner panel); works over the bridge too
ghax gesture key Enter

# Orchestrated QA pass
ghax qa --crawl https://example.com --depth 1 --out /tmp/qa.json

# Profiling (Performance.getMetrics + optional heap)
ghax profile --duration 5 --heap
ghax profile --extension <ext-id>

# Live tail (Server-Sent Events — Ctrl-C to stop)
ghax console --follow
ghax network --follow
ghax ext sw <ext-id> logs --follow

# Extra extension surfaces
ghax ext popup <ext-id> eval "document.title"
ghax ext options <ext-id> eval "chrome.storage.local.get()"
ghax ext message <ext-id> '{"type":"ping"}'

# Dev workflow helpers
ghax ship --message "fix foo"        # typecheck + build + commit + push + PR
ghax review                           # Claude-ready review prompt on stdout
ghax canary https://prod.example.com --interval 60 --fail-fast
ghax diff-state /tmp/before.json /tmp/after.json
ghax pair status                      # SSH-tunnel instructions

# Logs
ghax console --errors --last 50
ghax network --pattern 'api/tickets'

# Assertions + page storage
ghax is visible @e3                       # exit 0 if visible, 1 if not
ghax is enabled "button[type=submit]"
ghax storage local keys
ghax storage local get auth_token
ghax storage session set flash "hi"

# Responsive + diff
ghax viewport 375x667
ghax responsive /tmp/shot                # mobile + tablet + desktop
ghax diff https://prod.example.com https://staging.example.com

# Check a flow with no model in the loop (exit 1 on the first failed expect)
ghax expect --url 'dashboard' --timeout 3000
ghax expect --visible @e7
ghax batch '[{"cmd":"goto","args":["https://app.example.com"]},{"cmd":"expect","opts":{"title":"Sign in"}}]' --report /tmp/run.json

# Batch + record
echo '[{"cmd":"goto","args":["https://example.com"]},{"cmd":"snapshot","opts":{"interactive":true}}]' | ghax chain
ghax record start my-session
# ... do stuff ...
ghax record stop
ghax replay .ghax/recordings/my-session.json
ghax gif .ghax/recordings/my-session.json /tmp/run.gif

# Saved shortcuts: a recording with ${var} placeholders, kept by name
ghax shortcut save login recording.json --var user=ada --desc "sign in"
ghax shortcut save login recording.json --force   # replace an existing name (refused otherwise)
ghax shortcut list
ghax shortcut run login --var user=grace --var pass=...   # same semantics as replay
ghax shortcut run login --var user=grace --var pass=x --dry-run   # print the resolved steps
```

Shortcuts live in `~/.ghax/shortcuts/<name>.json` (`GHAX_SHORTCUTS_DIR` overrides;
files 0600, the default dir 0700). `save` on an existing name exits 1 unless `--force`.
`${k}` is substituted only in `args`/`opts` strings (also inside `batch`),
`$${k}` is a literal, and a missing var exits 1 before any command runs. Save
refuses `text`/`html`/`auth.export` etc. and warns on `@e<n>` refs: save
selectors, not refs.

**Coordinates.** `drag`, `hover`, `hit` and every `gesture` take viewport CSS
pixels (the frame of `innerWidth`/`elementFromPoint`), never screenshot or device
pixels. From a scaled screenshot: `css = origin + px / scale` (`screenshot --json`
gives `origin` and `scale`). `drag` returns `hitStart`/`hitEnd` (what
`elementFromPoint` found at each end): if they are not the elements you meant,
the coordinates were in the wrong frame.

Add `--json` to any command for machine-parseable output.

## Critical recipes

### After `pnpm build` on an extension, push the new code without losing tabs

```bash
ghax ext hot-reload <ext-id>
```

This is the whole reason `ghax ext hot-reload` exists. Plain
`ghax ext reload` fires `chrome.runtime.reload()` — correct, but orphans
every content script already injected in open tabs (the DOM is still
there but the SW messaging port is dead). Hot-reload reads the manifest,
reloads, waits for the SW to restart, then re-injects each declared
`content_scripts` entry (JS + CSS, respecting `all_frames`) into every
matching tab. User's tabs + sidepanel + scroll position stay intact.

### Never take focus — ghax works on background tabs

ghax drives a tab through `chrome.debugger`/CDP, which works the same whether the tab
is in the foreground or not. **The page never needs focus**, so never bring a tab or
window forward: the user keeps working in their own tabs while you drive yours.

- Open work tabs with `ghax new-tab <url>` (opens in the background) and switch with `ghax tab '#n'`
  (no `--focus`). `--focus` is for when the user asks to see a tab.
- **Clicking a link or tile that opens a new tab** (`target=_blank`, `window.open`,
  launcher tiles on My Apps / KaseyaOne) makes the browser activate the new tab, which
  takes focus. Prefer reading the destination URL (`ghax eval` the `href`) and
  opening it with `ghax new-tab`, or navigating in your own tab (`ghax goto`). When
  the only way in is a click that opens a new tab, say so before you click.
- Don't open URLs with `open -a`/`open <url>` from the shell: that raises the browser.
- Before `new-tab`, select a tab in the right browser/profile (`ghax tab '#n'`): new
  tabs land in the current tab's window. With several profiles bound (`--browser
  all`), check `ghax tabs` shows the profile you need (e.g. `DAG Tech`) on your row.

### Pre-flight: a window, your own tab, then work (enforced, G 2026-11-13)

Run this before every `attach --extension` and after any `BRIDGE_NOT_CONNECTED`.
Never stop and ask G to open a window or a tab: do it yourself.

```bash
# 1. Edge must have at least one window. The bridge's service worker sleeps with
#    zero windows, so attach waits forever (measured 2026-11-13: Edge running
#    --no-startup-window, 0 windows -> BRIDGE_NO_CANDIDATE; Chrome took :9223).
front=$(osascript -e 'tell application "System Events" to name of first process whose frontmost is true')
n=$(osascript -e 'tell application "Microsoft Edge" to count windows' 2>/dev/null || echo 0)
if [ "${n:-0}" -eq 0 ]; then
  pgrep -qf "Microsoft Edge.app/Contents/MacOS/Microsoft Edge" || open -g -a "Microsoft Edge"   # -g = don't raise
  osascript -e 'tell application "Microsoft Edge" to make new window' >/dev/null
  sleep 2
  osascript -e "tell application \"$front\" to activate"   # make new window raises Edge: hand focus back
fi

# 2. Attach with your own name and state file, Edge only.
export GHAX_STATE_FILE=/tmp/ghax-<session>.json
ghax attach --extension --browser edge --name <session> --timeout 60000
ghax eval 'navigator.userAgent.includes("Edg/")'   # must print true

# 3. Your own tab, in the DAG Tech profile, never someone else's.
ghax tabs              # pick a row whose profile is "DAG Tech" (any controlledBy) to anchor the window
ghax tab '#n'          # anchors new tabs to that row's window; does NOT claim it for work
ghax new-tab <url>     # background tab: this is the only tab you work in
```

Rules:
- **Work only in a tab you opened** with `new-tab` (or `new-window`). A tab whose
  `controlledBy` is another session's name is off limits, even to read. A tab with
  `controlledBy=none` that G has open is his: never `goto` in it.
- **No DAG Tech window?** (profile missing from `ghax tabs`) → `ghax new-window <url>`
  from any DAG Tech row; if there is no DAG Tech row at all, tell G which profile is
  open instead of signing in under the wrong one.
- **Another session's tab is in the way** (same site, same form) → still open your
  own tab; two sessions can share a site. Only stop if both would write the same
  record, and then message that session first.
- **Close what you opened** (`ghax close-tab`, then `ghax detach`) when the task ends.
- **Focus:** step 1 is the only allowed focus change, and you must hand focus straight
  back. If G is typing (front app changes between two checks a few seconds apart),
  wait 30 s and retry rather than raising Edge over his work.

### ghax and agent-desktop together

ghax sees inside web pages; `agent-desktop` (skill `kepptic-agent-desktop`) sees the
native macOS layer around them. Use them as a pair:

| Situation | Tool |
|---|---|
| Anything inside a web page (DOM, forms, GraphQL, cookies) | ghax |
| Is Edge running, how many windows, which app is in front | `osascript` / `pgrep` (fastest, no grant needed) |
| A native prompt over the browser: "Open Microsoft Teams?", file-save sheet, macOS passkey/Touch ID sheet, Keychain "allow" dialog, notification permission | agent-desktop: `find --app "Microsoft Edge" --role button` + click (needs an OK to click) |
| Page looks blank / ghax snapshot is empty but G says it's there | agent-desktop `screenshot --app "Microsoft Edge"` to see what's really on screen (an OS dialog, a different Space, a minimised window) |
| Need a real OS-level keystroke or drag ghax can't fake | ghax `gesture` first; agent-desktop `--headed` only as a last resort (takes focus) |

Note: `agent-desktop list-windows --app "Microsoft Edge"` returned `[]` while
`osascript … count windows` returned 2 (2026-11-13), so use osascript for the
window count, not agent-desktop.

### Several sessions in one browser

Every session gets its own daemon and its own tab; nobody takes focus.

```bash
export GHAX_STATE_FILE=/tmp/ghax-mysession.json   # never share a state file
ghax attach --extension --browser edge --name mysession   # --name shows in others' `tabs`
ghax tabs                                # pick by '#n'; read controlledBy first, never take a tab that is not `none`
ghax new-tab https://target.example      # background tab, now yours, window not raised
# ... work; `active` rows are the user's foreground tabs, leave them alone ...
ghax close-tab                           # close the tab you opened before detaching
ghax detach
```

### Click by intent, not by selector

1. `ghax snapshot -i -a -o /tmp/shot.png` — get a11y tree with @refs and
   a visual overlay to confirm you're looking at the right element.
2. Decide which `@e<n>` you want.
3. `ghax click @e<n>` — the daemon resolves the ref against the last
   snapshot's locator map.

An element keeps its ref across re-snapshots of the same page (both
transports), so numbers are stable but sparse (`snapshot -i` may start at
`@e4`; never assume `@e1`). After a route change or when a dialog opens,
re-snapshot. A ref whose element is gone fails with "not found in the
latest snapshot": re-snapshot and pick again.

### Debug a Chrome extension's service worker live

```bash
# Does the SW think the token is valid?
ghax ext sw <ext-id> eval "await fetch('/me', {headers:{Authorization:'Bearer '+(await chrome.storage.local.get('token')).token}}).then(r=>r.status)"

# Clear a specific storage key
ghax ext storage <ext-id> local set someKey null
```

### Run a check as one batch with expects

When a flow is known, don't read every page to see whether it worked. Put the
checks in the plan; ghax runs it with no model in the loop and stops at the
first thing that is wrong.

```bash
ghax batch '[
  {"cmd":"goto","args":["https://app.example.com/login"]},
  {"cmd":"expect","opts":{"visible":"#email"}},
  {"cmd":"fill","args":["#email","qa@example.com"]},
  {"cmd":"fill","args":["#password","'"$QA_PASSWORD"'"]},
  {"cmd":"click","args":["button[type=submit]"]},
  {"cmd":"expect","opts":{"url":"/dashboard$","timeout":8000}},
  {"cmd":"expect","opts":{"text":"Welcome back","selector":"h1"}},
  {"cmd":"expect","opts":{"count":"table tbody tr","min":1}}
]' --report /tmp/login-check.json
echo $?   # 0 = every check held, 1 = an expect failed, 4 = a step errored or an expect could not run (EXPECT_ERROR)
```

- Checks: `url`/`title` (regex), `text` (substring, optional `selector`),
  `visible`/`hidden` (`@ref` or selector), `count` (`n` or `min`/`max`),
  `value` (+ `expected`), `eval` (truthy JS). Each polls until `timeout` ms
  (default 5000); `timeout: 0` looks once.
- On failure, read the failing step: `{step, expect, expected, actual,
  elapsedMs}`. Act on that and `/tmp/login-check.json`; only open a snapshot
  if `actual` doesn't explain it.
- The same steps work in `chain` and in a `replay` file, so a recording can be
  edited to carry its checks.

### Verify a deploy by diffing text against staging

```bash
ghax diff https://staging.example.com https://prod.example.com
```

## Shadow DOM

`ghax snapshot -i` (or `-C`) walks open shadow roots and emits `@c<n>`
refs with Playwright chain selectors (`host >> inner`). Click works
transparently: `ghax click @c3` resolves through both DOM trees.

Closed shadow roots are deliberately skipped — the DOM itself forbids
walking them and no automation tool can force entry.

## Gotchas

- **`fill`** uses a native value setter + `input`/`change` dispatch,
  because plain `page.fill()` trips controlled-input bugs in React. Prefer
  `ghax fill` over `ghax type` for form inputs.
- **Side-panel eval** requires the panel to be open. If closed,
  `ghax gesture click <x,y>` on the extension icon first.
- **`chrome.storage.local get`** returns JWT / OAuth tokens in plaintext.
  Don't pipe to shared chat / docs — treat like `localStorage.getItem`.
- **`hot-reload`** with `--wait` default 5s is fine for most extensions;
  bump it to 10+ on heavy SWs (large WASM modules, big codebases).
- Side panel URLs are usually `chrome-extension://<id>/sidepanel.html`
  but not always — check `ghax ext targets <ext-id>` if `ghax ext panel`
  can't find one.

## Exit codes

- `0` — success
- `1` — usage error, or an `expect` that did not hold (stdout has the result)
- `4` also covers an `expect` that could not run (`EXPECT_ERROR`: bridge disconnect, hung probe)
- `2` — not attached (run `ghax attach` first)
- `3` — target not found (wrong ext-id, wrong tab id)
- `4` — CDP error
- `5` — service worker didn't return after hot-reload (bump `--wait`)
- `6` — `STALE_REF`: the ref belongs to another tab/document/scope, or its element is gone
- `7` — `AMBIGUOUS_TARGET`: the selector or ref matches more than one element
- `10` — daemon failed to start

Typed errors print `ghax: <message>`, `hint: <next step>` and
`code: <CODE> (retry: <safe|unsafe|unknown>)` on stderr. With `--json` the
same failure is also a JSON object on stdout:
`{ok:false, error, code?, retry, hint?, exitCode?}`.

**Refs and scopes.** `snapshot --json` reports `scope` (`s3`; one per
document, never reused). `@s3:e8` pins the scope; bare `@e8` means the
current one and is checked the same way (ref numbers are daemon-wide
unique). Never reuse a ref across a tab switch or navigation.

**Retry.** `safe` = the action provably did not reach the page (resolution
failed, bad args, or a read): fix the target and run it again. `unsafe` =
the target resolved and the action was handed over, so it may have landed:
look at the page (`snapshot`, `expect`) before repeating a click or fill.
`unknown` = a mutating verb failed with no way to tell. `batch`/`chain`
stop on `unsafe` even with `stopOnError` off.

The codes worth branching on:

- `STALE_REF` — the element behind `@eN` is gone (re-render or
  navigation), or the ref is from another tab/document/scope. Re-snapshot
  and use a fresh ref. Always `retry: safe`.
- `AMBIGUOUS_TARGET` — the selector or ref matched more than one element;
  ghax refuses to pick one. Use an `@ref` or a narrower selector.
  Always `retry: safe`.
- `BRIDGE_TARGET_NOT_ACTIONABLE` — `click`/`fill`/`upload` refused before
  acting. The message says why: `covered by <tag#id.class "text">` (a
  banner or overlay is on top; dismiss it or click that instead),
  `disabled` (native, `fieldset[disabled]`, or inherited `aria-disabled`),
  `inert`, `readonly` (fill), `hidden`/`offscreen`. `--force` skips the
  checks. Raised on both transports; the CDP path only pre-checks inherited
  `aria-disabled` and `inert` (Playwright handles the rest itself).

## Design principles (inherited from gstack, which is no longer installed; adapted)

1. **Real over sandbox.** Attach to what the dev already has.
2. **Daemon over one-shot.** Persistent background server, ~60-200ms
   per-command overhead.
3. **Compiled single binary.**
4. **`@ref`-driven snapshots.** LLMs click `@e3`, not fragile CSS.
5. **Zero-config happy path.** `ghax attach` figures it out.
6. **MIT licensed, open source.**

## Full reference

`ghax --help` prints the command surface.
[Source](https://github.com/kepptic/ghax) — see
`design/plan/03-commands.md` for the full planned surface and
`design/plan/04-roadmap.md` for what's shipped (`ghax ship`, `ghax qa`,
`ghax review`, `ghax canary`, `ghax profile`, `ghax pair` are all live;
roadmap tracks what's next).

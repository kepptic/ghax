# ghax

ghax is a command-line tool that drives your **real, already-running** Chrome or Edge (or other Chromium-family browser) from the terminal. It connects over the browser's built-in remote-debugging protocol — no separate sandboxed browser window, no logging in again. Your tabs, your cookies, your extensions, your session: ghax just drives it.

It's an alternative to playwright-cli, Puppeteer, and Claude-in-Chrome for interactive and agent-driven browser workflows.

## What it does

- Navigate pages, go back/forward, open and switch tabs
- Click and fill form fields by accessibility role and name — not brittle CSS selectors
- Take an accessibility-tree snapshot of the page and act on it with `@e<n>` refs
- Screenshot the page, or read its text and DOM state
- Read console messages and network requests as they happen
- Drive Chrome extensions — service workers, `chrome.storage`, hot-reload after a rebuild
- Drive your **real logged-in session** (real auth, SSO cookies, open tabs) via the ghax bridge extension — even though Edge 150 / Chrome 136 block CDP on the default profile

```bash
ghax attach --launch
ghax goto https://example.com
ghax snapshot -i
ghax click @e3
ghax fill @e5 "hello"
```

[Install](#install) · [Quickstart](#quickstart) · [Benchmarks](#benchmarks) · [Features](#features) · [AI agent integration](#ai-agent-integration) · [Commands](#command-reference)

---

## Install

Requires **Node 24+** (the daemon that drives the browser runs on Node). The first `ghax attach` finishes the rest of the setup automatically — it fetches its small browser-driver bundle if it's missing and installs the one runtime dependency (Playwright) it needs — so there's nothing else to run by hand.

### macOS (Apple Silicon or Intel)

```bash
curl -fsSL https://github.com/kepptic/ghax/releases/latest/download/ghax-installer.sh | sh
```

### Linux (x86_64 or arm64)

```bash
curl -fsSL https://github.com/kepptic/ghax/releases/latest/download/ghax-installer.sh | sh
```

### Windows (x86_64, PowerShell)

```powershell
irm https://github.com/kepptic/ghax/releases/latest/download/ghax-installer.ps1 | iex
```

Then, on any OS:

```bash
ghax --version     # → ghax X.Y.Z (<git sha> <build date>)
ghax --help        # full command surface (73 verbs)
```

Pre-built release archives for macOS, Linux, and Windows are published on [GitHub Releases](https://github.com/kepptic/ghax/releases).

Stay current: `ghax update` installs the latest release in place; `ghax update --check` is a dry-run. `ghax attach` also prints a one-line banner when a newer version is published, cached for 24h and refreshed in the background (set `GHAX_NO_UPDATE_CHECK=1` to silence).

### From source (for contributors)

Needs the Rust toolchain pinned in `rust-toolchain.toml` (rustup installs it on first build) and Node 24+.

```bash
git clone https://github.com/kepptic/ghax.git
cd ghax
npm install
npm run build:all
npm run install-link
```

This **copies** the binary and daemon bundle into `~/.local`, so a later
`cargo clean` won't break the installed CLI. For active development, `bash
scripts/install-link.sh --link` symlinks instead, so a rebuild updates the
installed CLI in place. Ensure `~/.local/bin` is on `PATH`. Uninstall:
`npm run uninstall-link`. Run `ghax version --full` any time to confirm which
binary, daemon bundle, and extension you're actually running.

---

## Quickstart

Launch Chrome or Edge with CDP enabled. Since Edge 150 / Chrome 136,
`--remote-debugging-port` is silently ignored on the default profile
(Chromium's remote-debugging hardening), so a `--user-data-dir` pointing
at a non-default directory is always required — see Browser
compatibility below. The easiest path is to let ghax launch one:

```bash
ghax attach --launch                 # picks Edge/Chrome, scratch profile
ghax attach --launch --browser edge  # or pick explicitly
```

`--launch` always starts a new browser on the first free port from :9222
up; it never reuses one that is already listening. Plain `attach` refuses a
browser another ghax daemon drives, or one whose profile isn't the
`--data-dir` you passed. `--takeover` shares a driven browser you named with
`--port` or `--data-dir`, and with `--port` also accepts another profile.
Every attach prints the profile it ended up on (`userDataDir`
in `--json`).

### Throwaway browsers (`--ephemeral`, macOS)

```bash
ghax attach --ephemeral ACME01-review     # implies --launch
ghax ephemeral list
ghax detach                               # closes the browser, deletes the profile
```

Each label gets a fresh profile in `~/.ghax/ephemeral/<label>-<random>`
(mode 0700). Tabs and windows of one label share cookies, so SSO works
across them; two labels see nothing of each other. Attaching to a label
that is already open reuses it. `ghax ephemeral close <label>` closes one
from anywhere, and folders whose browser has exited are swept on the next
`ephemeral` or `--ephemeral` call.

It runs only on Microsoft Edge Beta (`/Applications/Microsoft Edge
Beta.app`), checked for bundle id `com.microsoft.edgemac.Beta` and
Microsoft's signing team before each launch. Edge Beta is a separate app
from Edge, so links you open from other apps keep going to your default
browser and never land in a throwaway window. Persistent `--data-dir`
profiles are unchanged.

Use one `GHAX_STATE_FILE` per label. To keep a sign-in, don't use
`--ephemeral`: `ghax attach --launch --browser edge-beta --data-dir <dir>`
runs the same Edge Beta on a profile ghax never deletes.

Or launch manually:

```bash
# macOS — Edge or Chrome (both need the explicit profile dir)
"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
  --remote-debugging-port=9222 \
  --user-data-dir="$HOME/.config/edge-ghax" &

"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9222 \
  --user-data-dir="$HOME/.config/chrome-ghax" &
```

```powershell
# Windows — Edge
Start-Process "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe" `
  -ArgumentList "--remote-debugging-port=9222", "--user-data-dir=$env:LOCALAPPDATA\edge-ghax"

# Windows — Chrome
Start-Process "${env:ProgramFiles}\Google\Chrome\Application\chrome.exe" `
  -ArgumentList "--remote-debugging-port=9222", "--user-data-dir=$env:LOCALAPPDATA\chrome-ghax"
```

```bash
# Linux — Edge, Chromium, or Chrome
microsoft-edge --remote-debugging-port=9222 --user-data-dir="$HOME/.config/edge-ghax" &
chromium --remote-debugging-port=9222 --user-data-dir="$HOME/.config/chromium-ghax" &
google-chrome --remote-debugging-port=9222 --user-data-dir="$HOME/.config/chrome-ghax" &
```

Attach and drive. Name a browser you started yourself by its port; `ghax attach` on its own only goes back to a browser this directory launched or named before, so it never takes over one that belongs to another session:

```bash
ghax attach --port 9222
ghax tabs
ghax goto https://example.com
ghax snapshot -i
ghax click @e3
ghax fill @e5 "hello"
ghax screenshot --path /tmp/shot.png
ghax perf
ghax accessibility --tags wcag2a,wcag2aa   # axe-core audit (alias: a11y), exit 1 on serious/critical
ghax detach
```

---

## Benchmarks

Most browser-automation CLIs boot a fresh browser on every command. Ghax keeps a CDP session open via a small persistent daemon, so the cold start is paid once per session instead of once per call.

Cold-start workflow (launch → goto → text → eval → screenshot → snapshot → close), Apple Silicon, against `example.com`:

| Tool | Cold start | Warm (per command) | Speedup |
|------|-----------:|-------------------:|--------:|
| **ghax** | **1.56 s** | **49 ms** | — |
| gstack-browse | 6.70 s | 58 ms | ghax 4.3× faster cold |
| agent-browser | 3.48 s | 344 ms | ghax 7.0× faster warm |
| playwright-cli | 5.13 s | 680 ms | **ghax 13.9× faster warm** |

Warm-loop on a real Wikipedia article (~250 KB): ghax 117 ms/cmd vs playwright-cli 778 ms/cmd. Text extraction 9× faster (154 ms vs 1,404 ms) because ghax hits a DOM that's already parsed instead of booting a browser to query it.

Binary: ~3 MB stripped on Apple Silicon. Cold single-command invocation: ~20 ms. Daemon bundle: ~80 KB of JavaScript.

Full methodology, per-operation breakdowns, and reproduction steps: [docs/BENCHMARK.md](./docs/BENCHMARK.md).

---

## Profile modes

| Mode | How | When |
|------|-----|------|
| **Scratch profile** | `ghax attach --launch` (add `--headless` for no window) | Default. Fresh instance, reproducible environments, CI-style runs. |
| **Dedicated profile** | Launch with `--remote-debugging-port=9222` **and** `--user-data-dir=<persistent path>`, then `ghax attach --port 9222` | A reusable automation profile that accumulates logins/state across sessions. |
| **Real session (bridge)** | `ghax attach --extension` — the ghax bridge extension relays CDP from your real profile | Your actual logged-in browser: real auth, SSO cookies, open tabs. CDP can't reach the default profile since Edge 150 / Chrome 136 — the bridge is how. |

### Real session via the ghax bridge (experimental, v0.5+)

Since Edge 150 / Chrome 136, `--remote-debugging-port` is ignored on the default profile, so plain CDP can't drive your everyday browser. The **ghax bridge** restores that: a small MV3 extension (`extension/`) relays CDP to a real tab through `chrome.debugger` — the one API the restriction doesn't touch — over a localhost WebSocket.

```bash
# One-time: load the extension unpacked
#   edge://extensions → Developer mode → Load unpacked → ./extension
ghax attach --extension --control-active   # drive the active tab, no popup click
ghax snapshot -i                            # full verb surface over your real session
ghax bridge control --tab-id '#2'           # or point it at a specific tab (see `tabs`)
ghax bridge control --stop                  # release the tab (debugging banner clears)
```

Most verbs work over the bridge (navigation, snapshot/`@ref` click/fill/press/type/upload, screenshot, tabs, console, network, batch, …). Gestures (`gesture click|dblclick|tripleclick|rightclick|hover|scroll|key`), `hover`, `drag`, `cookies`, `cookies delete`, `storage` and `auth export` work over the bridge too (note: `cookies --all --values` there returns every HttpOnly cookie in your real profile, so never paste it into chat, commits or logs). `qa` (including `qa --accessibility`) works too, since it only drives `goto`, `snapshot`, `screenshot`, `console`, `network` and `accessibility`. Browser-context verbs (`viewport`, `perf`, the `ext` family) return a clear "not supported over the extension bridge yet". Notes: attaching shows Chrome's persistent "extension is debugging this browser" banner (visible consent); the bridge WebSocket is localhost-only but currently unauthenticated (a handshake token is planned) — run it as a deliberate foreground act. `ghax goto data:...` is refused over the bridge (Chrome blocks extensions from opening `data:` URLs); serve the page over http instead. `ghax upload` over the bridge requires an absolute path — there's no Playwright to resolve a relative one against the directory you ran the command from, so relative paths are rejected rather than guessed at.

**Keeping the extension current — no click in edge://extensions.** After a `git pull` + `npm run build`, the extension's service worker is still running the OLD code and has cached the old `extension/build-info.js` for its own lifetime — `ghax version --full` will show it reporting a stale (or missing) sha until something makes it reload.

```bash
ghax bridge reload                 # asks the extension to reload itself, waits for it to reconnect
ghax bridge reload --force         # also proceeds if another agent currently has a tab claimed
npm run sync-local                 # the whole post-release loop: pull, rebuild, install, bridge reload
ghax bridge profiles               # profiles with the extension installed, open window or not (macOS)
```

`sync-local` also opens a background window in any such profile that has none (its service worker sleeps otherwise), so that profile gets the new build too; it never closes windows.

`ghax bridge reload` drops **every** agent's `chrome.debugger` attachment on that browser — it's one MV3 service worker dying, not a per-agent socket — so it warns and requires `--force` when `ghax tabs` shows another agent's bridge port controlling a tab. Each agent recovers the same way it recovers from an ordinary service-worker eviction: no operator action needed. `npm run sync-local` runs this as part of the standard post-release local sync — see [`scripts/sync-local.sh`](scripts/sync-local.sh).

**Several browsers, or several profiles — one daemon.** Loading the extension in Edge *and* Chrome (or in two profiles) means several service workers reaching one daemon. Exactly one is **bound** and drives; the rest are **parked** — socket open, but no debugger attachment and no CDP. Parked peers stay quiet by design: closing their socket would restart their reconnect loop, which is what used to make two installs evict each other indefinitely.

```bash
ghax bridge instances                    # who's connected, who's driving
ghax bridge use chrome                   # rebind (by id, browser, label, or profile name)
ghax tabs --browser chrome               # peek at a parked browser's tabs
ghax attach --extension --browser edge   # only Edge may bind; others park
```

`attach --extension` doesn't bind the first browser that says hello. It waits 1.5 s after the first one (`GHAX_BRIDGE_SETTLE_MS`), then binds only if exactly one connected browser matches `--browser`. Two browsers and no `--browser` exits 2 with `BRIDGE_AMBIGUOUS`; a `--browser` nothing matches keeps waiting for it to connect, then exits 2 with `BRIDGE_NO_CANDIDATE` when the attach timeout ends (60 s, or `--timeout <ms>`). Both list every browser seen as `browser · label · instanceId · port`:

```
ghax: BRIDGE_AMBIGUOUS: 2 browsers connected and no --browser picks one:
  edge · Work · 3f2a1b9c-... · :9223
  chrome · - · 9c8d7e10-... · :9223
```

`--browser` and `bridge use` also match the browser's own profile name (the names `ghax bridge profiles` prints, e.g. `--browser "DAG Tech"`), case-insensitive and exact. A popup label is an additional alias: a browser matches by its label or its profile name. When two browsers share a name (Edge `KEPPTIC`, Chrome `Kepptic`), nothing binds and the error lists a form that picks each one: `--browser edge:KEPPTIC` or `--browser chrome:Kepptic`. If no form is unique (two Edge profiles `Ops` and `OPS`), it says `no unique selector: set a popup label in one browser`.

Re-run with `--browser edge` (or a label or profile name), or keep the daemon and pick with `ghax bridge use <id|browser|profile|brand:profile>`.

**Driving several browsers at once.** `ghax attach --extension --browser all` (or `GHAX_BRIDGE_BROWSER=all`) binds every connected browser instead of parking all but one. One bound browser is **active**: it is the one `snapshot`, `click`, `eval` and the rest act on, and `ghax bridge instances` marks it (`*` active, `+` bound, blank parked). Then:

- `ghax tabs` lists every bound browser's tabs, numbered `#1..N` across all of them. A browser that fails or takes over 10 s to answer shows as a `note:` line instead of hanging the listing.
- `ghax tab '#5'` (or a full id such as `chrome-home:42`) in another bound browser controls the tab there first, then makes that browser active. Refs are cleared, as on any tab switch. If that browser refuses the tab (another agent owns it, it can't attach), the daemon stays on the browser it was driving. A tab in a browser that isn't bound is refused with a `ghax bridge use` hint.
- A command runs start to finish on the browser that was active when it started. A `tab` switch from another shell mid-command never sends the rest of it to the other browser.
- `ghax console` and `ghax network` show the active tab only. `--tab '#n'|<id>` picks another tab, `--all` shows every tab of every bound browser. `--last N` counts the selected tab's entries. With no active tab they error instead of printing nothing. Caveat: `console --follow` and `network --follow` are not tab-filtered yet; they stream every bound browser's entries.
- Every bound browser records console and network from the tab it controls, active or not.
- `GHAX_BRIDGE_CONTROL=active` (`--control-active`) applies to the first browser that binds only.

**Which tab is which.** `ghax tabs` names every tab by row, id, title, browser and profile:

```
#1  edge-work:7   "Inbox"                    Edge · Work · win 1  active  controlledBy=you
#2  edge-work:42  "Bank feeds - QuickBooks"  Edge · Work · win 1  controlledBy=none
```

`active` marks the foreground tab of each window, whoever drives it; `controlledBy` says who drives the tab (`you`, the agent's `--name`, `<dir>/<pid>`, or `none`). The id is `<brand>-<profile>:<chrome tab id>` (e.g. `edge-work:42`). The profile name is read from the browser's own profile data when exactly one profile matches; a name set in the extension popup wins. Without either the id uses `<brand>-<instance prefix>` (e.g. `edge-3f2a1b:42`). Aliases are unique: a collision appends the instance prefix, and a live browser keeps its alias when another with the same name connects. `ghax tab '#2'` picks row 2 of the last listing and refuses if that tab has closed since. `ghax tab edge-work:42` takes the full id. `ghax tab 42` works only when exactly one tab has that number; otherwise it refuses and lists the matches (including a same-number tab in a browser your last `ghax tabs --browser` listed). A `#n` is also refused after the browser restarts.

If `ghax bridge instances` warns that ownership is flapping, an older build of the extension is still loaded somewhere — reload it in that profile, or disable the copies you don't drive.

**Why is this verb slow?** Every bridge command is a relay hop, so call count is usually the answer:

```bash
ghax snapshot -i --trace       # stderr: trace: 7 cdp calls, 41.2 ms cdp, 55.0 ms handler (bridge); top: ...
ghax bridge stats              # per-method totals since attach, heaviest first
ghax bridge stats --reset      # print, then zero the counters
```

`--trace` works on any command and either transport; stdout is unchanged.

**Several agents, one browser.** The other axis: two agents driving *different tabs of the same real session*. Each agent gets its own daemon (its own `GHAX_STATE_FILE`, per the isolation rule below), the daemons auto-pick adjacent bridge ports, and the extension holds one connection and one debugger attachment per daemon. No browser-side configuration. `npm run install-link` (and the release installer) registers a Chrome native messaging host, `com.kepptic.ghax`: the extension opens one `connectNative` channel, the host lists the bridge daemons in `~/.ghax/daemons` and relays each one's frames after checking each daemon against a nonce in its registry entry. Without the host the extension falls back to scanning 9223-9262, the window daemons bind in either way. `node ~/.local/share/ghax/ghax-native-host.mjs --uninstall` removes the host. `ghax version --full` and `ghax bridge instances` show `via native` or `via scan`. Design: [`12-native-messaging.md`](docs/design/plan/12-native-messaging.md).

```bash
# Agent A
GHAX_STATE_FILE=/tmp/ghax-a.json ghax attach --extension --control-active

# Agent B — 9223 is taken, so this daemon takes 9224 and says so
GHAX_STATE_FILE=/tmp/ghax-b.json ghax attach --extension
GHAX_STATE_FILE=/tmp/ghax-b.json ghax new-tab https://target.example
```

**Background by default.** ghax never takes focus unless you ask. `new-tab` opens an inactive tab in your current window (or `--window <windowId>` from `ghax tabs --json`), and `ghax tab <id>` switches the daemon without activating the tab or raising its window. Use `ghax tab <id> --focus` to bring it forward. A driven tab gets focus emulation, so `click`, `wait --stable`, `screenshot` and page code that waits on `requestAnimationFrame` behave as they would in a visible tab. You keep working in the front tab while several agents work in background tabs. `ghax close-tab` closes the daemon's tab when you are done (or `close-tab '#n'|<id>`); it only closes tabs that daemon opened with `new-tab`/`new-window` unless you pass `--force`, never closes another agent's tab, and leaves no active tab so the next verb says so instead of driving some other tab.

One tab, one agent. `ghax tabs --json` has `controlledBy` (`{port, pid, name, cwd, self}`, or `null` when free; name it with `ghax attach --name`), and pointing an agent at a tab another one already drives is refused with the port to go stop it on, rather than two sessions quietly sharing a page. Design notes: [`09-bridge-multi-agent.md`](docs/design/plan/09-bridge-multi-agent.md).

**Resilience.** If the service worker is evicted mid-session, the daemon holds the session open for a grace window instead of failing: commands issued during the gap queue and run on reconnect, each still honouring its own deadline. Read-only commands interrupted in flight are replayed; anything that could have mutated the page reports `BRIDGE_OUTCOME_UNKNOWN` — "the action MAY have landed, verify with `ghax snapshot`" — rather than risking a double-submit.

---

## Features

### Snapshot and interact

- Accessibility-tree snapshots with `@e<n>` refs. Click by role and name, not brittle CSS selectors.
- `ghax snapshot --grep <regex> [--context N]` prints only the matching lines, their ancestors and N lines after each, before the cap below. Refs still all resolve. `ghax screenshot --path-only` prints just the path. `ghax eval <js> --timeout <ms>` raises the bridge's 30 s eval deadline; `--no-wait` fires the code on a timer and returns at once (errors go to `ghax console`). `ghax gesture scroll down 300 --on @e7` aims the wheel at that element.
- `ghax screenshot --region x0,y0,x1,y1 [--scale 0.1..4]` captures a viewport rectangle in CSS pixels (a 2x zoom unless `--scale` is given); `--json` reports `scale`, `region` and the image size so `x = x0 + px/scale` maps back to click coordinates. `ghax window size [<WxH>] [--window <id>]` reads or sets the browser window's outer size on both transports (a headed browser; bridge users run `ghax bridge reload` once to get the new extension action).
- `ghax fetch <url> --query '<words>' [--query ...]` reads a page without filling your context. It loads the URL in a background tab of its own (so your logins apply), turns the main content into markdown, closes the tab and gives the daemon its previous tab back. Then it splits the page by heading, ranks the sections per query with BM25 and prints the top 3 per query (`--top N`), each at most 800 B with its heading path and size, plus a footer with the page's total size. Nav, footer and `display:none` chrome are dropped; collapsed accordions are read. A 10.8 KB Chrome API page came back as 2.7 KB holding both answers. `--full` prints the whole page as markdown; `--json` gives the structured result. Rendered text only: no cookies or storage.
- Snapshots print at most 250 refs / 32 KB by default and end with `… N more refs omitted` when they cut, so a huge page doesn't flood an agent's context. Every ref stays clickable. Narrow with `--selector`/`--depth`, or lift it with `--max-refs <n>`, `--max-chars <n>`, `--no-cap`.
- Stable refs on both transports. On CDP a ref is minted by Playwright and cached on the element; over the bridge the daemon keeps the same mapping itself. Either way `@e12` stays `@e12` across re-snapshots of the same document, and an element inserted above it gets a new number instead of shifting everyone. Numbering is sparse as a result. A ref whose element is gone fails fast with `STALE_REF` (exit 6) rather than landing on a neighbour.
- Scoped refs. Each snapshot has a `scope` (`s3`, one per document; `snapshot --json` prints it). `@s3:e8` names the scope explicitly; bare `@e8` means the current one. A ref from another tab or an older document is refused as `STALE_REF` before anything is sent, and a selector or ref matching more than one element is `AMBIGUOUS_TARGET` (exit 7). ghax never picks "the first match".
- Retry disposition. Every error carries `retry`: `safe` (the action provably never reached the page, run it again), `unsafe` (the target resolved and the action was handed over, so check the page first) or `unknown`. `--json` prints the error object on stdout; `batch` and `chain` stop on an `unsafe` step.
- `ghax find-el "second delete button"` finds an element from a plain description and prints the best matches as `@e12  87  button "Save changes"  (name, role)`, with a `confidence` line on stderr. It scores the `snapshot` text (name, role hint, placeholder, disabled/checked state, ordinals, nearby labels and ancestor names), so it is deterministic, makes no LLM call, and works on CDP and the bridge. The refs it returns are clickable straight away. `--top N` (5), `--min-score N` (20), `--interactive-only`, `--json`; an empty result exits `4`. `--rerank-cmd <cmd>` pipes the top 20 candidates to your own command as `{query, candidates}` on stdin and reads back a reordered `[{ref, score}]`: the only place a model can come in, and it stays on the CLI side.
- Dialog-aware walker. When a modal is open, snapshots walk the modal instead of the `aria-hidden="true"` app behind it.
- Shadow-DOM traversal. Chain selectors (`host >> inner`) descend into open shadow roots for custom-element apps (Lit, Shoelace, web components).
- Framework-safe `fill`. Native-setter plus `input` event for React, explicit `blur` for Angular validators, `contenteditable` paths for Material chip inputs and rich editors, and Monaco-aware — routes into `monaco.editor.getEditors()`/`setValue()` when the target lives inside a `.monaco-editor` (Datto RMM, Splunk, Grafana, Postman, GitLab Web IDE).
- `ghax select <@ref|selector> <value>` for dropdowns/comboboxes. Cascades native `<select>` → AntD `<Select>` (React fiber traversal to the controlled `onChange`, bypassing AntD's pointer-event quirks) → a real click-and-pick for everything else (react-select, MUI, Headless UI, `role=combobox`), including options rendered into a portal under `<body>`. Also takes `--index <n>` and `--by-value <val>`.
- Real user gestures via CDP `Input.dispatch*`. Needed for APIs like `chrome.sidePanel.open()` that refuse synthetic clicks.
- `ghax hover <@ref|selector|x,y>` moves the mouse there and leaves it, so a `:hover` menu stays open for the next `snapshot` or `screenshot`. `ghax drag <from> <to> [--steps 10] [--mode auto|mouse|html5|synthetic]` takes refs, selectors or `x,y` at both ends: `auto` finishes an HTML5 drag-and-drop when the page starts one (Chromium's `Input.setInterceptDrags`, the way Playwright does it) and is a plain press-move-release otherwise; `synthetic` dispatches `DragEvent`s in the page for listeners that never see a trusted drag. `ghax click <target> --button right|middle --count 2|3`, `gesture rightclick <x,y>`, `gesture tripleclick <x,y>` and `gesture hover <x,y>` cover the rest. All of it works on CDP and over the bridge, through the same raw `Input.*` calls.
- `ghax wait --stable` waits for the DOM to stop changing, so reads don't race SPA hydration and come back with only the nav shell. One in-page `MutationObserver` (not a poll loop); settles on childList/characterData quiet plus no `[aria-busy]` and two rAFs, while deliberately ignoring general attribute churn so a spinning CSS loader doesn't block forever. Also available as `--stable` on `goto`, `text`, and `snapshot`. On an endlessly-mutating page it returns a truthful `{stable:false, reason:"timeout"}` with node/text/busy diagnostics rather than hanging. `--min-nodes <n>` adds a content floor.

### MV3 extensions

- Service worker eval: `ghax ext sw <id> eval "<js>"`
- `chrome.storage` read/write: `ghax ext storage <id> local get|set|remove|clear`
- Popup, options, and side-panel eval via the same shape
- Runtime message dispatch: `ghax ext message <id> <json-payload>`
- Hot-reload: `ghax ext hot-reload <id>` reloads the service worker and re-injects content scripts into every matching tab in ~5 seconds, without losing tab state.

### Observability

- Console and network capture from attach onward. Rolling 5k-entry buffers, `--errors` and `--pattern` filters, request and response headers, HAR 1.2 export, stack-frame parsing, dedup grouping.
- `ghax attach --capture-bodies[=<url-glob>]` records response bodies (`responseBody`) *and* POST/PUT/PATCH request bodies (`requestBody`) — e.g. a captured GraphQL mutation's variables, not just its reply. Same 32KB cap + `[truncated N bytes]` marker, same glob + JSON/text content-type filter on both sides. `ghax network --har <path>` includes captured request bodies as HAR `postData`.
- Source-map resolution: `console --source-maps` maps `main.abc123.js:1:48291` back to `src/AuthForm.tsx:42:12`.
- Accessibility audit (`ghax accessibility [--tags ...] [--url u]`, alias `ghax a11y`): runs the vendored axe-core v4.14.1 in the active page; slim violations/incomplete lists, exit 1 only for serious/critical violations. Default tags `wcag2a,wcag2aa,wcag21a,wcag21aa,wcag22aa`; audits same-origin iframes. Works over the bridge too: there it audits the top frame and same-process iframes, and lists cross-origin (out-of-process) iframes in `skippedFrames` with reason `bridge: iframes not audited`. Powered by [axe-core](https://github.com/dequelabs/axe-core) (MPL-2.0), vendored unmodified under `vendor/axe-core/`.
- Core Web Vitals (`ghax perf`): LCP with the element that triggered it, FCP, CLS, TTFB, full nav timing. Buffered observers catch entries that fired before the call.
- Live SSE tail: `console --follow`, `network --follow`, `ext sw <id> logs --follow`.
- `ghax cookies` scopes to the **active tab's URL by default** (Playwright's own domain/path/secure applicability match — handles subdomains, localhost, and IP+port correctly) and **redacts values** (`value: "<redacted, N chars>"`) unless you pass `--values`. `--all` opts into the whole-profile dump (every domain the browser profile has ever set a cookie for — the old, unscoped default); `--domain <d>` filters that dump by domain substring/suffix; `--url <u>` scopes applicability to an explicit URL instead of the current tab. `ghax cookies --has <name>` exits `0`/`1` — the scripting primitive for "did login land?" instead of inferring auth state from a redirect. `ghax cookies delete <name> [--domain d] [--url u] [--path p]` removes exactly one cookie (same scope rules; works on CDP and the bridge) and prints what it deleted, never the value. If the name matches more than one domain/path it refuses and lists them: that is how you expire an access token instantly instead of waiting out its lifetime.
- `ghax auth export --out auth.json --domain example.com[,sso.example.com] [--origin https://app.example.com]` writes a Playwright storageState file from the attached browser (CDP or bridge), so a headless suite runs as you: `browser.newContext({ storageState: 'auth.json' })`. Cookies come only from the listed domains and their subdomains (`--domain` is required; list the parent `example.com` to include `.example.com` cookies). `--origin` adds localStorage from a tab already open at that origin (over the bridge: the controlled tab); ghax never navigates your tab for it. The file is written by the daemon with mode `0600`, never printed; it refuses to overwrite without `--force` (the write is a temp file plus atomic link/rename, never in place), refuses symlinks, and refuses a path inside a git work tree unless `git check-ignore` says it is ignored. `--domain` matches literally, so a public suffix like `co.uk` or `github.io` would export every site under it: name the site. The printed result is counts, path, earliest cookie expiry and (POSIX only) the file mode. The file is a live session: treat it like a password.

### Clicks that refuse to guess

`click`, `fill` and `upload` check the target in the page before acting,
using Playwright's rules on both transports. A cookie banner over the
button, a disabled or `aria-disabled` control, an `inert` subtree behind a
modal, or a hidden element fails with the reason and the element in the
way, instead of reporting success:

```
$ ghax click @e7
ghax: click @e7: covered by div#consent.banner "Accept cookies"
hint: something is on top of it (div#consent.banner "Accept cookies"): dismiss it, click that instead, or pass --force
```

`--force` skips the checks. A ref whose element was re-rendered away fails
as `STALE_REF`: re-snapshot and use a fresh ref.

### Downloads

- Attached-browser downloads behave like normal browsing: they go wherever
  the browser is set to save them, under the site-suggested filename with
  its extension. ghax attaches with Playwright's `noDefaults`, so Playwright
  no longer rewrites the download setting, and ghax itself only switches on
  download events.
- `ghax attach --downloads-dir <path>` redirects downloads to a chosen dir.
- `ghax downloads [--last N]` lists captured downloads: url, filename, final
  path, state, byte counts, and timestamps.

### Execution patterns

- `ghax batch '<json-array>'` ships a whole plan in one round-trip and auto-re-snapshots before a ref-using step when the page changed since the last snapshot, so a mid-plan combobox reshuffle doesn't break later refs and a quiet page doesn't pay for a snapshot per step. Each ref step reports `autoSnapshot: "skipped"` or `"taken"`.
- `ghax chain` reads the same shape from stdin for ad-hoc flows.
- `ghax expect` asserts one thing and polls until it holds: `--url <regex>`, `--title <regex>`, `--text <substring> [--selector <css>]`, `--visible <@ref|css>`, `--hidden <@ref|css>`, `--count <css> --n N` (or `--min` / `--max`), `--value <@ref|css> --expected <text>`, `--eval <js>` (truthy), each with `--timeout <ms>` (default 5000). Put the same thing in a plan as `{"cmd":"expect","opts":{"url":"dashboard","timeout":3000}}` and `batch`, `chain` and `replay` files check as they go. The first failed `expect` stops the plan and exits `1`; the result names the step, what was expected, what was there, and how long it waited. `--report <path>` on `batch`, `chain`, `replay` or `expect` writes every step's `ok`, `ms` and `actual` to a JSON file. Works on CDP and the bridge.
- `ghax try [<js>] [--css <rules>] [--selector <sel>] [--measure <expr>] [--shot <path>]` mutates the running page, measures a result, and screenshots in one call. Revert = reload.
- `ghax eval <js>` runs in page context and **awaits Promises and async IIFEs automatically** — `(async () => { await fetch(...); return 'ok' })()` resolves before ghax prints the result; no special await syntax or retry needed on the caller's side.
- `ghax shell` is a REPL that keeps the CLI process alive between commands, ~1.8× faster for multi-turn agent sessions.
- `ghax record start / stop` captures commands into a replayable JSON file; `ghax replay <file>` runs them back; `ghax gif <recording>` stitches frames via ffmpeg.
- `ghax shortcut save <name> <file> [--var k=default]...` keeps a recording as a named flow in `~/.ghax/shortcuts/` (`GHAX_SHORTCUTS_DIR` overrides). Write `${k}` in a step's `args`/`opts` strings to make a variable (`$${k}` is a literal). `ghax shortcut run <name> --var k=v [--report p] [--dry-run]` substitutes and runs it exactly like `replay`; a variable with no value exits `1` before anything is sent. Also `shortcut list | show | rm`. Save refuses read-only commands (`text`, `auth.export`, ...) and warns about `@e<n>` refs, which will not survive the next page load: use selectors.

### Orchestrated verbs

- `ghax qa --url <u> [--crawl <root>]` walks URLs and produces a JSON report with screenshots, console errors, and failed requests. Add `--accessibility [--tags ...]` to run the axe-core audit on every page: each page gets `accessibility: {violations: {critical, serious, moderate, minor, unknown}, topRules, incomplete, failed}`, and qa exits 1 when any page has a serious or critical violation.
- `ghax canary <url> --interval 60` tails a deployed URL for regressions.
- `ghax perf` and `ghax profile` for page-level and extension performance.
- `ghax diff-state <before.json> <after.json>` for comparing captured state snapshots.

### Multi-agent isolation

Per-agent state files let multiple agents share the same browser without stepping on each other:

```bash
# Agent A
GHAX_STATE_FILE=/tmp/ghax-a.json ghax attach --port 9222
GHAX_STATE_FILE=/tmp/ghax-a.json ghax new-window https://app-a.com

# Agent B
GHAX_STATE_FILE=/tmp/ghax-b.json ghax attach --port 9222 --takeover   # share it on purpose
GHAX_STATE_FILE=/tmp/ghax-b.json ghax new-window https://app-b.com
```

Same browser process, separate windows and separate daemon state. `new-tab` does the same with a background tab in an existing window instead of a new window. Neither agent sees the other's active-tab pointer.

**Finding a daemon from another directory.** The state file follows the git root of your cwd, so a daemon attached from `~/work/a` used to be invisible from `~/work/b`. Every daemon now registers in `~/.ghax/daemons/<pid>.json` (removed when it exits; entries for dead pids are pruned on read). When your directory has no live daemon and `GHAX_STATE_FILE` is unset, ghax uses the one registered daemon and prints one stderr line naming its cwd and browser. With several running it refuses and lists each with the `GHAX_STATE_FILE=` to set. `ghax attach` never reuses another directory's daemon, and `ghax detach` only stops the one it resolves to.

The same recipe works over the bridge — swap `ghax attach` for `ghax attach --extension`. The daemons auto-pick adjacent bridge ports and the extension multiplexes between them; a tab may only be driven by one agent at a time. See [Real session via the ghax bridge](#real-session-via-the-ghax-bridge-experimental-v05).

---

## Command reference

75 verbs across attach/detach, navigation, snapshot and interact, file uploads, real user gestures, MV3 extension internals, console and network capture, downloads, Core Web Vitals, screenshots, XPath, live injection, batch execution, recording and replay, and orchestrated flows.

```bash
ghax --help           # full surface — authoritative
ghax --help | less    # scroll it
ghax attach --help    # one command's part of it; runs nothing
```

Every verb accepts `--json` for machine-readable output. Exit codes: `0` ok, `1` usage error or failed `expect` (an `expect` that could not run, e.g. bridge disconnect, is `4`), `2` not attached, `4` CDP error, `6` `STALE_REF`, `7` `AMBIGUOUS_TARGET`, `10` build/bootstrap failure. A failure under `--json` also prints `{ok:false, error, code?, retry, hint?, exitCode?}` on stdout.

---

## AI agent integration

Ghax ships a repo-level [`llms.txt`](./llms.txt) that any shell-capable AI agent can follow to install and verify itself.

### One-paste install (any agent)

Drop this into Claude Code, Cursor, Codex, Aider, Continue, or similar:

> Clone `https://github.com/kepptic/ghax` and follow the install steps in its `llms.txt`. Verify with `ghax --version`.

The agent reads `llms.txt`, runs the three build commands, verifies the binary, and reports back.

### Claude Code

One skill ships under [.claude/skills/](./.claude/skills/): `ghax` (full command surface + workflow recipes). Copy it once:

```bash
mkdir -p ~/.claude/skills
cp .claude/skills/ghax.md ~/.claude/skills/
```

They're picked up automatically on phrases like *"snapshot the dashboard"* or *"hot-reload the extension"*.

### Codex, Cursor, Aider, Continue, Windsurf

These agents read a project memory file ([`AGENTS.md`](./AGENTS.md), `.cursorrules`, `CONVENTIONS.md`, or equivalent). Drop the following into your project's memory file:

```markdown
## Browser automation: use ghax

When a task requires a browser, use the `ghax` CLI. Three patterns:

1. Attach: `ghax attach --launch` (fresh instance), `ghax attach --port <n>` (a browser started for this task), or `ghax attach --extension --control-active` (the user's real session via the bridge)
2. Snapshot-then-interact:
   `ghax snapshot -i --json` → `ghax click @e3` → `ghax fill @e5 "..."`
3. One-round-trip batch:
   `ghax batch '[{"cmd":"click","args":["@e7"]}, ...]'`

Every verb takes `--json`. Full surface: `ghax --help`.
```

The agent reads the memory file at session start and knows when to reach for ghax.

---

## Browser compatibility

Chromium-family only: Edge, Chrome, Chromium, Brave, Arc. Firefox and Safari are out of scope (CDP-only).

Chrome 136+ and Edge 150+ silently ignore `--remote-debugging-port` on the default user-data-dir ([Chromium's remote-debugging hardening](https://developer.chrome.com/blog/remote-debugging-port)) — no error, no `DevToolsActivePort` file, nothing listens. There is no policy or flag bypass, and copying the default profile into another directory doesn't carry sessions over (cookies/passwords are encrypted per data dir). Always pass `--user-data-dir=<path>` explicitly (the quickstart above shows this), or use `ghax attach --launch`.

To drive your *real* logged-in session anyway, use the **ghax bridge** (`ghax attach --extension`, see [Real session via the ghax bridge](#real-session-via-the-ghax-bridge-experimental-v05)) — its extension uses `chrome.debugger` inside the profile, which the socket restriction doesn't affect. Any other extension bridge (e.g. Claude-in-Chrome) works on the same principle.

Both browsers set `navigator.webdriver = true` when launched with `--remote-debugging-port`. Add `--disable-blink-features=AutomationControlled` to suppress that bit if a page you're automating treats it as a bot signal. Full notes: [CONTRIBUTING.md → Known browser quirks](./CONTRIBUTING.md#known-browser-quirks).

---

## Architecture

```
ghax CLI (Rust, ~3 MB, ~20 ms cold start)
        │  HTTP to 127.0.0.1:<random>
        ▼
ghax daemon (Node ESM bundle, ~80 KB)
        │  ├─ CDP tab driver — navigation, snapshot, interact
        │  └─ Raw CDP WebSocket pool — service workers, side panels, gestures
        ▼
Chromium-family browser (--remote-debugging-port=9222)
```

The CLI is a thin HTTP client so the binary stays small. The daemon owns every CDP session and auto-shuts after 30 minutes idle. Full notes: [ARCHITECTURE.md](./ARCHITECTURE.md).

---

## Contributing

Issues and PRs welcome. Start with [CONTRIBUTING.md](./CONTRIBUTING.md) — it covers the Rust + Node split, the 95-check live-browser smoke suite, and hard invariants. Coding agents working on the repo should read [AGENTS.md](./AGENTS.md) first.

This project follows the [Contributor Covenant v2.1](./CODE_OF_CONDUCT.md).

---

## License

MIT. See [LICENSE](./LICENSE).

Portions adapted from [gstack](https://github.com/garrytan/gstack) by Garry Tan (also MIT): `buffers.ts`, `config.ts`, and the accessibility-snapshot algorithm in `snapshot.ts`.

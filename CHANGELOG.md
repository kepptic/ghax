# Changelog

All notable changes to ghax are tracked here.

Format inspired by [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Changed

- **rustls 0.23.49.** It still runs on the `ring` provider, which rustls now marks as deprecated because it has no post-quantum key exchange.
- **Rust 1.101.0** builds the CLI, pinned in `rust-toolchain.toml` (was 1.99.1). Building from source needs it; rustup installs it on the first build.

## [0.24.6] - 2026-12-28
### Security

- An upgraded install now gets the `ws` fix below. `ghax attach` updates Playwright, `source-map` and `ws` when the installed copy is older than this version needs. Before, only a new Playwright version did that. If the update fails, attach warns and goes on with what is installed.
- `ws` 8.23.4, which fixes four denial-of-service flaws (GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr, GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525). With `ghax attach --extension`, a program already running on your machine could make the daemon run out of memory through the bridge port, without pairing. The port listens on 127.0.0.1 only.

### Changed

- **npm dependency updates.** Playwright 1.66.1, and exact versions for every package, so a fresh install gets what was tested. Over CDP, `ghax cookies` no longer lists a cookie set for one exact host when the page (or `--url`) is on its subdomain, because the browser does not send it there.
- **Rust dependency updates** in `Cargo.lock`, among them rustls 0.23.47, rustls-webpki 0.103.17, hyper 1.13.1 and reqwest's other TLS and HTTP crates. Versions published less than 7 days earlier were left out.

## [0.24.5] - 2026-12-27
### Fixed

- `ghax ext list` no longer hangs when one extension's service worker never answers. Edge Beta 160 ships such an extension, so the command always hung there. After 3 s that extension is listed with a `note` instead of its version, and the others are listed as usual. `ghax ext sw <id>` on such a worker stops after 10 s and says why.
- Over CDP, one frozen page no longer hangs `ghax tabs`, `ghax tab`, `ghax find` and `ghax status`. Its title and window are left out after 3 s, and `ghax tabs` adds a note naming the row.
- Over CDP, a command no longer runs on another tab when the one ghax drives was closed by you, the page or another agent. It used to move to the browser's first tab without saying so, so a `goto` or `click` could land in your tab. It now stops (exit 4) and asks you to pick a tab with `ghax tab` or open one with `ghax new-tab`.

## [0.24.4] - 2026-12-27
### Changed

- `ghax attach` with no browser named only goes back to a browser this state file launched or named before. Any other running browser is refused (exit 2), with its profile and the `--port` to use; in a terminal you pick from a list. `--takeover` shares a browser you named and no longer picks one. It used to take whatever it found on :9222-9230, which could be another session's signed-in browser while that session was detached.
- An unknown flag is an error (exit 1) on every command, and nothing runs. It used to be ignored, so a mistyped `ghax ship --dryrun` shipped.
- `ghax restart --browser <other>` alone is refused before it detaches (except on an `--ephemeral` browser, which it restarts as before): say which browser, for example with `--port` or `--launch`.

### Fixed

- `ghax restart` goes back to the browser it was on when the one you asked for is refused or fails to start. It used to leave you with no daemon. A daemon on the bridge or on an `--ephemeral` browser still has to be attached again by hand.
- `ghax <command> --help` (or `-h`) prints that command's help and runs nothing. The flag was ignored and the command ran: `ghax attach --help` attached to whatever browser it found, `ghax ship --help` would have committed and pushed. `ghax help <command>` works too, also in `ghax shell`.
- `ghax batch --no-auto-snapshot`, `ghax chain --no-stop-on-error` and `ghax gif --keep-frames` work. They were documented and ignored.

## [0.24.3] - 2026-12-27
### Fixed

- `ghax attach --extension --timeout <ms>` works. The flag was accepted and ignored: attach always gave up after 60 s, which is still the default.
- The bridge survives a busy Mac better. The daemon cuts a silent connection after 60 s instead of 25 s, and time the daemon itself was paused does not count. A page command that times out while the browser is silent is treated like a dropped connection: reads run again, a click reports that its outcome is unknown.
- A tab id keeps its browser prefix when the bridge reconnects. The prefix could change (`edge-3f2a1b:42` to `edge-work:42`) once the profile name was known, and `ghax close-tab` then refused the agent's own tab with "was not opened by this daemon". A second profile with the same name can no longer take over the prefix of a browser that is away.
- The first command after a reconnect is no longer refused while the extension is still taking up its role, and a command whose connection ended while it waited is dropped, not run on the next one.
- A page that does not answer no longer holds up every other command while the extension attaches to it.
- `ghax close-tab` keeps other agents off the tab until it is gone, and says so when the page's "Leave site?" question keeps it open.
- The bridge extension waits up to 20 s for the native host, up from 1.5 s. On a busy Mac it gave up too early and dropped the channel that keeps it running.
- `new-tab` and `new-window` over the bridge wait up to 30 s, up from 10 s. The first page after a cold start needs a new browser process.

Reload the bridge extension after updating (`ghax bridge reload`). On a Mac that is often overloaded, also start the browser with `--disable-renderer-backgrounding`, see [extension/README.md](extension/README.md).

## [0.24.2] - 2026-12-22
### Changed

- The Apple Silicon download is built on GitHub's Intel Macs. The Apple Silicon ones ran out of machines and v0.24.1 was never published; everything listed under 0.24.1 ships here.

## [0.24.1] - 2026-12-22
### Changed

- CI no longer waits for GitHub's macOS runners. `npm run mac-gate` builds and checks both Mac binaries on our own machines and records the pass; CI on main requires it before a release is cut.

### Fixed

- `ghax attach` waits up to 45 s for its daemon instead of 15 s, so it still attaches to a slow browser on a loaded machine. A daemon that never becomes healthy is stopped; it used to stay behind, where it could take over the state file of a later attach.
- `ghax attach` reports a daemon that dies during startup at once, with its error. It used to wait out the whole timeout first.

## [0.24.0] - 2026-12-22
### Added

- `ghax attach --launch --browser edge-beta [--data-dir <dir>]` (macOS) runs Microsoft Edge Beta on a profile that is kept, for sign-ins that must outlive `ghax detach`. Default profile: `~/.ghax/edge-beta-profile`. Same signature and architecture checks as `--ephemeral`.

### Fixed

- `ghax detach` closes its `--ephemeral` browser and deletes the profile even after the daemon has exited by itself (30 idle minutes). It used to say "not attached" and leave the browser open, still signed in.
- `ghax attach --ephemeral <label>` on a state file that already drives another label or browser is refused (exit 2). It used to print "already attached", exit 0 and keep driving the first account.
- A daemon that fails to start during `ghax restart`, or while reattaching to an open label, no longer deletes that browser's profile. Only a browser launched by the failing call is cleaned up.
- `ghax ephemeral close <label>` no longer risks closing another label left open on the same state file.
- An `--ephemeral` browser shared with `--takeover` is handed to the remaining daemon when one detaches, so the last detach still closes it.
- `ghax restart` with no target flags goes back to the same browser by port instead of scanning, and refuses before it detaches when it can't (browser gone, or a bridge daemon without `--extension`).
- `--data-dir` inside `~/.ghax/ephemeral` is refused, since profiles there get deleted.
- `--ephemeral` refuses an Edge Beta with no native build for this Mac, such as an Intel-only one on Apple silicon.

## [0.23.0] - 2026-12-21
### Added

- CLI: `ghax attach --ephemeral [<label>]` launches a throwaway Microsoft Edge Beta on a fresh profile in `~/.ghax/ephemeral/<label>-<random>` (0700). Tabs of one label share cookies; labels are isolated; an open label is reused. `ghax detach` closes it and deletes the folder. `ghax ephemeral list` and `ghax ephemeral close <label>` manage them, and folders whose browser exited are swept. macOS only; refuses a binary that isn't Microsoft-signed Edge Beta, so throwaway windows never take link handling from the default browser. Live checks: `test/ephemeral-smoke.sh`.

## [0.22.0] - 2026-12-14
### Added

- `ghax fetch <url> --query '<words>' [--query ...] [--top N] [--full]`: load a page in its own background tab (your logins apply), close it, and print only the heading sections that match each query, ranked with BM25 (top 3, at most 800 B each, with heading path, size and a total-size footer). The tab the daemon was driving stays the active one. Works on CDP and over the bridge. Meant to keep whole pages out of an agent's context: a 10.8 KB doc page came back as 2.7 KB holding both answers.

## [0.21.3] - 2026-12-12
### Fixed

- `ghax detach` only sends SIGTERM to the state file's pid after checking, with `ps`, that it is still `node … ghax-daemon.mjs`. A pid left behind by a crash or reboot can be reused by any app, and detach used to signal it blind.

## [0.21.2] - 2026-12-12
### Fixed

- Bridge popup: the connection list no longer rebuilds on every 1 s status poll, which wiped any text you were selecting (the tab id, for one). It redraws only when a connection changes, and waits while a selection sits in the list. The tab id has a Copy button.

### Security

- CLI: `serde_json` 1.0.157 and `serde` 1.0.230, clearing three `serde_json` advisories (stack overflow on deep input, RawValue validation skip, non-UTF-8 error text) and the yanked `serde` 1.0.229.

## [0.21.1] - 2026-12-05
### Fixed

- `BRIDGE_NO_CANDIDATE` (profile has no window) now prints the exact command that opens a window in that profile. `open -a <browser> --args --profile-directory=...` ignores the profile when the browser is already running, so agents following the old hint opened a window in the wrong profile and waited.

## [0.21.0] - 2026-12-03
### Added

- **Bridge over Chrome native messaging.** The extension now finds daemons through a native host, `com.kepptic.ghax` (`dist/ghax-native-host.mjs`), instead of dialling 9223-9262: one `chrome.runtime.connectNative` channel, over which the host lists the bridge daemons in the daemon registry (`~/.ghax/daemons`) and relays each daemon's WebSocket frames, split under Chrome's 1 MiB message cap. The daemon-side protocol (hello, pairing, dispositions) is unchanged, and daemons still bind in 9223-9262, so an extension that still scans keeps finding them. Before relaying the extension's hello the host checks the listener is the registered daemon: it answers a random challenge with an HMAC over a per-daemon nonce kept in its 0600 registry entry, so a process that took a dead daemon's port never sees the pairing token. Frames are split by encoded UTF-8 size. `npm run install-link` and `install-release.sh` write the launcher and the host manifests for Chrome, Edge and Chromium (macOS and Linux), allowing the extension id of the dir they install (`--extension-dir`) plus any ghax bridge found in browser profiles. `ghax-native-host.mjs --uninstall` removes them. `ghax version --full` warns when the launcher's node binary is gone. The registry dir is refused if it is a symlink or another user's, and tightened to 0700. The extension gains the `nativeMessaging` permission: reload it after updating.
- `ghax version --full` and `ghax bridge instances` show the transport (`via native` / `via scan`); `hello` carries `transport`.

### Changed

- The 9223-9262 port scan stays as the fallback when `connectNative` fails (host not installed, Windows) and will be removed in a later release.

## [0.20.3] - 2026-12-03
### Fixed

- The bridge now uses ports 9223-9262 (was 9223-9232). Scratch browsers from older ghax versions can sit on the old ten ports and stay open; daemons now find a free port above them, and the extension dials the whole range, so the real browser stays reachable. Reload the extension after updating. `--launch` auto-pick skips the whole new range.

_No changes yet._

## [0.20.2] - 2026-12-03
### Fixed

- `ghax attach --launch` no longer auto-picks a CDP port in 9223-9232. Scratch browsers parked there held every bridge port, so `ghax attach --extension` failed with "no free port" and nobody could reach the real browser. Auto-pick now jumps from 9222 to 9233 and up. An explicit `--port` is still honored.

## [0.20.1] - 2026-12-03
### Fixed
- `ghax attach --extension --browser <name>` and `ghax bridge use <name>` resolve a profile name against the browser profiles that have the bridge installed (what `ghax bridge profiles` lists) before looking at connected browsers. A name that matches several installed profiles (Edge `KEPPTIC` and Chrome `Kepptic`) is refused with `BRIDGE_AMBIGUOUS` at once, listing `edge:KEPPTIC | chrome:Kepptic`, even when only one of them has connected yet; before, the pick depended on which extension woke first. A name that matches one installed profile binds only that browser and profile once it connects, never another connected browser whose label happens to match; until then the selection reports `installed profile <brand:name (dir)> ... has not connected`. Profiles are read on macOS only; elsewhere selection works as before.
- Installed-profile resolution fails closed. A connected browser counts as an installed profile only when its own profile lookup pins it to the same User Data root and profile dir, never by display name. If a `Local State`, `Preferences` or extension `manifest.json` exists but can't be read, a bare name is refused with `BRIDGE_PROFILES_INCOMPLETE` ("can't verify <name> is unique", naming the file) and so is `brand:name` for that brand. An instance alias or id prefix that equals an installed profile name no longer bypasses the installed rule (`bridge use`, `tabs --browser`). The inventory is re-read at every decision (about 0.3 ms), and a bound browser that reconnects after a second match appeared is unbound and reported as ambiguous. `ghax attach` prints the daemon's reason, including peers whose profile lookup failed, instead of `0 browsers match (none)`.

## [0.20.0] - 2026-12-03
### Added
- `ghax attach --extension --browser <X>` and `ghax bridge use <X>` match a connected browser by its Chrome/Edge profile name (as listed by `ghax bridge profiles`), case-insensitive and exact. A popup label is an additional alias: a browser matches by its label or by its profile name. `brand:name` checks the browser's real brand first (a Chrome profile labelled `edge:Ops` is never matched by `edge:Ops`). Names match in full, not truncated. When several browsers match, the attach is refused as before and the error lists a `--browser` form that picks each one, or says `no unique selector: set a popup label in one browser`; every listed form is checked to resolve to that browser alone. While a browser's profile lookup is still running and it could be the one named, selection waits (bounded) and then refuses with `profile lookup pending ... retry`. `bridge use` with an unknown name fails with `BRIDGE_NO_CANDIDATE`.

## [0.19.0] - 2026-12-03
### Added
- `ghax qa --accessibility [--tags ...]` runs the accessibility audit on every crawled page. Each page in the report gets `accessibility: {violations: {critical, serious, moderate, minor, unknown}, topRules, incomplete, failed}`. With the flag set, qa exits 1 when any page has a serious or critical violation (navigation or audit errors still exit 4); a bad `--tags` value stops the run with a usage error (exit 2). Each page also lists `skippedFrames`, the stderr line shows "N frames not audited", and a page whose audit errors gets zeroed `violations` keys plus `error` and is not counted in `urlsOk`.
- `ghax accessibility` works over the extension bridge. It injects the vendored axe-core in 128 KB `Runtime.evaluate` chunks into the top frame and every same-process iframe, runs it from the top frame, and lists cross-origin (out-of-process) iframes in `skippedFrames` with reason `bridge: iframes not audited`. Same guarantees as on CDP: the page's own `window.axe` is saved and restored, `--tags` is validated, and a navigation or frame attach/detach during the audit exits 4. `--url` navigates like `goto`.

### Fixed
- Bridge: a Runtime re-announce (stale context self-heal, accessibility) no longer records V8's replayed console and exception events a second time, which doubled `console` entries and `qa` consoleErrors.
- Bridge accessibility: iframes inside open shadow roots are counted when reconciling cross-origin frames, and an unreconcilable count adds a "frame count mismatch" entry to `skippedFrames`. `--url` marks the call delivered like `goto`.
- `ghax a11y` sends the RPC name as typed, so a new CLI keeps working against a 0.18.0 daemon. README: `qa` works over the bridge.

### Changed
- `ghax a11y` is now `ghax accessibility`; `a11y` stays as an alias. Error messages say `accessibility:` (e.g. "page changed during accessibility audit").

## [0.18.0] - 2026-12-03
### Added
- `ghax a11y [--tags wcag2a,wcag2aa,wcag21a,wcag21aa,wcag22aa] [--url u] [--json]` runs axe-core (vendored, unmodified v4.14.1, MPL-2.0, under `vendor/axe-core/`) in the active page and returns slim `violations` / `incomplete` lists with counts. Exits 1 only when a violation is serious or critical; `incomplete` never fails. Always injects the vendored axe (a page's own `window.axe` is saved and restored, never trusted), into every frame, so same-origin iframes are audited; unreachable frames are listed in `skippedFrames`; output carries `axeVersion` and `ruleCount`; each `--tags` value is checked on its own and any unknown one is a usage error (exit 2); a navigation, frame attach or detach during the audit fails it with exit 4 ("page changed during a11y audit") instead of reporting a false clean; the page's `window.axe` is restored even on errors. CDP only, not available over the bridge. Follow-up: `qa --a11y`.

## [0.17.7] - 2026-12-03
### Fixed
- Bump `ws` to 8.23.1 for GHSA-37g9-w4hg-h9qr (memory exhaustion via unbounded pong replies). `npm audit` in CI was failing on it.
- Bump `url` to 2.5.9 (stack overflow in `Url::origin()` on nested `blob:` URLs) and `pin-project-lite` to 0.2.19 (0.2.17 was yanked). cargo-deny was failing on both.

## [0.17.6] - 2026-11-16
### Added
- `ghax bridge profiles [--ext-path <dir>] [--json]` lists every Chrome/Edge/Brave profile that has the ghax bridge extension installed (unpacked), whether or not a window is open. Reads `Local State` and each profile's `Preferences`; no daemon needed. macOS only, empty elsewhere.

### Fixed
- `npm run sync-local` now updates the extension in profiles with no open window. It finds them with `bridge profiles`, opens a background `about:blank` window (`open -g`) in each one that did not connect, waits up to 30 s for its hello, reloads it if stale, and lists every discovered profile in the version table. A profile that never connects is marked NOT REACHED and exits 2. It never closes windows: the one it opened is reported. Edge "Profile 3" used to stay on the old version.

## [0.17.5] - 2026-11-16
### Fixed

- **`attach` no longer takes over another session's browser (TASK-021).**
  `attach --launch --data-dir X` with no `--port` used to reuse whatever
  was already on :9222, so one agent drove another's scratch browser and its
  sign-ins. Now `--launch` always starts a new browser on the first port
  nothing is bound to (9222 up, skipping bridge daemons too), and
  `--launch --port <busy>` exits 2 instead of reusing. Plain `attach` exits 2
  when another live ghax daemon already drives that browser, or when its
  `--user-data-dir` differs from the `--data-dir` you asked for; the error
  names the owner and the fix. `--takeover` overrides both. Every attach
  prints `profile: <dir> (cdp :<port>)` on stderr, and `attach --json`
  returns `{pid, port, browser, cdpPort, userDataDir}`. A launch into a
  profile another browser already has open (live `SingletonLock`) now fails
  at once naming that pid instead of timing out after 10 s, and a launch
  whose port was won by a concurrent launch is rejected.

## [0.17.4] - 2026-11-10
### Added

- `ghax hit x,y`: `elementFromPoint` at viewport CSS px (tag, id, class, text, rect).
- `drag --hold <ms>` pauses after the press and before the drop so back-to-back drags stop losing drops. The drag result now includes `hitStart` and `hitEnd` (what is under each end).
- `screenshot --json` returns `origin` and `cssPerPx` next to the measured `scale`.

### Fixed

- `screenshot --scale` gives image px = CSS px x scale. The browser rounds `clip.scale` (measured: dpr 2.5, `--scale 0.6` came back at 0.749x); when the corrected recapture still misses, ghax captures at natural size and downsizes exactly.
- Skill docs: drag/gesture coordinates are viewport CSS px.

## [0.17.3] - 2026-11-10
### Fixed

- Bridge: when chrome.debugger lets go of the tab mid-command (a long `eval` came back `BRIDGE_OUTCOME_UNKNOWN` with no socket drop), the daemon log now says so: method, elapsed time, tab and the `onDetach` reason. Before, the log held only the rpc failure.
- Bridge: the extension tells the daemon when it re-attaches chrome.debugger to the same tab on the next command. That path used to re-attach silently, so the new debugger session ran with Page, Runtime, Network and focus emulation off and with stale execution-context pins. The daemon now re-enables them and drops the old contexts. Reload the bridge extension to get this.
- Bridge: a command that times out says the page may still have run it. An `eval` that fires a PATCH lands even when its reply never comes back.
- Each daemon writes its own log: `<state file name>-daemon.log` next to the state file. `GHAX_STATE_FILE=/tmp/ghax-a.json` logs to `/tmp/ghax-a-daemon.log` instead of every agent sharing `/tmp/ghax-daemon.log`. The default `.ghax/ghax-daemon.log` is unchanged. Every line now carries the daemon's pid and bridge port.

## [0.17.2] - 2026-11-10
### Fixed

- Release builds for Apple Silicon run on `macos-15`. The `macos-14` job kept getting cancelled before it started, which blocked v0.16.1, v0.16.2 and v0.17.1 from publishing. This release also carries the v0.17.1 fix: `ghax attach --extension` restores a missing `extension/build-info.js`.

## [0.17.1] - 2026-11-09
### Fixed

- `ghax attach --extension` writes the `extension/build-info.js` stub when it is missing and tells you to reload. Without that file the bridge service worker never starts, so the extension looks enabled but never connects (seen after pulling across v0.16.2, which untracked the file).

## [0.17.0] - 2026-11-02
### Changed (breaking)
- **Refs are scoped to a document, and a stale or ambiguous target fails
  closed with its own code.** Ideas borrowed from vercel-labs/agent-desktop.
  Every snapshot now reports a `scope` (`s3`, one per document, never
  reused) and every verb takes a qualified ref `@s3:e8` as well as a bare
  `@e8`, which means "the current scope". A ref from another tab, another
  document, or a scope that does not match is refused before anything is
  sent, as `STALE_REF` (exit 6); so is a ref whose element is gone. The old
  `BRIDGE_REF_STALE` code and the "not found in the latest snapshot" wording
  are gone. A selector or ref that matches more than one element is
  `AMBIGUOUS_TARGET` (exit 7) on both transports: the bridge used to act on
  the first `querySelector` match, CDP left it to Playwright's strict mode.
- **Every daemon error carries `retry: "safe" | "unsafe" | "unknown"`.**
  `safe` only when the action provably never reached the page (the target
  failed to resolve, bad arguments, or a read). Once a click/fill target
  resolved, a failure is `unsafe`: it may have landed. With `--json` the CLI
  now also prints `{ok:false, error, code?, retry, hint?, exitCode?}` on
  stdout (the human message stays on stderr), and prints `code: X (retry: Y)`
  on stderr for typed errors. `batch` and `chain` stop on an `unsafe` step
  even with `stopOnError` off, `batch` step results carry `code`/`retry`/
  `exitCode`, and `batch` exits 6/7 when a step failed that way.
  `batch --stopOnError=false` from the CLI now actually turns it off (the
  daemon only accepted a boolean).
  Coordinate gestures (`gesture click/dblclick/tripleclick/rightclick`, and
  `drag`) are marked delivered like `click`, so a failure after the mouse
  events went out is `unsafe`, not `unknown`. `chain` keeps a step's
  `STALE_REF` / `AMBIGUOUS_TARGET` exit code (6/7) instead of a flat 4.

## [0.16.2] - 2026-11-01
### Fixed
- `npm run sync-local` now reloads the bridge extension in EVERY connected browser. With Chrome and Edge both running it, `attach --extension` reports `BRIDGE_AMBIGUOUS`, which used to skip the reload; the script now attaches on its private state file, walks `bridge instances`, and runs `bridge use` + `bridge reload` per instance. It reports each result, prints the manual `edge://extensions` step for a pre-reload extension that doesn't ack, and runs every ghax call under `timeout`.
- `extension/build-info.js` is no longer tracked, so `npm run build` leaves the tree clean and no `git update-index --skip-worktree` is needed. That flag made `git rebase`/`checkout` abort with "commit your changes" while `git status` looked clean. `npm install` (postinstall, `scripts/ensure-ext-build-info.mjs`) writes a null stub if the file is missing, so a fresh clone still loads unpacked; the build overwrites it with real provenance. If you hit the old problem, run `git update-index --no-skip-worktree extension/build-info.js` once before pulling this.

## [0.16.1] - 2026-11-01
### Fixed
- Bridge extension provenance is now baked in when the service worker script loads (`extension/build-info.js`, statically imported) instead of fetched from disk at runtime. A worker that was never reloaded used to run old code while reporting the new on-disk version, so `ghax version --full` showed no mismatch (seen live: v0.16.0 extension replying `unknown control action: new-tab`). `extension/build-info.json` is gone.

## [0.16.0] - 2026-10-29
### Added
- **`ghax close-tab ['#n' | id] [--force]`.** Agents could open tabs but not
  close them (`window.close()` is ignored for tabs a script did not open). With
  no argument it closes the daemon's own tab; with one it takes the same id
  forms as `ghax tab`. It closes only tabs this daemon opened with
  `new-tab`/`new-window` unless `--force`, refuses a tab another agent controls
  (naming its bridge port), and leaves no active tab: it prints
  `{closed, active: null}` and the next verb errors "no active tab" instead of
  driving another tab. Over the bridge the extension detaches its debugger and
  calls `chrome.tabs.remove` (new `close-tab` control action; reload the
  extension with `ghax bridge reload`). Over CDP it calls `page.close()`.

## [0.15.0] - 2026-10-26
### Added
- **Type-aware lint.** `npm run lint` runs Oxlint with type information
  (`oxlint` 1.87.0 and `oxlint-tsgolint` 7.0.2003, pinned) over `src/`, `test/`
  and `scripts/`, with the correctness category on and
  `no-floating-promises`, `no-misused-promises` and `await-thenable` as errors.
  It runs in `scripts/check.sh` and in the CI typecheck job. The daemon's HTTP
  handler and its shutdown paths (idle timer, SIGINT, SIGTERM, `/shutdown`) now
  catch and log a rejection instead of leaving it to the global
  `unhandledRejection` hook; a failing request gets a 500 instead of a hung
  socket.

### Docs
- README, CONTRIBUTING, CLAUDE.md, AGENTS.md, SECURITY.md, ARCHITECTURE.md,
  llms.txt, docs/BENCHMARK.md, TODOS.md and the ghax skill now say Node 24+, npm,
  Oxlint, the pinned Rust toolchain (no MSRV) and the fmt and clippy gates. No
  Bun commands remain outside history.

### Changed
- **Release builds use cargo-dist 0.33, and archives carry build attestations.**
  `release.yml` is regenerated from cargo-dist 0.33.0 (was 0.31.0) with the
  hand edits re-applied. Each per-platform archive now gets a signed GitHub
  build-provenance attestation; check a download with
  `gh attestation verify ghax-<target>.tar.xz --repo kepptic/ghax`. Every
  release job installs the pinned Rust toolchain explicitly, and every action in
  `release.yml` is pinned to a commit SHA. Targets, archive contents and the
  install path are unchanged.
- **Rust edition 2024 with a pinned toolchain.** `rust-toolchain.toml` pins
  stable 1.99.1 (rustfmt and clippy included), `rust-version` is gone, and the
  workspace uses resolver 3. Building from source needs that toolchain; rustup
  installs it on the first `cargo` run in the repo. `atty` is replaced by
  `std::io::IsTerminal` (so the device picker now prompts on Windows terminals
  too), `extern` blocks are `unsafe extern`, and `ghax attach --name` reaches the
  daemon through `Command::env` instead of a process-wide `set_var`. The code is
  formatted once with `cargo fmt` (edition 2024 style; the old `rustfmt.toml` is
  gone, its `max_width = 100` is the default); `.git-blame-ignore-revs` skips
  that commit. CI now runs `cargo fmt --all --check` and
  `cargo clippy -p ghax --all-targets -- -D warnings`.
- Breaking: the bridge extension requires Chrome/Edge 120+ (`minimum_chrome_version`).
  The 0.5-minute `chrome.alarms` keepalive needs 120, `chrome.storage.session`
  needs 102, and `chrome.scripting` needs 88. Older browsers refuse to load it.
- **Bun is no longer used.** `ghax ship` runs `npm run typecheck` and
  `npm run build` (`npm.cmd` on Windows), `scripts/check.sh` runs through npm,
  and the error hints in `ghax attach`, `bin/ghax` and `install-link.sh` name
  npm commands. CI installs with `npm ci` and runs on Node 24 and 26, with
  checkout v6, setup-node v6, cache v5 and upload-artifact v6.
- **Breaking: the daemon requires Node 24+.** `engines.node` is `>=24`; Node 20
  and 22 are no longer supported. `@types/node` is `^24` to match the floor.
- **TypeScript 7 (the native compiler) and a modern tsconfig.** `tsc --noEmit`
  now runs the TS 7 compiler. `moduleResolution` is `bundler` (TS 7 rejects
  `node10`) and `verbatimModuleSyntax` is on; the unused
  `allowImportingTsExtensions`, `esModuleInterop` and
  `allowSyntheticDefaultImports` options are gone.
- **Dependency bumps.** playwright 1.64.1 (still an exact pin), esbuild 0.28.2,
  tsx 4.23, ws 8.22, source-map 0.8.0, @types/ws 8.18.2. The bootstrap script's
  fallback versions match. `source-map` 0.8 keeps the `SourceMapConsumer` API
  `src/source-maps.ts` uses, so no code change was needed there.
- **Rust crates moved to their current majors.** reqwest 0.12 to 0.13,
  rustyline 15 to 18 (18.0.1 is the newest release), sha2 0.10 to 0.11 and
  getrandom 0.2 to 0.4 (`getrandom::fill`), plus a `cargo update` for the rest.
  TLS is rustls with the **ring** provider: reqwest 0.13 defaults to aws-lc-rs,
  so ghax takes `rustls-no-provider` and passes reqwest a finished ring
  `ClientConfig` from `http.rs` (every HTTP client is built there now).
  `aws-lc-rs` and `openssl-sys` are not in `Cargo.lock`, so the cross-compile
  targets don't need aws-lc's cmake/NASM toolchain.
- **TLS roots and proxies are unchanged from 0.12.** TLS uses the bundled
  Mozilla roots (`webpki-roots`) as before, so a host with no OS CA store still
  works (reqwest 0.13's default platform verifier fails `Client::build()` there).
  Proxies come from `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` only (no
  `system-proxy`), and daemon and CDP calls on 127.0.0.1 never use a proxy.
- **Clippy is clean and enforced.** All warnings are fixed (mostly `if` chains
  collapsed into let-chains, `build_daemon_cmd_bridge` takes an options struct),
  and the CI lint job runs clippy with `-D warnings`. The shortcuts test that
  sets `GHAX_SHORTCUTS_DIR` now takes the same env lock as the `state` tests.
- **Supply-chain checks in CI.** A `cargo-deny` job checks advisories, bans,
  licenses and sources against the new `deny.toml` (permissive licenses only,
  no OpenSSL or aws-lc, crates.io only). Every action in `ci.yml` and
  `auto-release.yml` is pinned to a commit SHA with a version comment, and
  Dependabot opens one monthly PR for GitHub Actions only (none for npm or
  cargo). The CI typecheck job also runs `npm audit --omit=dev
  --audit-level=high`.

## [0.14.0] - 2026-10-25
### Added
- **`screenshot --region x0,y0,x1,y1 [--scale 0.1..4]`.** Capture a rectangle
  of the viewport in CSS pixels. `--region` alone is a 2x zoom; `--scale`
  overrides it (0.1 to 1 without `--region`, shrinking the whole viewport).
  `--json` reports `{path, scale, scaleY?, region, viewport, image, note}` so a
  coordinate in the image maps back to a click as `x = x0 + px/scale`. `scale`
  is measured from the image (`image.width / region width`), because the browser
  rounds a small region to whole pixels (7x7 at 0.5 is 3x3, so `scale` is 0.43);
  `scaleY` appears only when the height ratio differs. Works on
  both transports through one `Page.captureScreenshot {clip}` path that adds
  the scroll offset and divides the scale by devicePixelRatio. Refused with
  `--full-page` or an `@ref`, and for a region outside the viewport.
- **`window size [<WxH>] [--window <id>]`.** Read or set the browser window's
  outer size (not emulation, unlike `viewport`). Bridge: new `window-bounds`
  control action using `chrome.windows.update` (no new permission). CDP:
  `Browser.setWindowBounds`. Reports `{windowId, width, height, left, top,
  state, transport, viewport, note?}` with the page's `innerWidth`/`innerHeight`
  read after the resize settles. A maximized, minimized or fullscreen window is
  restored first, then sized. With `--window <id>`, `viewport` is read from a
  tab in that window, or is `null` with a `note` (the bridge can only read the
  controlled tab); it is never another window's numbers. A headless browser does not apply bounds. **Reload the
  bridge extension (`ghax bridge reload`) to get the new action**; an older
  one says so.
### Fixed
- Gestures on CDP read the viewport from `innerWidth`/`innerHeight` instead of
  `page.viewportSize()`, which is null (so a 1280x720 guess) after a real window
  resize.

## [0.13.0] - 2026-10-25
### Added
- **`ghax find-el "<description>"`.** Finds an element from a plain
  description ("save button", "second delete link", "email field") and
  prints the best matches as `@e12  87  button "Save changes"  (name, role)`.
  It scores the existing `snapshot` output: name (exact, phrase, token
  coverage, fuzzy), role hint, placeholder, disabled/checked/selected/expanded
  state, ordinals, the node's text, ancestor names and the label next to a
  field. Deterministic, no model call, one `snapshot` call underneath (no new
  ariaSnapshot site), so it works the same on CDP and the bridge and its refs
  are clickable at once. Options: `--top N` (5), `--min-score N` (20),
  `--interactive-only`, `--json`. An empty result exits 4 with a hint.
  `--rerank-cmd <cmd>` sends the top 20 candidates to your command as
  `{query, candidates}` on stdin and takes back a reordered `[{ref, score}]`;
  that CLI-side hook is the only place a model can be involved. The command
  gets `--rerank-timeout <secs>` (default 60) for the write and the output,
  then it is killed and `find-el` exits with an error naming it; `--top` above
  20 returns the rest behind the reranked 20. Cursor-interactive text in the
  CDP `snapshot` is now JSON-quoted like the bridge's, so a label with quotes
  or a line break keeps its `@c` ref findable.
- **`ghax shortcut`: saved, parameterised flows.** `shortcut save <name> <file>
  [--var k=default]... [--desc <text>] [--force]` stores a recording (or a steps array) as
  `~/.ghax/shortcuts/<name>.json` (directory 0700, file 0600; override the
  directory with `GHAX_SHORTCUTS_DIR`). `${k}` in a string inside a step's
  `args` or `opts` becomes a variable, including inside a `batch`; `$${k}` is a
  literal `${k}`; `cmd` is never substituted. `shortcut list | show | rm`, and
  `shortcut run <name> [--var k=v]... [--report <path>] [--dry-run]`, which runs
  through the same loop as `replay` (first failure stops it, a failed `expect`
  exits 1, `--report` works). A variable with no value, or an unknown `--var`,
  exits 1 before any command is sent. Save drops a recording's `at` stamps,
  refuses the commands `record` never stores (`auth.export`, `text`, ...), and
  warns about `@e<n>` refs, which do not survive a navigation. Names match
  `^[a-z0-9][a-z0-9._-]{0,63}$`. CLI only; no daemon change.
  `shortcut save` refuses a name that already exists (exit 1, names the file);
  `--force` replaces it and prints `replaced shortcut <name> (was N steps)`.
  The write goes through an exclusively created, uniquely named temp file
  (a planted symlink is never followed), is forced to 0600, and the default
  `~/.ghax/shortcuts` is forced to 0700 even if it already existed;
  chmod errors are reported, not ignored.

## [0.12.0] - 2026-10-25
### Added
- **`ghax hover <@ref|selector|x,y>`** and **`ghax gesture hover <x,y>`**.
  One `mouseMoved` at the target's guarded click point and no button after
  it, so a CSS `:hover` menu stays open for the next `snapshot` or
  `screenshot`. Refuses a covered or disabled target like `click` does
  (`--force` skips that). Returns `{ok, x, y}`.
- **`ghax drag <from> <to> [--steps 10] [--mode auto|mouse|html5|synthetic]`.**
  Both ends take an `@ref`, a selector or `x,y`. Playwright's drag
  algorithm in raw CDP, so the bridge gets it too: with
  `Input.setInterceptDrags` on, a page that starts an HTML5 drag is
  finished with `dragEnter`/`dragOver`/`drop` carrying the drag data;
  otherwise it's a plain press, N moves, release (sliders, canvas,
  mouse-event sortables). `--mode html5` fails when no drag started,
  `--mode mouse` never intercepts, `--mode synthetic` dispatches
  `DragEvent`s in the page with one shared `DataTransfer`. Returns
  `{ok, from, to, mode, html5}`. Both ends are scrolled to before the
  press, so the press point is never stale; an end outside the viewport,
  or a pair that cannot share one, fails with a clear error instead of
  dragging blind. A failure after the press releases the button (or sends
  `dragCancel` for an intercepted drag). `--force` can sit anywhere in the
  arguments (`drag '#src' --force '#dst'`).
- **`click --button left|right|middle --count 1|2|3`**, plus
  **`gesture rightclick <x,y>`** and **`gesture tripleclick <x,y>`**.
  `--count 3` selects a paragraph; `--button right` fires `contextmenu`.
  On CDP these go to Playwright's `click({button, clickCount})`; over the
  bridge to raw mouse events.

### Changed
- `gesture click`, `gesture dblclick` and the bridge `click` now share one
  `clickAt` in the new `src/input.ts` (same events as before, plus the
  `buttons` mask CDP expects on press). Bridge gestures now run on the
  verb's pinned peer, like every other bridge verb, instead of whichever
  browser is active when each event is sent.

## [0.11.1] - 2026-10-25
### Fixed
- **Bridge: tabs holding another extension's frame are now drivable.**
  Chromium refuses `chrome.debugger.attach` on any tab with a
  `chrome-extension://` frame from a different extension ("Cannot access a
  chrome-extension:// URL of different extension"), which made authenticated
  Autotask unusable with Hudu Assist installed. On that error the bridge now
  removes those iframes from every frame of the tab, including closed shadow
  roots, and retries the attach (up to 4 times, 75 ms apart and growing). It
  only does this for a tab the asking agent owns, and logs the extension ids
  it removed in the bridge service-worker console. Set
  `chrome.storage.local` `ghaxStripExtensionFrames` to `false` to turn it off.
  The extension now asks for the `scripting` permission: reload it in
  `edge://extensions` / `chrome://extensions` after updating.

## [0.11.0] - 2026-10-20
### Added
- **`ghax new-tab [url] [--window <windowId>]`.** Opens an inactive tab in an
  existing window and makes it this daemon's tab, without raising the window or
  changing the tab you are looking at. Returns the same shape as `new-window`.
  `--window` takes a `windowId` from `ghax tabs --json` and is bridge-only;
  over CDP the tab opens in the last active window.

### Changed
- **Breaking: `active` in `ghax tabs` now means the window's foreground tab.**
  It used to mean "the tab this daemon drives". Every window of every listed
  browser has one `active` row, whichever daemon drives it, and a background
  tab you drive with `new-tab` is not `active`. Needs an extension that sends
  `windowActive` (run `ghax bridge reload`); an older extension's rows show no
  `active` at all. Scripts that read `active` to find their own tab should read
  `controlledBy.self` instead.
- **Breaking: `controlledBy` in `ghax tabs --json` is an object, not a port.**
  It is `{port, pid, name, cwd, self}`, or `null` for a free tab. The text form
  prints `you`, the agent name, `<cwd>/<pid>`, or `:<port>` as a last resort.
  `ghax attach --name <agent>` (same as `GHAX_AGENT`) sets the name.
- **Profile names come from the browser.** With no "Profile name" in the
  extension popup, the daemon finds the profile whose extension storage holds
  this install's id and reads its display name from `Local State` (only
  `.name`; exactly one profile dir must match, else no name). A popup label
  always wins. `GHAX_BROWSER_PROFILE_ROOTS` overrides the User Data roots; an
  empty value turns the lookup off. The scan runs only when the hello carries
  the extension's own id, reads only regular files (a symlink or FIFO is
  skipped), caps every read at 8 MB, and runs off the hello path: the browser
  binds at once and the name lands when the scan does. Hits are cached for the
  daemon's life, misses for 60 s, 64 entries at most.
- **`ghax tabs` text layout:** `#3  edge-dag-tech:42  "Title"  Edge · DAG Tech
  · win 2  active  controlledBy=<owner>`. `--json` rows gain `window` (the
  browser's windows numbered 1..n).
- **`ghax tabs` covers parked browsers** and prints a "no open windows" note for
  a browser with none. A daemon borrowed from another directory (the
  "no daemon here" fallback) is read-only: `network --har` and
  `--source-maps` are refused too, the daemon enforces the same list, and a
  borrowed `tabs` no longer replaces the owner's listing that `tab '#n'`
  resolves against.
- **`ghax tab` no longer takes focus.** Switching tabs used to activate the tab
  and focus its window (bridge) or `bringToFront` it (CDP). It now drives the
  tab in the background. Pass `--focus` for the old behaviour. `--quiet` is
  still accepted and does nothing. The daemon still sends `quiet` to the
  extension, so an extension older than this release stays in the background
  too.
- **Background tabs render.** Chromium stops painting hidden tabs, so on a
  background tab `requestAnimationFrame` never fired and `wait --stable` hung
  until its 15 s timeout. Each `Input.dispatchMouseEvent` also waited about
  1.8 s, which made `click` take 5.6 s. ghax now enables
  `Emulation.setFocusEmulationEnabled` on the tab it drives, which marks the
  page visible and focused for that debugger session only and raises nothing.
  Measured on Edge 150 over the bridge, before and after: `click` 5.9 s to
  0.8 s, `wait --stable` timeout to 0.7 s, `new-tab` 5.1 s to 0.5 s. The
  extension re-applies it after every debugger re-attach (navigation,
  interstitial, service-worker restart), since each attach is a new session
  where it is off again.

### Fixed
- **`new-tab`/`new-window` over CDP take the tab they created.** They used to
  adopt the first new page the browser reported, so a tab another agent or the
  user opened in the same moment could become this daemon's tab. They now wait
  for the page whose target id `Target.createTarget` returned (10 s timeout).
- **`new-tab --window` with no value is a usage error** (exit 1). It used to
  read as window 1.
- **`ghax bridge control --tab-id` drives the tab in the background**, like
  `ghax tab`. It still raised the tab.
- **`controlledBy` names a long working directory by its last segment.** The
  path was capped at 40 characters before the basename was taken, so a deep
  directory showed a random middle segment.

## [0.10.1] - 2026-10-14
### Fixed
- **`install-release.sh` works when piped.** Under `curl ... | bash`, `$0` is
  `bash`, so the script looked for `bootstrap-daemon-runtime.sh` in the caller's
  cwd and aborted. It now downloads the helper from the release tag when it is
  not next to the script, and fails with a clear message if that download fails.
- **`install-release.sh` no longer leaves a stale `ghax` active.** The install
  dir was fixed at `~/.cargo/bin`, so a real `ghax` earlier on PATH (for example
  `~/.local/bin/ghax`) kept running the old version. It now installs over a
  regular-file `ghax` in a writable PATH dir, accepts `GHAX_BIN_DIR`, and after
  installing exits 1 with the shadowing path and a fix if `ghax` on PATH is
  still a different file (including the dev-build symlink case).

## [0.10.0] - 2026-10-14
### Added
- **Daemon discovery.** Every daemon registers in `~/.ghax/daemons/<pid>.json`
  and removes the entry when it exits; readers prune entries whose pid is dead.
  When the cwd's state file has no live daemon and `GHAX_STATE_FILE` is unset,
  ghax uses the one registered daemon and prints one stderr line naming its cwd
  and browser. With more than one running it refuses and lists each with the
  `GHAX_STATE_FILE=` to set. `attach` never reuses another directory's daemon;
  `detach` lists them but only stops the one it resolves to. Fixes the
  "no daemon state" error when an agent attached from a different directory.
- **One bridge daemon can bind several browsers .** The bridge
  keeps one session per bound browser (state, queue, grace window, in-flight
  commands), so one browser dropping never stalls or fails another's work.
  `GHAX_BRIDGE_BROWSER=all` binds every connected browser at the end of the
  settle window and binds a late hello instead of parking it; `bridge use`
  then only moves which bound browser is active. Relayed events carry the
  `instanceId` and `tabId` they came from.
  A read interrupted on one browser is never replayed on another (it fails
  with `BRIDGE_PEER_CHANGED` naming the browser instead). Only the active
  browser's events, tab changes and hellos touch refs and the active tab.
  Each bound browser keeps its own main frame, execution contexts, load time
  and in-flight requests, so one browser navigating never disturbs another's
  reads. Console and network entries from every bound browser are kept, each
  tagged with its `tabId`.
  `bridge reload` waits for the browser it reloaded, not any hello. Naming an
  unbound browser for control is refused. Under `all`, an expired browser
  leaves the bound set, and an extension without an instance id is refused
  with a reload hint. Under `all`, browsers joining or returning after expiry
  no longer trip the "ownership is flapping" warning.
- **Multi-browser surface for `--browser all`.** `ghax tabs` lists every bound
  browser's tabs numbered `#1..N` across all of them; a browser that errors or
  does not answer within 10 s becomes a `note:` row instead of hanging the
  listing. `ghax tab <x>` in another bound browser controls the tab there and
  only then makes that browser active (refs cleared); a refusal leaves the
  daemon on the browser it was driving, and a tab in an unbound browser is
  refused with a `bridge use` hint. Each command's CDP and control calls stay
  on the browser it started on, even if another shell switches browsers
  mid-command. In bridge mode `console` and `network` show the active tab by
  default, `--tab <#n|id>` picks another, `--all` lifts the filter (CDP mode
  is unchanged); `--last N` counts the selected tab's entries, no active tab
  is an error rather than `[]`, and `--follow` is not tab-filtered yet. Every
  bound browser enables console/network capture on its own tab, active or
  not, and switching browsers keeps the destination's in-flight requests.
  `tabs` no longer marks a non-active browser's tab `active`.
  `bridge instances` reports `active` and marks the active browser,
  `/bridge-status.connected` is true when any bound browser is connected, and the daemon log no longer says "only 'all' may
  bind". `GHAX_BRIDGE_CONTROL=active` under `all` applies to the first bound
  browser only (now logged).
- **`eval --timeout <ms>` and `eval --no-wait`.** The bridge capped every
  `Runtime.evaluate` at 30 s with no way to raise it. `--timeout` now sets
  the deadline on both transports (the CLI's own RPC budget already grows
  by `--timeout` + 30 s) and a missed deadline says so. `--no-wait` runs the
  code on a 0 ms timer inside the page and returns
  `{ok:true, dispatched:true}` at once; a throw or rejected promise goes to
  `console.error`, so `ghax console` shows it. (A page CSP that bans
  `unsafe-eval` blocks the inner eval and logs that too.)
- **`gesture scroll <dir> [amount] --on <@ref|selector>`.** Aims the mouse
  wheel at an element's centre (scrolled into view first, clamped to the
  viewport), so inner panels scroll instead of the page. `gesture
  click`, `dblclick`, `scroll` and `key` now work over the extension bridge
  too.
- **`snapshot --grep <regex> [--context N]`.** Prints only matching lines,
  each match's ancestor lines and N lines after it, applied before the
  250-ref / 32 KB cap. Print-only: every ref from the snapshot still
  resolves. A bad regex exits 2; no match prints a one-line note.
- **`screenshot --path-only`** prints just the file path, for
  `shot=$(ghax screenshot --path-only)`.
- **`ghax auth export --out <path> --domain <d>[,<d>...] [--origin <url>...]`**
  writes a Playwright storageState file from the attached browser, on CDP and
  over the bridge, so a headless suite can reuse your real SSO login without
  CDP on the default profile. Cookies are limited to the listed domains and
  their subdomains (`--domain` is required); `--origin` adds localStorage from
  a tab already open at that origin and never navigates. The daemon writes the
  file itself (temp file 0600 then atomic `link`/`rename`, so an existing file
  is never truncated in place; refuses symlinks and un-gitignored paths inside
  a git work tree, with hardened git that fails closed), so values never cross the RPC
  socket or reach stdout. Output is the path, per-domain cookie counts, origin
  count and earliest expiry.
- **`cookies`, `cookies delete` and `storage` work over the extension bridge.**
  Cookies read through `Network.getCookies` / `getAllCookies` with the same
  scoping, redaction and `--has` exit codes as on CDP; `storage` runs over
  `Runtime.evaluate` on the controlled tab.
- **`ghax cookies delete <name> [--domain d] [--url u] [--path p]`** on CDP
  and the bridge. Deletes exactly one cookie and reports its name, domain and
  path (never the value). A name that matches more than one domain/path
  refuses and lists the candidates. Expire an access token instantly instead
  of waiting out its lifetime. The browser deletes by name+domain+path only,
  so it also refuses when http/https or partitioned siblings share that triple
  (exit 2), passes `partitionKey` for CHIPS cookies, and re-reads the profile
  to confirm the removal (exit 4 if the cookie is still there).
- **`expect`: a plan carries its own checks.** A step `{"cmd":"expect","opts":{...}}`
  in `batch`, `chain` and `replay` files, and `ghax expect` on its own, asserts
  one thing about the page and polls until it holds or `--timeout` ms
  (default 5000) pass. Checks: `url` / `title` (regex), `text` (substring of
  the page, or of `selector`), `visible` / `hidden` (`@ref` or selector; a
  missing element counts as hidden), `count` (selector with `n`, or `min` /
  `max`), `value` (`@ref` or selector with `expected`), `eval` (JS that must
  be truthy). Works on CDP and the bridge. A known flow can now run with no
  model reading pages in between.
- **Exit code 1 for a failed assertion.** The first failing `expect` ends the
  plan (even with `stopOnError` off) and the process exits 1; the failing step
  reports `{step, expect, expected, actual, elapsedMs}` with code
  `EXPECT_FAILED`. If the last look threw (a bridge disconnect, a hung `--eval`),
  nothing was observed: the step reports `EXPECT_ERROR` and the process exits 4,
  not 1. A nested `batch` holding a failed expect stops the outer plan too. A
  bare `--report` with no path is a usage error. Other step failures still exit 4.
- **`--report <path>`** on `batch`, `chain`, `replay` and `expect` writes a JSON
  file with `ok`, `exit`, `totalMs` and every step that ran (`ok`, `ms`, and
  `actual` for expects). `batch` results now carry `ms` per step.

### Changed
- `click`, `fill`, `select`, `upload`, `box`, `is` with a missing or empty
  target now say `click: target is empty — pass an @ref or selector (unset
  shell variable?)` and exit 2, instead of printing the usage line.
- **`attach --extension` no longer binds the first browser that says hello.**
  It waits `GHAX_BRIDGE_SETTLE_MS` (default 1500 ms) after the first hello,
  then binds only if exactly one connected browser matches `--browser`. More
  than one exits 2 with `BRIDGE_AMBIGUOUS`. If none matches, attach keeps
  waiting for one to connect and exits 2 with `BRIDGE_NO_CANDIDATE` only
  when the attach timeout ends. Both list `browser · label · instanceId · port` for
  every browser seen. `ghax bridge use` still picks one by hand (it refuses
  a selector that matches more than one instance and lists them, instead of
  taking the first), and a hello
  after a bind still parks. `/bridge-status` gains a `selection` field.
  Daemon registry entries are written via temp file + rename; an unreadable
  entry whose pid is alive blocks adoption instead of being ignored.
  `GHAX_GLOBAL=1` disables daemon discovery like `GHAX_STATE_FILE`, and
  `diff-state` / plain `version` never run discovery.
  Design: `docs/design/plan/11-multi-browser.md` (phase 1).
- **Every tab says which browser and profile it's in.** `ghax tabs` prints
  one line per tab:
  `#3  edge-work:42  "Bank feeds - QuickBooks"  Edge · Work  controlledBy=:9224`.
  `--json` rows add `index`, `chromeTabId`, `browser`, `profile` and
  `windowId`. On the bridge the id is `<alias>:<chromeTabId>`, where the
  alias is `<brand>-<profile>` from the extension popup's new **Profile name**
  (slugged), else `<brand>-<first 6 of instanceId>`. Aliases are unique: a
  duplicate gets the instance prefix appended (longer if it still collides),
  and a live browser keeps its alias when a same-name one connects. Two browsers can both have a tab 42;
  their ids no longer collide. On CDP the id is still the target id, the
  browser comes from the attach, and the profile is `—`.
- **`tab` takes `#n`, a full id, or a bare number.** `#n` is row n of the
  last `ghax tabs` and is refused if that tab has closed since (quote it in
  bash: `ghax tab '#3'`). A bare number works only when exactly one tab has
  that chrome tab id (and the last listing did not show it in another
  browser too); none or several is refused, listing every match with
  its full identity. `bridge control --tab-id` resolves the same way.
  `tab` / `new-window` print the tab's full identity. Refusals (a tab
  another agent owns, an unattachable tab) name the id, title, browser and
  profile.
- **Extension:** the popup's "Label" field is now **Profile name** and shows
  in the popup header. `hello` adds `profile`, `brandVersion` and a per-browser-session
  `sessionNonce` (a `#n` from before a browser restart is refused; profile
  names are stripped of control characters and capped at 40);
  `list-tabs` rows add `windowId` and `index`. An older extension still
  works: its tabs get the `<brand>-<short6>` alias. `bridge instances` rows
  add `profile`, `alias` and `brandVersion`; `bridge use` accepts an alias.
  Design: `docs/design/plan/11-multi-browser.md` (phase 2).

### Fixed
- **`tabs --browser <x>` no longer picks the first of several matches.** A
  selector naming two browsers (two Edge profiles without labels, say) is
  refused with both listed, the same as `bridge use`.

### Breaking
- **Bridge tab ids are strings.** `ghax tabs`, `find`, `tab`, `new-window`,
  `status.activeTabId` and `bridge control`'s `tabId` now carry
  `<alias>:<chromeTabId>` (e.g. `edge-work:42`) instead of `"42"`/`42`. The raw
  number is in `chromeTabId`. `bridge instances` and `/bridge-status`
  `controlledTabId` stay numeric. Plain `ghax tabs` output changed from one
  JSON object per line to the text layout above; use `--json` to parse.
- **Two browsers no longer bind silently.** `attach --extension` without
  `--browser` exits 2 with `BRIDGE_AMBIGUOUS` when more than one connected
  browser answers, instead of binding the first hello. Pass `--browser` (or
  `GHAX_BRIDGE_BROWSER=all`).

## [0.9.0] - 2026-09-27
### Added
- **`ghax bridge stats` and a global `--trace` flag.** The bridge now counts
  every relayed CDP command per method (calls, errors, total and max ms).
  `ghax bridge stats` prints them heaviest first; `--reset` zeroes them.
  `--trace` on any command prints one stderr line with that command's CDP
  call count, CDP time, handler time and top three methods, and leaves
  stdout (including `--json`) untouched. On the CDP transport it counts the
  CDP sessions the daemon opens itself; Playwright's own protocol traffic is
  not counted (use `DEBUG=pw:protocol DEBUG_FILE=/tmp/pw-protocol.log ghax
  attach` for that). `ghax bridge stats` outside bridge mode exits 2 and
  points at `--trace`.
- **`--` ends flag parsing.** Everything after it is a positional value,
  so a value that starts with dashes can finally be passed
  (`ghax eval -- '--i'`). `--trace` is only taken as the global flag
  before a `--`.
- **`snapshot` has a default output budget: 250 refs / 32 KB.** A large
  SPA used to print thousands of refs, all of which an agent pays for in
  context before acting. Past the budget the text stops at a line
  boundary and ends with `… N more refs omitted (use
  --depth/--selector/--max-refs, or --no-cap)`. Only the text is cut: the
  ref map holds every ref the snapshot found, so a ref cut from the
  printout still clicks. `--max-refs <n>`, `--max-chars <n>`, and `--no-cap` (or
  `--max-refs 0`) tune it. `--json` gains `totalRefs` and, when cut,
  `omitted: {refs, lines}`; **`count` is now the number printed**, and
  `qa` reports `totalRefs`. `batch`'s automatic re-snapshot is uncapped.
  Same budget on both transports (`src/snapshot-budget.ts`).

### Changed
- **A ref number is never reused within a daemon's lifetime.** Both
  transports now take their `@e`/`@c` numbers from one daemon-wide
  registry (`src/ref-registry.ts`) keyed by document and element, instead
  of printing Playwright's per-document number or restarting the bridge
  count at `e1` after a navigation. That closes a wrong-element hole in
  `batch`: after `click @e3` navigated, the plan's `@e5` could land on the
  new page's fifth element. A batch step whose ref was minted on a page
  that is no longer loaded now fails with `BRIDGE_REF_STALE` instead of
  being re-resolved.
- **Stable `@e` refs over the bridge too, and `batch` skips needless
  re-snapshots.** The bridge now remembers which ref it gave each backend
  node and reuses it on the next snapshot while the node's role and name
  are unchanged (a rename or role change gets a new number, the same rule
  Playwright applies on the CDP transport). Cursor refs take their number
  from the page-side registry, so `@c<n>` is stable too. Numbering is
  sparse on both transports now; the map resets on tab change and
  navigation, and a `--selector` snapshot never drops refs learned by a
  wider one. Separately, every snapshot records a page freshness marker
  (document id, a MutationObserver count of structural changes, URL), and
  a `batch` step that uses a ref re-snapshots only when that marker moved
  (always after a `--selector` or modal-scoped snapshot, whose ref map
  covers only part of the page). The marker watches structure, text, and
  the attributes that feed a role, name or state (including `value`,
  `title`, `alt`, `placeholder`, `aria-labelledby`, `aria-pressed`,
  `aria-checked`, `aria-selected`), inside open shadow roots too (roots
  attached later are found by a rescan on each read; no page prototype is
  patched, so nothing is visible to a site's fingerprinting). When it
  says "unchanged", batch still confirms each ref's element has the role
  and name it was printed with before trusting the old snapshot.
  Each such step now reports `autoSnapshot: "skipped"` or `"taken"`.
- **Stable `@e` refs on the CDP transport.** Snapshots now come from
  Playwright's `ariaSnapshotJSON({ mode: 'ai' })` and each ref resolves
  through its `aria-ref=` selector engine, replacing the `getByRole().nth()`
  reconstruction. Playwright caches the ref on the element, so the same
  element keeps its number across re-snapshots of a document and an
  insertion above it no longer renumbers everything below. Before, a
  re-render could quietly point `@e5` at the next same-named element.
  Filtered looks (`-i`, `--depth`, `--compact`) keep the identities of
  elements they don't print, so the next full snapshot doesn't renumber
  them. Visible changes: **numbering is sparse** (Playwright counts every
  clickable node, ghax prints the ones you asked for, so `snapshot -i` may
  start at `@e4`), numbers restart after navigation, nameless layout
  `generic` wrappers are flattened (clickable ones print with
  `[cursor:pointer]`), `placeholder` shows in the props, and a ref whose
  element was removed or renamed fails immediately with "not found in the
  latest snapshot" instead of waiting out a Playwright timeout. Modal and
  `--selector` scoping now come for free: a ref resolves only inside the
  subtree it was taken from. Iframe content renders but its refs are not
  clickable yet. The ref engine is semi-private Playwright behaviour, so
  smoke checks pin it and Playwright is pinned to an exact version.
- **Bridge `snapshot` costs a constant number of relayed CDP calls.** It
  used to stamp `data-ghax-ref` on every ref (two relayed calls each) and
  read every cursor ref back (three more each), so a 200-ref page paid
  hundreds of WebSocket hops. It now makes the same handful of calls on
  any page (domain enables, one root lookup, `getFullAXTree`, one cursor
  pass, plus the batch freshness-marker read: 9 on a warm page, 2 more
  the first time a document is seen, to set up ghax's isolated world). Cursor refs (`@c<n>`) live in a page-side registry and
  are resolved only when a verb acts on them; a node that has gone is
  `BRIDGE_REF_STALE`. **`data-ghax-ref` is no longer stamped on elements**;
  use `ghax box @eN` (or `snapshot -a`) to see which element a ref is.

### Fixed
- **Bridge `goto data:...` no longer reports success while staying put.**
  Chrome refuses extension-initiated top-level navigation to `data:` URLs,
  so the navigation never committed; the extension's load watcher timed
  out after 8 s and the daemon returned the unchanged tab as a successful
  `goto`. It now fails at once with `BRIDGE_NAVIGATION_BLOCKED` and a hint
  (serve the page over http, or set content with `eval`). A navigation
  that CDP reports as failed (`errorText`) is also an error now
  (`BRIDGE_NAVIGATION_FAILED`) instead of a silent success.
- **Bridge `click` no longer clicks whatever is on top.** Over the bridge,
  `click @e3` scrolled, read the box model and fired a mouse event at the
  centre, so a cookie banner, a spinner overlay or a disabled button all
  "succeeded". `click`, `fill` and `upload` now run one in-page
  actionability check first, ported from Playwright's own rules
  (`retarget`, `getAriaDisabled`, `expectHitTarget`): connected; not
  disabled (native, `fieldset[disabled]` outside its legend, inherited
  `aria-disabled` across shadow roots) or inert; for fill, not read-only;
  for click, visible, scrolled into view, and the hit test at the centre
  lands on the element (or the button/link it sits in) through every shadow
  root. Failures are typed: `BRIDGE_TARGET_NOT_ACTIONABLE` names the reason
  and, for `covered`, the element on top (`covered by div#overlay "Accept
  cookies"`); a ref whose node is gone is `BRIDGE_REF_STALE` instead of a
  raw CDP string. `--force` skips the checks (also as a `batch` step opt).
  The check, the scroll and the click point come from one
  `Runtime.callFunctionOn`, replacing the old scroll + box-model pair, so a
  click costs no extra blocking round-trips. On the CDP transport, `click`
  and `fill` pre-check inherited `aria-disabled` and `inert` and fail at
  once with the same code instead of waiting out Playwright's 30 s timeout.
  Visibility follows Playwright's own rules, not stricter ones: no opacity
  check (an `opacity:0` native checkbox under its styled label is a normal
  target), `display:contents` elements act through their first rendered
  child, and a target covered near the viewport edge (sticky header) is
  scrolled to the centre and hit-tested again before being refused.
  The guard, the cursor-ref registry, root selection and selector lookups
  run in a ghax-owned isolated world (`Page.createIsolatedWorld`, one per
  document), so a page that defines `window.__ghax` or overrides
  `getBoundingClientRect`/`elementsFromPoint` in its own world can neither
  break snapshots nor move a click past an overlay. Fill stays in the main
  world because it needs the page's `monaco` global.
- **The CLI no longer re-sends a click, fill or other mutation after a lost
  reply.** `rpc.rs` retried every verb once on any transport error,
  including a timeout or reset after the daemon had already received the
  command, so a slow `click` could run twice. Verbs now have a retry class:
  reads (`status`, `tabs`, `snapshot`, `text`, `console`, ...) keep the one
  retry; everything else, including `batch` as a whole and any verb added
  later, is retried only when the TCP connect itself failed. A read
  that mutates with a flag follows the flag: `bridge stats --reset` is
  never re-sent, so a lost reply can't zero the counters twice.
- **The CLI's daemon timeout is explicit: 120 s per call.** It used to be
  reqwest's implicit 30 s, which cut off long `wait --stable` and `perf
  --wait` runs. Now a call gets 120 s by default (`GHAX_RPC_TIMEOUT=<s>`,
  `0` = none, honoured by every verb), a verb given its own `--timeout`
  gets that plus 30 s, and the long verbs get sized defaults: `batch` 120 s
  per step (30 min cap), `perf` its `--wait` plus 120 s, `profile` its
  `--duration` plus 10 min, `ext hot-reload` its `--wait` plus 120 s, and
  `wait <ms>` its own duration plus 30 s. No verb is ever retried after a
  timeout: the daemon is still running the first attempt. A timeout
  says which verb stalled and how to raise the limit, and is never retried
  for a mutating verb.

- **The CDP transport attaches with Playwright's `noDefaults`.**
  `connectOverCDP` used to apply Playwright's launch-time defaults to the
  user's existing browser context: download behaviour (files as GUIDs in a
  temp dir), focus emulation and media emulation. The daemon undid the
  download part after attach and after every `new-window`. It now passes
  `noDefaults: true` and makes one `Browser.setDownloadBehavior` call at
  attach: `allow` into `--downloads-dir` when given, otherwise the
  browser's own setting, with download events on in both cases so `ghax
  downloads` keeps working. Without `--downloads-dir`, attaching no longer
  moves where the user's downloads land.

### Dependencies
- **Playwright 1.59.1 to 1.63.0, pinned exact.** The stable-ref work in
  this release leans on Playwright's `aria-ref=` selector engine, whose
  cache semantics are not documented, so the version is pinned (`"1.63.0"`, no caret) in
  `package.json`, the daemon auto-bootstrap (`attach.rs`) and
  `scripts/bootstrap-daemon-runtime.sh`. Any bump now has to be deliberate
  and re-run the smoke checks that pin that behaviour. Node 20+ required
  (Playwright 1.63's own floor; ghax already declared it).

## [0.8.0] - 2026-09-23
### Added
- **`ghax bridge reload`** — asks the connected bridge extension to reload
  itself (`chrome.runtime.reload()`), no click in edge://extensions needed.
  Fixes the real trap that motivated it: the extension's service worker
  caches `extension/build-info.json` for its own lifetime, so an already-running
  worker keeps reporting stale (or absent) `gitSha`/`buildDate` after a `git
  pull` + `npm run build` until something makes it re-read the file. The
  daemon's control channel gets a new `reload` action (extension/background.js,
  src/bridge.ts) that acks BEFORE reloading — the worker dies immediately
  after, so there's no "after" to ack from — and the subsequent reconnect
  goes through the same self-healing path as an ordinary MV3 service-worker
  eviction, including re-asserting whatever tab was under control. Prints
  `bridge extension reloaded: ghax-ext vX.Y.Z (<sha> <date>)` and supports
  `--timeout <ms>` (default 30s) and `--json` (`{ok, before, after,
  durationMs}`). Refuses with exit 2 (`--force` to override) when another
  agent currently has a tab claimed on the same browser, because a reload
  drops EVERY agent's `chrome.debugger` attachment, not just the caller's —
  and errors clearly, without hanging, against an extension too old to
  understand the new control action.
- **`scripts/sync-local.sh`** (`npm run sync-local`) — the post-release
  local sync in one idempotent command: pull (skippable with `--no-pull`),
  rebuild the Rust CLI + daemon bundle, dated-backup the previously
  installed binary/bundle when their version actually changed, reinstall via
  `scripts/install-link.sh`, then `ghax bridge reload` the browser extension
  on a private state file so it never contends with a running agent's
  daemon for a bridge port. Prints a three-line cli/daemon/extension version
  table and exits non-zero if they disagree, or 0 with instructions if no
  extension is connected within 30s (the CLI/daemon half still succeeded).

## [0.7.1] - 2026-09-21
### Fixed
- `auto-release.yml` now derives the tag it pushes from
  `git describe --tags --exact-match HEAD` after a successful
  `bump-version.sh` run, instead of concatenating its own (sometimes empty)
  `TAG_PREFIX` env with the bare version. The v0.7.0 auto-release run hit
  this: the `release: v0.7.0` commit pushed to `main` correctly, but the
  follow-up `git push origin "0.7.0"` failed (missing the `v` prefix, no
  such ref) and `release.yml` never got dispatched.

## [0.7.0] - 2026-09-21
### Added
- **The Node daemon bundle and the bridge extension now carry build
  provenance, same as the Rust CLI.** `scripts/build-daemon.mjs` (replacing
  the plain esbuild CLI invocation `npm run build` used to shell out to)
  stamps `dist/ghax-daemon.mjs` with `{version, gitSha, buildDate}` via
  esbuild's `define`, using the same env-var/fallback precedence as
  `crates/cli/build.rs` (`BUILD_GIT_SHA`/`BUILD_DATE` → `git rev-parse`/now
  → `unknown`). It also writes `extension/build-info.json`, which the
  bridge extension's service worker fetches once at startup (a service
  worker has no filesystem/git access) and includes in its `hello`
  handshake — both fields are optional on the wire and omitted entirely by
  any extension build predating this change or loaded before its first
  `npm run build`.
- **`ghax version --full` shows all three shipped components side by side
  and warns on any version mismatch.** Under "running daemon:" it now
  prints `version ghax-daemon X.Y.Z (<sha> <date>)`, and the bridge
  extension line gains `(<sha> <date>)` when the extension reported them.
  Two new stderr warnings fire when the CLI's own version disagrees with
  what it's talking to: `running daemon is vX, CLI is vY — run 'ghax
  detach && ghax attach'...` and `bridge extension is vX, CLI is vY —
  reload it in edge://extensions...`. The extension warning also fires
  once, immediately, the moment `ghax attach --extension` sees a
  mismatched `hello` — no need to separately run `version --full` to
  discover a forgotten reload. `--full --json` gains `daemonVersionMismatch`
  and `extensionVersionMismatch` booleans. These are the two most common
  ghax support problems (see `CLAUDE.md` invariant 4 and
  `extension/README.md`'s reload notes) turned into a diagnostic instead of
  a two-hour debugging session.
- **`scripts/bump-version.sh` gained a repo-local config file,
  `.bump-version.conf`** (`VERSION_FILES`, `CHANGELOG_POLICY`, `TAG_PREFIX`,
  `COMMIT_PREFIX` — precedence CLI flags > conf > built-in
  defaults/auto-detect). ghax's own `.bump-version.conf` lists all four
  version files that now need to move together: `Cargo.toml package.json
  package-lock.json extension/manifest.json`.
- `scripts/bump-version.sh` now bumps **any `*.json` file with a top-level
  `"version"` key** (not just `package.json`), via textual regex
  substitution (never `json.load`/`dump`, so formatting is preserved).
  `package-lock.json` is special-cased to update both the root `"version"`
  and `packages[""].version`. A file literally named `manifest.json` gets
  any `-prerelease`/`+build` suffix stripped before writing, with a logged
  warning — Chrome extension manifests only accept 1-4 dot-separated
  integers.

### Changed
- `package.json`, `package-lock.json`, and `extension/manifest.json` now
  track the ghax workspace version (`Cargo.toml`) instead of drifting
  independently — `package.json`/`package-lock.json` jump from the
  `0.0.1` placeholder they'd been stuck at since the project's first commit
  to `0.6.0`, and `extension/manifest.json` jumps from `0.3.0` to `0.6.0`.
  Every future release now bumps all four files together in the same
  `release:` commit. **If you have the bridge extension loaded unpacked,
  reload it in `edge://extensions` (or `chrome://extensions`) after
  updating** — `ghax version --full` now tells you when it's stale instead
  of silently drifting.
- **Fixed a silent-skip bug in `scripts/bump-version.sh`**: `set_version()`
  used to match the file's OLD version textually before rewriting it, so a
  version file that had already drifted out of sync (exactly the state
  `package.json`/`package-lock.json`/`extension/manifest.json` were stuck
  in above) was silently left untouched on every release — the tool never
  errored, it just quietly did nothing to that file. Every supported file
  type is now rewritten by matching the *shape* of its version field
  (`version = "..."` / `"version": "..."`), never the specific old value,
  so a drifted file gets forced back into sync instead of staying drifted.

## [0.6.0] - 2026-09-21
### Added
- **Releases are cut automatically on every merge to `main`.**
  `.github/workflows/auto-release.yml` runs after `ci` goes green,
  classifies the Conventional Commits since the last tag into a semver
  bump (`feat` → minor, `fix`/`perf`/`refactor`/`revert`/`build`/`deps` →
  patch, `type!:`/`BREAKING CHANGE:` → major, docs/chore/ci/test/style-only
  → no release), rolls `CHANGELOG.md`, commits `release: vX.Y.Z`, tags it,
  pushes, and dispatches `release.yml` to build and publish the binaries —
  no human runs a script. Override with a `Release-As: X.Y.Z` commit
  trailer or `[skip release]` in the merge subject.
  - The version-bump + changelog-roll logic now lives in
    `scripts/bump-version.sh`, a repo-agnostic core (Conventional-Commits
    classification, Keep-a-Changelog rolling, multi-file version bumping)
    usable standalone or as CI does. `scripts/release.sh` (`npm run
    release [auto|patch|minor|major|X.Y.Z]`) is now a thin wrapper over it
    for manual/offline releases, and gained `--dry-run`.
  - `release.yml` gained a `workflow_dispatch` trigger so `auto-release.yml`
    can start it explicitly — a GITHUB_TOKEN-authored tag push doesn't
    trigger other workflows' tag triggers, only `workflow_dispatch` does.
  - Packaged for reuse: any Kepptic repo can adopt this by copying
    `scripts/bump-version.sh` + `auto-release.yml`, or calling
    `kepptic/ghax`'s copy directly as a reusable workflow. See
    `docs/release-automation.md`.

## [0.5.0] - 2026-09-21
### Added
- **`ghax --version` now carries provenance.** `ghax --version`, `-V` and
  `ghax version` print `ghax X.Y.Z (<git short sha> <build date>)`; `--json`
  output gains `buildDate` next to `gitSha`. `build.rs` stamps the date at
  compile time (honours `SOURCE_DATE_EPOCH` for reproducible builds) and now
  re-runs when the current branch ref moves, not only when `.git/HEAD`
  changes — so a rebuilt binary can no longer report the previous commit.
- **Multi-agent bridge — several agents driving one real browser, each on its
  own tab.** Two things made this impossible before, and both are fixed.
  (1) `extension/background.js` was a singleton — one socket, one
  `controlledTabId` — so every relayed CDP command dispatched to the same tab
  no matter which session asked ("tab id is always the same"). It is now a
  multiplexer: one `BridgeConnection` per daemon, one `chrome.debugger`
  attachment per connection, and a shared tab-ownership registry so two agents
  can't claim one tab. (2) Every bridge daemon demanded port 9223, so a second
  agent's daemon (own `GHAX_STATE_FILE`) could never get an extension
  connection; `Bridge.create` now walks ports 9223–9232 and the port it
  actually bound flows into the state file, the daemon log, and what
  `ghax attach --extension` prints. Recipe:
  `GHAX_STATE_FILE=/tmp/ghax-a.json ghax attach --extension` in one agent,
  the same with a different state file in the next.
  - `ghax tabs` gains **`controlledBy`** in bridge mode — the owning agent's
    bridge port, or `null` when the tab is free. `active` keeps its old
    meaning ("mine"), so another agent's tab never reads as available.
  - Pointing an agent at a tab another one drives is refused with the port to
    go stop it on, rather than two sessions silently sharing a page. This
    matters doubly because `chrome.debugger.attach` reports "already attached"
    as a success the extension deliberately swallows.
  - Ownership survives a service-worker eviction, a daemon restart, and the
    grace window; it is released on explicit stop, tab close, a pairing
    rejection, and a daemon unreachable across several scan rounds.
  - **A tab belongs to a daemon, not to a port.** Ports are pool slots, so
    persisting the control target per port would hand the next agent to land
    on a freed one whatever tab (and live `chrome.debugger` attachment) the
    previous agent left behind — nothing detaches when a daemon exits. Each
    `Bridge` mints a `daemonId` and sends it in `hello-ack`; the extension
    stores it alongside the tab, hands the tab back the moment a port's daemon
    id changes, and restores a persisted entry only for a matching id (an
    entry with no id at all is an unknown daemon, and is discarded). It also
    reports its controlled tab on every disposition, so a connection whose
    attachment outlived the socket can no longer leave the daemon believing
    the tab is free.
  - **A switch that can't attach is a no-op.** `switchControlTo` claimed and
    persisted the new tab before the attach that can still refuse
    permanently, so a failed switch left the extension moved and the daemon —
    which sees only `ok:false` — still on the old tab. The two then disagree
    about which document is under control, and a stale `@e3` resolves against
    the new page (CLAUDE.md invariant 3) with nothing to show it moved.
    Ownership now rolls back before the error propagates.
  - **A detach only ever tears down a tab this connection owns.**
    `chrome.debugger` sessions are per (extension, tab) and all connections in
    the worker share one, so the unguarded detaches in `stopControl` and the
    transient-refusal retry could rip another agent's session out mid-command
    — reachable because releasing a tab deliberately keeps it recorded as the
    one this agent wants.
  - An explicit `--bridge-port` no longer scans: it binds or fails with
    "omit --bridge-port to auto-pick a free one".
  - **Reload the extension in `edge://extensions` after updating** (bumped to
    v0.3.0). A pre-v0.3 extension still works for one agent — it dials only
    the base port — but a second agent's daemon will wait for a connection it
    never makes. A new extension against an old single-port daemon works
    unchanged: the base port is just one of the ten it scans.
  - **Only the base port may read silence as consent.** A connection that got
    no answer to its handshake used to self-promote to `bound` after a second,
    the compatibility path for pre-v2 daemons. With nine additional — and
    normally free — scanned ports, any local process could accept a socket,
    say nothing, and be handed CDP over the user's real authenticated session
    without ever presenting a pairing code. The fallback now applies only on
    the configured base port (the only port a pre-v2 daemon ever listened on),
    and a connection with no role can no longer attach or claim a tab at all.
  - `test/bridge-multi-sim.ts` (`npm run test:bridge-multi-sim`) — the
    browser-free counterpart to the bridge simulator, covering port
    allocation, ownership conflicts, release, `controlledBy`, per-tab
    event routing, the base-port-only legacy fallback, daemon-identity
    rebinding on a reused port, rollback of a failed switch, the grace
    window's protection of the incumbent, and control-ack correlation.
    Design notes:
    `docs/design/plan/09-bridge-multi-agent.md`.
- **Opt-in bridge pairing** (`ghax attach --extension --pair`). The bridge
  WebSocket is localhost-only, but any local process could previously drive
  the browser through it. `--pair` mints an 8-digit code from the OS CSPRNG
  (or `--pair <code>` uses your own); the daemon then rejects any `hello`
  without a matching `pairToken`, and the extension goes dormant (a slow
  retry, not a hot reconnect loop) until the right code is entered in the
  popup's new pairing field. The check is constant-time, and repeated bad
  codes are throttled with an escalating delay (a correct code is never
  delayed, so the legit browser is never locked out) — together the 10^8 code
  space and the throttle make localhost brute-force infeasible. Off by
  default — no behaviour change unless you ask for it. Closes the hardening
  item flagged in design/plan/07.
- `ghax back` / `ghax forward` over the bridge now **reconcile** after a
  reconnect instead of reporting a blanket "outcome unknown". They capture the
  source and target history-entry ids up front, and if the connection drops
  mid-navigation they wait for resume and compare actual
  `Page.getNavigationHistory`: landed on the target → `outcome: "succeeded"`;
  still on the source → `"unknown"` (safe to retry); somewhere else →
  `"concurrent-navigation"`. The fixed target id means the reconcile itself
  can't double-step.
- `test/bridge-live.ts` (`npm run test:bridge-live`, gated on
  `GHAX_SMOKE_BRIDGE=1`) — an end-to-end test over a REAL browser and the
  loaded extension, the counterpart to the browser-free simulator. Drives
  goto/`--stable`/snapshot/eval/back/forward through the actual CDP relay.
- **`--stable` — wait for the DOM to stop changing.** The fix for reads that
  intermittently returned only the nav shell because they raced SPA hydration.
  `ghax wait --stable [--quiet <ms>] [--timeout <ms>] [--min-nodes <n>]
  [<selector>]`, plus `--stable` as sugar on `goto`, `text`, and `snapshot`.
  Works on **both** transports (CDP and the extension bridge) from one
  implementation.
  - One `Runtime.evaluate` with `awaitPromise:true` installs an in-page
    `MutationObserver` — not a poll loop, which would cost 10-30x the
    round-trips and could interleave with navigation mid-poll.
  - "Stable" = `readyState` past loading, then zero **significant** mutations
    for a quiet window (default 500ms), no visible `[aria-busy="true"]`, and
    two `requestAnimationFrame`s so layout has flushed. Significant means
    `childList` + `characterData` + the `aria-busy`/`hidden` attributes;
    general attribute churn is ignored on purpose, because spinners and
    class-toggling animations mutate attributes forever and a page with a
    spinning CSS loader is still readable.
  - **Never hangs and never throws on timeout** — a ticker or live-chat page
    that never settles returns a truthful `{stable:false, reason:"timeout"}`
    along with node count, text length, busy count, and elapsed/quiet timings.
- **Suspiciously-empty detection** on `text` and `snapshot` (bridge mode).
  A tiny read that coincides with evidence the page is still settling
  (requests in flight, or load fired < 2s ago) gets one bounded retry after a
  short stability wait. If it's still tiny the result is returned anyway,
  annotated `possiblyIncomplete` with a stderr warning — it only ever warns.
  Turning a small read into a *failure* requires an explicit `--min-nodes`,
  because blank, media-only, sparse, and redirect pages are all legitimately
  near-empty. Opt out with `--no-retry`. Plain-text output is unchanged.
- **Bridge identity + multi-browser arbitration.** The daemon now keeps a
  registry of extension instances instead of a single anonymous socket.
  Exactly one instance is **bound** (drives the tab); every other healthy
  instance is **parked** — socket held open and pinging, but holding no
  `chrome.debugger` attachment and receiving no CDP. This is what ends the
  "connection replaced" livelock: previously each new connection evicted the
  incumbent, whose reconnect loop immediately fired back, so two installs of
  the extension (e.g. the same unpacked directory loaded in two profiles)
  would evict each other indefinitely at a 0.5–8s period, killing every
  in-flight command. Parking satisfies the rival's reconnect loop instead of
  retriggering it.
  - The extension mints a per-profile `instanceId` (`crypto.randomUUID()` in
    `chrome.storage.local`) and sends it, plus browser brand and an optional
    label, in `hello`. `chrome.runtime.id` can't be used — it's derived from
    the unpacked path, so every profile loading the same directory reports an
    identical id.
  - New `hello-ack` / `hello-reject` / `role` messages. The extension now
    attaches **only after** the daemon grants it the active lease; previously
    it attached before even sending `hello`, so a peer destined to be parked
    grabbed a debugger attachment anyway.
  - `ghax bridge instances` lists bound + parked instances with tab, hello and
    replaced counts. `ghax bridge use <id|browser|label>` rebinds over live
    sockets (via `role`), so a switch never disconnects either side.
  - `ghax attach --extension --browser edge|chrome|<label>` restricts which
    instance may bind; non-matching instances park even if they connect first.
  - `ghax tabs --browser <id|brand|label>` enumerates a *parked* browser's tabs
    without taking the session from the bound one (`chrome.tabs.query` needs no
    debugger attachment, so a parked peer can answer it).
  - The popup shows the role, explains *why* a browser is parked and how to
    switch, and adds a label field (names the instance in `bridge instances` /
    `bridge use`) plus a port field (the second-daemon escape hatch).
  - A livelock detector warns when bind ownership changes ≥3 times in 5
    minutes — the signature of a pre-identity extension still installed in
    another profile.
- **Bridge session resume.** A bound peer that drops enters a grace window
  (`DEGRADED`, default 20s) instead of failing everything: commands issued
  during the outage are **queued** and run on reconnect, and each still
  honours its own deadline so a 20s session grace can't turn a 5s command into
  a 20s hang. Grace expiry (`EXPIRED`) reports a typed
  `BRIDGE_DEGRADED_TIMEOUT` naming the lost instance. A liveness check
  terminates a socket that goes silent for 25s, so a half-open connection
  fails deterministically rather than hanging.
- **Retry classification.** Commands interrupted mid-flight are no longer
  silently lost *or* blindly replayed. Retry is decided per **operation**, not
  per CDP command — a verb like `snapshot` spans many commands with mutable
  intermediate state, so resuming a fragment could splice two documents or ref
  generations together. Read-only verbs (`status`, `tabs`, `find`, `text`,
  `html`, `screenshot`, `snapshot`, `wait`) restart in full after resume.
  Everything else — including `click`, `fill`, `press`, `type`, `eval`,
  `goto`, `reload`, `back`, `forward`, `box`, `new-window`, `batch` — fails
  with `BRIDGE_OUTCOME_UNKNOWN` and an honest "the action MAY have landed —
  verify with `ghax snapshot`" rather than risking a double-submit.
- `test/bridge-sim.ts` (`npm run test:bridge-sim`) — 13 state-machine checks
  that run **without a browser**. `Bridge` is a plain Node `ws` server, so a
  simulated extension is just a WebSocket client speaking the wire protocol.
  Covers the literal livelock reproduction (three rivals → exactly one bound,
  two parked, zero daemon-initiated closes and zero re-hellos), resume inside
  grace, interrupted-command semantics, grace expiry, liveness, legacy
  (pre-identity) hello, bind filtering, and rebinding. The bridge previously
  had zero automated coverage.
- `ghax version [--full]` — identity and provenance. Plain `version` prints the
  CLI version (with the build's git sha); `--full` additionally reports the
  daemon bundle that resolves right now (path, resolution tier, sha256 — without
  triggering the self-heal download) and, when a daemon is live, the bundle
  sha256 the running daemon is actually executing plus the connected bridge
  extension. A mismatch between the resolved and running bundle is flagged
  loudly — that mismatch is exactly what a `cargo clean` or a stale symlink
  produces. First slice of the bridge-reliability plan
  (docs/design/plan/08-bridge-reliability.md, Phase 0).

### Changed
- `scripts/install-link.sh` now **copies** the binary and daemon bundle into
  `~/.local` by default instead of symlinking into `target/release` and `dist/`.
  A `cargo clean` or disk cleanup can no longer decapitate the installed CLI.
  Pass `--link` for the old in-place symlink behaviour (handy during active
  development). Release installs (`install-release.sh`) already copied.
- `ghax attach` now logs which daemon bundle path it resolved and via which tier
  (`GHAX_DAEMON_BUNDLE` / binary-adjacent / XDG-install / repo-dist) — the
  silent preference order was the stale-binary trap.

### Fixed
- **Bridge: the grace window now actually protects the driver.** A rival
  instance's `hello` was accepted whenever the bound peer's socket was gone —
  which is true for the whole DEGRADED window, since that is precisely what
  DEGRADED means. So any other install that reconnected during a routine MV3
  service-worker respawn took the session, and the returning incumbent came
  back demoted to `parked`, detached from the tab it had been driving. Binding
  a *different* instance now requires UNBOUND or EXPIRED: the grace timer is
  what decides the incumbent is gone, rivals park (non-destructive), and
  takeover stays explicit via `ghax bridge use`. The daemon log also names a
  takeover as one instead of reporting it as `first-bind`.
- **Bridge: a control reply is only accepted from the socket it was sent to.**
  `control-ack` was correlated by id alone, and ids are minted per daemon
  rather than per peer — so a parked (or merely noisy) peer answering id 1
  resolved the BOUND peer's pending request with its own payload, e.g. handing
  `ghax tabs` a different browser's tabs. The dispatching socket is now stored
  with the resolver and an ack arriving anywhere else is ignored;
  `ghax bridge use` also rejects in-flight control requests, which previously
  stayed dangling for a late ack after the session had already moved.
- **Bridge: post-navigation reads no longer fail with `uniqueContextId not
  found`.** `bridgeEval` has always carried a self-heal — clear the context
  map, re-`Runtime.enable`, re-resolve, retry — for exactly this case, but its
  guard `isStaleContextError()` didn't match the string Chrome actually
  returns when the pin it was given goes stale. Since every bridge eval pins
  via `uniqueContextId`, the self-heal was dead for its most common real
  trigger: a command issued in the gap between a cross-origin `goto` and the
  daemon's context bookkeeping catching up. Measured against
  `concord.rmm.datto.com` ⇄ `ww14.autotask.net` with zero settle time: 1/10
  rounds failed before, 0/20 after. This is the bug behind agent reports of
  "navigation drops control, so re-target after every `goto`" — control was
  never lost (the controlled tab id is stable throughout); only the pinned
  context was, and re-targeting happened to clear it as a side effect.

- **Bridge: a page holding another extension's frame now says so.** `Cannot
  access a chrome-extension:// URL of different extension` was being reported
  with the generic "browser-internal page — point the bridge at a normal tab"
  hint, which is wrong and unactionable: the tab *is* a normal page. Chrome
  uses a distinct string for this case, so `bridgeError()` now splits it out as
  `BRIDGE_TAB_EXTENSION_FRAME` and says what actually helps — disable the
  injecting extension for that site, or use the CDP transport.

  **This is not transient and no retry fixes it.** Measured on the
  authenticated Autotask Onyx app: every command refused, surviving full page
  settling and repeated real detach/attach cycles, while `example.com`, Hudu,
  and Datto on the same tab are fine. An earlier attempt to absorb it with a
  2s retry only added 2s of latency per command to a guaranteed failure; the
  budget is now 400ms, sized for the genuine sub-second mid-navigation refusal
  (which does exist, and which the retry does fix) rather than for a permanent
  condition.
- **Bridge: transient mid-navigation attach refusals are absorbed.** Two fixes,
  both in `extension/`:
  - `isTemporarilyUnattachable()` now matches schemes with a suffix
    (`chrome-extension://`, `chrome-error://`), not just `chrome://`. The
    `chrome-error://` case is the cert interstitial this predicate was written
    for in the first place — it only ever worked because Chrome *also* says
    "Cannot attach to this target" for some of those.
  - A CDP command now goes through `relayCommand()`, which waits out a
    transient refusal (bounded, 400ms) at **either** attach or dispatch. Both
    halves matter: Chrome detaches during navigation but
    `chrome.debugger.onDetach` is async, so `attached` can still be true,
    `ensureAttached()` short-circuits, and `sendCommand` is what gets refused —
    which is why guarding only the attach call fixed single-command `eval`
    (5/20 → 0/20 on the login page) and did nothing for `text`/`snapshot`.
    The retry performs a real `chrome.debugger.detach` first, because clearing
    the `attached` flag alone is a no-op while Chrome still holds the session
    (`attachTo()` swallows "already attached"), so the next pass would reuse
    the session that was just refused.

    Safe for **every** verb including `click`/`fill`: a refusal is Chrome
    rejecting the command outright, so it provably never ran — the same
    argument `docs/design/plan/08` §2.5 uses for the unconditional evaluate
    retry. It is *not* a post-dispatch retry, which would need the retry-class
    table.

  Error replies now carry `phase` (`attach` | `dispatch` | `dispatch-detached`)
  so the daemon can tell "never ran" from "may have landed". A
  `dispatch-detached` reply — `chrome.debugger` dropping while the command was
  already on the wire — is mapped to `BridgeInterrupted`, which routes it into
  the existing retry-class table in `daemon.ts` `register()`: a `safe` verb
  replays in full, anything else surfaces `BRIDGE_OUTCOME_UNKNOWN` with the
  "verify with `ghax snapshot`" hint. Previously it was an opaque string.

  `extension/errors.js` is new — the predicates split out of `background.js`,
  which touches `chrome.*` at module scope and so could never be imported by a
  test. Both predicates are now covered in `test/bridge-sim.ts`, including that
  a mid-dispatch detach must **not** be classified as a safe pre-dispatch
  retry.

  **Reload the ghax bridge extension in `edge://extensions` to pick this up**
  (manifest bumped 0.1.1 → 0.2.0). The version had been frozen at 0.1.1 across
  every functional change since the bridge landed, so a stale unpacked copy was
  indistinguishable from a current one in the extensions page — the handshake
  already reports it, and now it moves.
- The daemon-runtime bootstrap (`scripts/bootstrap-daemon-runtime.sh`) now
  installs `ws` alongside `playwright` and `source-map`. The extension bridge
  added `ws` as a runtime external but the bootstrap was never updated, so
  installed (non-repo) users hit `Cannot find package 'ws'` the first time they
  ran `ghax attach --extension`. The presence check also repairs installs
  bootstrapped before the bridge landed.
- Extension bridge: a rejected client no longer hot-loops. A client that
  receives `hello-reject` goes **dormant** — socket closed, fast reconnect
  cancelled, one retry every 5 minutes — instead of retrying on the 500ms
  backoff. That backoff is retained only for "the daemon isn't listening yet",
  where it's correct.
- Extension bridge: an evicted socket sitting in `CLOSING` no longer lets the
  service worker open a **second** socket while the daemon still holds the first
  — the daemon logged that as "connection replaced" and it could self-sustain
  churn on every `goto`/`screenshot` with no rival extension present. `connect()`
  now treats `CLOSING` as occupied, and a socket-generation guard ensures only
  the current socket's listeners can clear state or schedule a reconnect. A
  second keepalive alarm phase-offset by 15s halves the worst-case wake gap
  after a daemon restart (~30s → ~15s). Reload the ghax bridge extension in
  `edge://extensions` to pick these up (bumped to v0.1.1).
- Bridge-mode RPC errors now carry a machine-readable `code` and a `hint` with
  the recovery verb, printed on its own line by the CLI: an unattachable
  controlled tab (a `chrome://`/`edge://`/`chrome-extension://` page) names the
  tab and points at `ghax bridge control --active` / `ghax tab <id>`; "no
  extension connected" points at the popup / unpacked-load step.

- Extension-bridge `goto` now escapes certificate interstitials and other
  unattachable browser pages with `chrome.tabs.update`, waits for the new page,
  and re-attaches `chrome.debugger` so later commands retain control.

### Added
- **Experimental** `ghax attach --extension` — a walking-skeleton second
  transport for the "Edge 150+/Chrome 136+ ignore `--remote-debugging-port`
  on the default profile" problem. Instead of `chromium.connectOverCDP`,
  the daemon starts in bridge mode (`GHAX_BRIDGE=1`) and opens a localhost
  WebSocket (`src/bridge.ts`, default `127.0.0.1:9223`, override with
  `--bridge-port` / `GHAX_BRIDGE_PORT`) that a new unpacked MV3 extension
  (`extension/`, "ghax bridge") connects to from the real browser and
  relays CDP commands through via `chrome.debugger` — which the socket
  restriction does not affect. The bridge now covers the standard page
  surface: tab enumeration/switching and new windows; navigation, eval,
  text, and HTML; accessibility snapshots with bridge-native `@ref`
  interaction; viewport/element/full and annotated screenshots; click,
  fill, press, and type; selector/load/network-idle waits; and relayed
  console/network buffers with the existing filters and output shapes.
  Commands that still require Playwright or browser-level CDP, including
  the full `ext` family, return a clear "not supported over the extension
  bridge yet" error instead of reaching an invalid `/json/list` URL.
  Load the extension unpacked, click "Control this tab" in its popup, and
  `ghax attach --extension` prints load-unpacked instructions and polls
  `/bridge-status` until the extension's `hello` handshake lands (60s
  timeout). See `extension/README.md` for the full walkthrough and the
  documented "debugging this browser" banner behavior.
  - **Self-healing keepalive** — the bridge extension's MV3 service worker
    would evict after ~30s idle and never recover, dropping the bridge
    permanently. It now stays alive and reconnects on its own: a
    `chrome.alarms` keepalive (new `"alarms"` permission) resurrects an
    evicted worker and reconnects within one alarm period, an
    application-level `{type:"ping"}`/`{type:"pong"}` every ~15s keeps the
    socket warm, and `onStartup`/`onInstalled` also kick a connect. The
    daemon remembers the desired control target and re-asserts it on every
    reconnect, so control resumes with no user action after an eviction.
  - **Scriptable activation** — control no longer requires a human popup
    click. `ghax attach --extension --control-active` drives the browser's
    active tab (`chrome.tabs.query({active:true,lastFocusedWindow:true})`)
    the moment the extension connects, and waits until a controlled tab is
    reported before returning so the first `ghax goto` can't race the
    handshake. A new `ghax bridge control [--active | --tab-id <n> |
    --stop]` (re)points the bridge mid-session via a daemon→extension
    control channel distinct from CDP commands. `/bridge-status` now also
    reports the controlled tab id.
  - **Raw-CDP refs and interactions** — bridge snapshots use
    `Accessibility.getFullAXTree` and retain each ref's
    `backendDOMNodeId` in a controlled-tab-scoped daemon map. Clicks use
    `DOM.getBoxModel` plus trusted `Input.dispatchMouseEvent`; fills use
    the framework-safe native setter/event sequence (including Monaco),
    and key input uses the Input domain. A new control-channel tab/window
    protocol preserves ref invalidation on control changes.
  - **Certificate-error recovery** — if a cert interstitial or
    `chrome-error://` transition detaches `chrome.debugger`, navigation
    falls back to `chrome.tabs.update`. The extension retains the selected
    tab and re-attaches automatically when it becomes attachable again.

### Docs
- `docs/design/plan/08-bridge-reliability.md` — bridge reliability plan
  from a live-fire field report. Reframes `"connection replaced"` as a
  rivalry/race bug rather than service-worker eviction (the two strings
  come from different code paths, and WebSocket traffic has kept a
  connected worker alive since Chrome 116), and specifies handshake v2
  with minted per-profile identity, a bound/parked instance registry, a
  BOUND→DEGRADED→EXPIRED resume state machine with a command queue, a
  default-`never` retry classification, execution-context pinning, a
  DOM-stability primitive, and `test/bridge-sim.ts` — a browser-free
  simulated-extension suite for a transport that currently has zero test
  coverage. Tracked in `planning/tasks.md` as TASK-001…006.

### Fixed
- `ghax attach`'s no-CDP-found hint no longer tells you to relaunch your
  normal browser with just `--remote-debugging-port`. Edge 150+/Chrome
  136+ silently ignore that flag on the default profile, so the old
  advice never worked. The hint now recommends `ghax attach --launch`
  and, for the manual path, shows launching with both
  `--remote-debugging-port` and `--user-data-dir` pointed at the same
  scratch profile dir ghax itself uses (`crates/cli/src/attach.rs`).

### Changed
- Skill layer consolidated to a **single `ghax` skill** — the thin
  `ghax` router and the `ghax-browse` flagship are merged into one
  `.claude/skills/ghax.md` carrying the full command surface, recipes,
  and triggers. `ghax-browse.md` is removed.

### Docs
- `ghax` skill: new "Browser control model since Edge 150 / Chrome 136"
  section. Those versions silently ignore `--remote-debugging-port` on
  the default profile (Chromium remote-debugging hardening) — no policy
  or feature-flag bypass exists, and cloning the real profile into a
  custom data dir loses all cookies/passwords to per-data-dir
  encryption (both verified empirically 2026-07-12). Documents the
  two-lane model: the user's real session is driven via a browser
  extension (e.g. Claude-in-Chrome, whose `chrome.debugger` access the
  socket restriction doesn't touch), while ghax drives fresh
  user-approved instances via `ghax attach --launch`. Also covers the
  Dock-icon hijack failure mode (`/tmp/edge-dag` incident:
  scratch-profile Edge makes the user's extensions/sign-ins appear to
  vanish), detection via `ps aux | grep user-data-dir`, and
  never-`/tmp` placement rules. README quickstart and launch-mode docs
  updated to match.

## [0.4.4] - 2026-07-10
### Added
- `ghax attach --capture-bodies` now also captures **request** bodies, not
  just responses. Network entries for POST/PUT/PATCH requests with a
  JSON/text-ish content-type carry a `requestBody` field (same 32KB cap
  and `[truncated N bytes]` marker as `responseBody`, same URL glob
  filter — no new flag). `ghax network --har <path>` includes captured
  request bodies as HAR `postData`. Closes FEAT-1 from the 2026-04-30
  Datto RMM field report: reverse-engineering an internal GraphQL
  mutation (e.g. Datto's `saveComponent`) previously meant reading
  `__APOLLO_CLIENT__.queryManager.mutationStore` via `ghax eval` to
  recover the variables; now `ghax network --pattern 'graphql'` shows
  the mutation name + variables directly.

- `ghax select <@ref|selector> <value>` — first-class verb for setting
  dropdown/combobox values, companion to `fill`. Also accepts
  `--index <n>` (0-based position) and `--by-value <val>` (explicit
  value semantics). Strategy cascade, cheapest/most-reliable first:
  native `<select>` via Playwright's `selectOption` (matches by visible
  text/label, falling back to the option's `value` attribute); AntD
  `<Select>` via React fiber traversal straight to the controlled
  component's `onChange` (matches option text against the fiber's
  `options`/children where available, otherwise passes the raw value
  through); and, for everything else (react-select, MUI, Headless UI,
  `role=combobox`), a real click on the trigger followed by a click on
  the matching option — including options rendered into a portal under
  `<body>` rather than as a DOM descendant of the trigger (discovered
  via `aria-controls`/`aria-owns` or well-known dropdown container
  shapes). Returns `{ ok, strategy: 'native'|'fiber'|'open-click',
  value }`; on total failure the error lists every strategy tried and
  why. Fixes BUG-1 / implements FEAT-2 from the 2026-04-30 Datto RMM
  field report — AntD's `<Select>` didn't reliably open for `ghax
  click`'s synthetic pointer events.
- `ghax fill` is now Monaco-aware: when the resolved target sits inside
  a `.monaco-editor` / `[data-mode-id]` container, `fill` routes
  through `monaco.editor.getEditors()` (matching the editor whose DOM
  node contains the target) and calls `setValue()` instead of the
  native-setter path, which never reached Monaco's virtualized text
  layer. All other `fill` behavior (React/Angular/Material paths) is
  unchanged. Fixes BUG-4 / implements FEAT-5 from the same field
  report — Datto RMM, Splunk, Grafana, Postman, and GitLab's Web IDE
  all embed Monaco for script/query editors.
- `ghax downloads [--last N]` — list file downloads captured while
  attached: url, site-suggested filename, resolved final path, state
  (inProgress/completed/canceled), byte counts, and timestamps. Backed
  by browser-level CDP `Browser.downloadWillBegin` / `downloadProgress`
  events in a 200-entry ring buffer.
- `ghax attach --downloads-dir <path>` — override where attached-browser
  downloads land (default: the user's real `~/Downloads`).

### Changed
- **BREAKING:** `ghax cookies` no longer dumps every cookie in the whole
  browser profile with raw values by default. It now scopes to cookies
  applicable to the **active tab's URL** (via Playwright's own
  domain/path/secure applicability match — correctly handles
  subdomains, localhost, and IP+port) and **redacts cookie values**
  (`value: "<redacted, N chars>"`). To reproduce the old behavior, run
  `ghax cookies --all --values`. New flags: `--all` (whole-profile
  dump), `--domain <d>` (filter by domain substring/suffix), `--url
  <u>` (applicability filter against an explicit URL instead of the
  current tab), `--values` (show raw values in any mode), and `--has
  <name>` (exit `0`/`1` — a scripting primitive for "did login land?").
  Prompted by
  [docs/reports/resolved/2026-06-23-setsail-localhost-dev-session.md](./docs/reports/resolved/2026-06-23-setsail-localhost-dev-session.md),
  which found the unscoped dump (every domain the profile had ever set
  a cookie for, raw session tokens included) was both a privacy hazard
  and unusable for the actual task of confirming a dev-login landed.

### Docs
- README now documents that `ghax eval` awaits Promises and async
  IIFEs automatically (Rec 3 of the same report) — earlier confusion
  about "empty" eval output turned out to be shell-side `grep`/`sed`
  filtering, not ghax swallowing async results.
- `llms.txt` now teaches installing agents how to register the ghax
  skill/memory files in the user's agent of choice — Claude Code
  (`~/.claude/skills/`) plus per-project memory files for Codex,
  Cursor, Aider, Continue, Windsurf, and Gemini CLI. Previously the
  skills were only listed as "Optional" references, so agents
  following the one-paste install left the user without discoverable
  skills.

### Fixed
- **Install defect**: the cargo-dist one-liner installers
  (`ghax-installer.sh` / `ghax-installer.ps1`, published as release
  assets) only ever installed the `ghax` binary — cargo-dist's installer
  generator has no concept of the daemon bundle riding along in the
  release archive via `dist-workspace.toml`'s `include`. A user running
  the advertised `curl … | sh` one-liner got a binary that failed
  `ghax attach` with `Cannot locate ghax-daemon.mjs`, because nothing
  ever copied it out of the download's temp dir. `ghax attach` now
  self-heals: if the bundle can't be found through the existing tiers
  (env var, adjacent to the binary, XDG stable dir, dev checkout), it
  downloads the matching platform archive straight from GitHub Releases,
  verifies its SHA-256 against the published checksum, and lifts
  `ghax-daemon.mjs` into `~/.local/share/ghax/`. The existing
  bootstrap-on-missing-module retry then installs `node_modules`
  (playwright/source-map) as before. Opt out with `GHAX_NO_SELF_HEAL=1`.
  Verified live: a scratch install of the real published v0.4.3 archive
  (binary only, no daemon) failed `ghax attach` exactly as described;
  the same scratch layout with the self-heal fix compiled in
  successfully downloaded, verified, and installed the bundle, then
  attached to a live Edge session end to end.
- `scripts/install-release.sh` (used directly and as `ghax update`'s
  fallback path) required the `gh` CLI + auth for every download despite
  its header claiming a curl fallback — `gh release download` was called
  unconditionally. Since the repo is public, plain `curl` against
  GitHub's release-download URLs needs no auth at all; the script now
  tries curl first for both version resolution and asset download, and
  only falls back to `gh` if curl fails and `gh` happens to be installed.
- **Downloads in an attached browser now behave normally** — correct
  folder, correct site-suggested filename with extension. Playwright's
  `connectOverCDP` issues `Browser.setDownloadBehavior` with behavior
  `allowAndName` and a downloadPath pointed at its own temp
  `playwright-artifacts-*` dir, which hijacked the *entire real
  browser's* download settings: files landed as extension-less GUIDs
  (e.g. `75af83ea-…-d9851e02d57b`) in `/var/folders/**` instead of
  `~/Downloads/report.csv`. The daemon now opens its own browser-level
  CDP session after attach and re-asserts `behavior: 'allow'` with
  `downloadPath` = the real Downloads dir (or `--downloads-dir`), and
  re-asserts again on each `new-window`. `'allow'` (not `'allowAndName'`)
  is what restores the site-suggested name + extension; Chromium then
  owns collision de-duping.
- **`ghax back` / `ghax forward` no longer hang ~30s on back/forward-cache
  restores.** Both waited on `domcontentloaded`, but when Chromium serves the
  target history entry from the bfcache it fires `pageshow`, never a fresh
  `DOMContentLoaded` — so the navigation promise blocked until `goBack`/`goForward`'s
  30s default timeout every time bfcache kicked in. Under the smoke suite's
  no-timeout RPC client this stalled the whole run (and could leave the page
  mid-navigation, so a follow-up read saw the wrong URL). They now wait on
  `commit` (which fires for both fresh loads and bfcache restores) with an
  explicit 15s backstop timeout, so history navigation returns promptly and
  lands on the correct entry.
- **The daemon now logs and survives an otherwise-unhandled async error**
  instead of dying silently. A stray rejection or throw inside a CDP event
  handler (where no caller is awaiting a promise) used to take the whole Node
  process down, leaving the RPC socket dangling so the next `ghax` command
  failed with a bare connection error. `unhandledRejection` / `uncaughtException`
  are now caught and written to the daemon log (`<state_dir>/ghax-daemon.log`),
  and the daemon keeps serving.
- **Daemon now survives `ghax attach` under a harness / job-control shell.**
  `attach` spawned the Node daemon inside the CLI's own process group, so any
  caller that reaps the `ghax attach` command's process group on exit — Claude
  Code's Bash tool, CI runners, and terminal job-control that SIGHUPs the group
  on shell close — swept the daemon up in the same signal. The daemon ran its
  clean `shutdown()` (which unlinks its own state file) and exited, so the very
  next command reported `not attached` / `daemon (pid N) is not running` even
  though attach printed success. The daemon is now spawned via `setsid()` into
  its own session (new session + process group, no controlling terminal),
  insulating it from group signals and terminal-close SIGHUP alike.
  (Field report: `docs/reports/resolved/2026-06-06-edge-attach-daemon-not-persisting.md`.)
- `ghax status` now surfaces the daemon log path (`<state_dir>/ghax-daemon.log`,
  as a `daemonLog` field in `--json` and a `log` line in the human view). When
  no live daemon is found it also echoes the daemon's last logged event, so a
  silently-departed daemon self-reports its shutdown reason (`shutdown: SIGTERM`,
  `shutdown: idle`, `browser disconnected …`) instead of a mute `not attached`.
- `scripts/install-release.sh` resolved `SCRIPT_DIR` from `$0` *after*
  `cd`-ing into the temp download dir, so the bootstrap-daemon-runtime
  step crashed with `cd: scripts: No such file or directory` whenever
  the script was invoked via a relative path (e.g. the documented
  `bun run install-release`). `SCRIPT_DIR` is now captured before any
  `cd` runs. `release.sh`'s call into the script wasn't affected
  because it already uses an absolute path.
- **`ghax gif` no longer crashes on ffmpeg 8.x** — `ffmpeg render failed
  (exit 190)` on every recording. A GIF recording screenshots the
  *active* viewport of the user's real, shared browser window after
  each step; that window can change size mid-recording (a resize, a
  devtools panel, another agent sharing the same profile). ffmpeg 6/7
  tolerated a frame-size change partway through the `image2` sequence
  (just a "Reconfiguring filter graph" warning), but ffmpeg 8's
  threaded filter scheduler hits an internal crash
  (`Error while filtering: Internal bug, should not have happened`,
  exit 190) the moment `paletteuse`'s framesync sees a reconfigured
  input. Frames are now probed with `ffprobe` and any frame whose
  dimensions differ from the first is letterboxed to match *before*
  ffmpeg ever decodes the sequence, so the mismatch can't reach the
  filter graph — correct on every ffmpeg version, not a version-gated
  workaround. Best-effort: skipped silently if `ffprobe` isn't on
  PATH. Both ffmpeg passes now also capture and print ffmpeg's own
  stderr tail on failure instead of just an exit code.

## [0.4.3] - 2026-05-11
### Added
- `ghax update` — install the latest published GitHub release in place.
  `--check` is a dry-run that reports the latest tag; `--to vX.Y.Z`
  pins a specific version. Reuses `scripts/install-release.sh` (local
  if running from a checkout, otherwise fetched from `main`) so the
  archive download, SHA-256 verification, and daemon-runtime bootstrap
  remain a single source of truth.
- `ghax attach` now prints a one-line stderr banner when a newer
  release is available. The check is cached at
  `<XDG_DATA_HOME>/ghax/version-check.json` for 24h and refreshed in
  a fork-and-detach child, so foreground attach gains zero latency.
  Suppressed when stderr isn't a TTY or `GHAX_NO_UPDATE_CHECK=1`.

### Fixed
- `ghax attach` failed with "Cannot locate ghax-daemon.mjs" whenever
  it was launched from a working directory outside the project — the
  resolver only checked next to the (symlink-resolved) binary and a
  cwd walk-up, neither of which matches what `install-link.sh` and
  `install-release.sh` actually do. The resolver now also checks the
  XDG install location at `$XDG_DATA_HOME/ghax/ghax-daemon.mjs`
  (default `~/.local/share/ghax/ghax-daemon.mjs`). Smoke check added
  to lock the behavior in.
- `click` no longer reports `{ ok: true }` for clicks that landed but
  produced no observable effect. The handler now takes a cheap
  before/after observation and returns `dialogDismissed`, `urlChanged`,
  `preDialogCount`, `postDialogCount`, and `observedMs` alongside `ok`.
  Default budget is 300ms, configurable with `--observe-ms <n>` (e.g.
  `1500` for HubSpot-style confirm modals that wait on a network save
  before unmounting). `--no-observe` skips the observation entirely
  for callers that want the old shape (benchmarks, tight loops).
  Real-world repro: a HubSpot "Save changes?" alertdialog where the
  trusted click was dispatched correctly but `loc.click()` resolved
  ~1.3s before React actually unmounted the dialog — agents would see
  `ok: true`, retry, and double-save. With the new fields, callers
  can branch on `dialogDismissed === false`.
- `snapshot` now scopes per-node Locators to the auto-detected modal
  when dialog-scope kicks in, not just the rendered ARIA tree. Before
  this fix, the displayed tree was modal-only but `getByRole(...)`
  ran against the whole page — any same-named button outside the
  modal (e.g. a hidden zombie left by the previous render) could
  trigger strict-mode errors or, on layouts where Playwright's pick
  resolved uniquely, silently click the wrong element. Stacked
  dialogs (HubSpot puts an `alertdialog` over an already-open
  `dialog`) hit this routinely.
- `console --dedup` smoke check is now resilient to a warm daemon.
  The console `CircularBuffer` persists across smoke runs against
  the same daemon, and the test previously seeded a literal marker
  string and asserted `count === 5` — re-running smoke without
  detaching merged 5 leftover entries with 5 fresh ones and reported
  count=10. The seeded marker is now per-run (Date-based), so prior
  buffer state cannot collide with a fresh run's emits.

### Added
- **Bucket A payload-reduction sprint** — six flags and one new verb
  to cut context cost for LLM operators driving ghax (sourced from a
  field report):
  - `screenshot --full-page` — kebab-case alias for the v0.1
    `--fullPage`, matching the rest of the CLI convention. Both
    forms accepted.
  - `tabs --filter <regex> --fields <csv>` — server-side regex
    filter (case-insensitive, matched against url + title) and
    field projection (id, title, url, active). Cuts ~200 bytes per
    google-product tab.
  - `eval --max-bytes <N>` — caps the stringified eval result at
    N utf-8 bytes. On trip, returns `{value, truncated: true,
    originalBytes}`; when under cap the shape is unchanged.
  - `text --selector <sel> --length <N> --skip <M>` — scoped,
    paged page-text dumps. Replaces hand-rolled
    `document.body.innerText.substring(...)`.
  - `upload <@ref|selector> <path>[,<path>…]` — first-class file
    upload verb wrapping Playwright's `locator.setInputFiles`.
    Comma-separated paths trigger multi-file mode.
  - `snapshot --compact` now suppresses the cursor-interactive
    pass when paired with `-i`. Explicit `-C` still forces it on.
    Large SPAs shrink measurably in compact mode.
- **Bucket B — architectural fixes** (sourced from a field report):
  - `ghax batch '<json-array>'` — one-round-trip sequence executor
    (TOK-09). Unlike `chain` (stdin, N round-trips), `batch` parses
    the inline JSON client-side, ships the whole plan in a single
    RPC, and **auto-re-snapshots between steps that reference
    `@e<n>` refs** so the ref map always resolves against the
    current DOM. That directly fixes the JNR-03 mid-sequence ref-
    shift pattern observed on Material / React forms (comboboxes
    opening mid-plan and reindexing the ARIA tree). Opt out of the
    auto-snapshot with `--no-auto-snapshot`; `--no-stopOnError`
    keeps running past a failed step. Results always emit as JSON.
  - `snapshot` is now **dialog-aware by default** (JNR-06). When an
    open modal is present (`[role=dialog]`, `[role=alertdialog]`,
    native `<dialog open>`, or `[aria-modal=true]`), the walker
    treats the top-most visible modal as the new root — so the
    outer app's `aria-hidden="true"` no longer swallows every
    interactive element inside the modal. Fall back to the old
    body-rooted behavior with `--no-dialog-scope`.
  - `fill` expands the framework-safe path to cover Angular and
    Material (JNR-04). React's native-setter + `input` pattern was
    already there; now the handler also dispatches `blur` (so
    Angular's `FormControl.markAsTouched` runs and pristine/dirty
    validators fire) and handles `contenteditable` hosts (Material
    chip inputs, rich editors) via `textContent` + a proper
    `InputEvent('insertText')`.
  - `state.rs::require_daemon` gives a more actionable message when
    state is stale (JNR-01): if a ghax daemon is alive on the
    9222–9230 scan range but our state file is missing, the "no
    daemon state" error now hints at the live port and says
    `ghax attach` will re-pair with it; the pid-mismatch branch
    spells out `ghax detach && ghax attach` as the fix.
- **Bucket C papercut bundle** — five quality-of-life fixes for LLM
  operators driving ghax (sourced from a field report):
  - `ghax attach` is now silent on fresh success (POSIX convention).
    Pass `--verbose` or set `GHAX_VERBOSE=1` to restore the
    `attached — pid / port / browser` one-liner. `already attached`
    keeps printing because that's informational, not success.
  - `ghax status` surfaces the active tab id + first 60 chars of its
    title as a new `active` row — matters most in multi-agent sessions
    where `new-window` parked the agent on a non-obvious tab.
    `status --json` gains `activeTabId`, `activeTabTitle`,
    `activeTabUrl` fields alongside the existing counts.
  - `ghax eval` auto-retries once past a navigation-in-flight
    (`Execution context was destroyed` / `Target closed` / frame
    detached). The daemon waits up to 3s for the next `load` event
    and re-issues the evaluate — matches what a human would do
    manually with `wait --load && eval …`.
  - Rust CLI's RPC client single-retries transient transport errors
    (connection refused/reset/timeout) after a 50 ms pause, so a
    daemon that briefly blinks (post-spawn warm-up, GC pause, hot
    reload) doesn't bubble up a user-visible failure. Semantic
    errors (daemon answered with `ok: false`) are not retried — those
    are real command failures, not flake.
  - `ghax --help` splits the overloaded `wait` line into three:
    `wait <selector>` (most common), `wait <ms>`, and
    `wait --networkidle | --load`. `eval` gains a `# auto-retries
    once past a nav-in-flight` inline note. `attach` lists
    `[--verbose]`.

### Docs
- **Known browser quirks** section in `CONTRIBUTING.md` covers two
  not-a-ghax-bug patterns that surface when driving a real browser:
  Chrome 113+ ignores `--remote-debugging-port` on the default
  user-data-dir (fix: pass `--user-data-dir=<path>`); and Google's
  anti-bot on sensitive pages refuses to render when
  `navigator.webdriver` is set (mitigation: launch with
  `--disable-blink-features=AutomationControlled`; for flows where
  even that fails, detach / do the step manually / re-attach).

### Changed
- Pre-commit hook (`.githooks/pre-commit`) + `scripts/check.sh` run
  the same typecheck + `cargo check` + daemon bundle build that CI
  runs, in ~3s on an incremental checkout — so breakage surfaces
  before push. Enable per-clone with `git config core.hooksPath .githooks`.

## [0.4.2] - 2026-04-20

### Fixed
- **BUG-001** — auto-bootstrap daemon's Playwright runtime on fresh
  attach. Release archives ship `dist/ghax-daemon.mjs` without a
  sibling `node_modules/`, so the first `ghax attach` against a
  fresh install used to fail with `Cannot find package 'playwright'`.
  `attach.rs` now detects the missing-module sentinel and runs
  `scripts/bootstrap-daemon-runtime.sh` (npm install playwright +
  source-map) before the second attempt. Version literals
  (`PLAYWRIGHT_VERSION`, `SOURCE_MAP_VERSION`) live at module level
  and can be overridden by a sibling `package.json` if one is
  present — so release archives can ship a real package.json and
  skip the constants entirely.

### Docs
- Reproducible cross-tool benchmark — `test/benchmark.ts` now reads
  `GHAX_BIN` env var so the same 7-step workflow (launch → goto →
  text → js → screenshot → snapshot → close) runs against any
  binary. First published baseline: ghax 65ms/cmd, gstack 56ms/cmd,
  agent-browser 178ms/cmd, playwright-cli 476ms/cmd.

## [0.4.1] - 2026-04-19

First public release. **The Rust CLI rewrite** — ghax is now a ~2.6 MB
Rust binary that talks to the unchanged Node daemon over HTTP. ~3×
faster cold start (P50 ~20 ms vs ~70 ms), ~20× smaller download,
distributed as platform-specific binaries via cargo-dist for 5 target
triples (macOS x64/ARM, Linux x64/ARM, Windows x64).

### Breaking
- Two error-surface tightenings fell out of the `evalInTarget` helper
  consolidation. Both are behavior improvements but worth flagging for
  anyone with scripted error handling:
  - `ext storage` used to return `{ ok: true }` when the underlying JS
    expression threw. It now throws a `DaemonError` (exit code 4) with
    the exception details, so a failed `chrome.storage.*.set` no longer
    silently looks successful.
  - `ext message` used to return `null` when the cross-extension
    `chrome.runtime.sendMessage` threw outside its inner try/catch. It
    now throws a `DaemonError` as well.

### Added
- 5-target release matrix via cargo-dist (macOS x64/ARM, Linux x64/ARM,
  Windows x64).
- Shell + PowerShell installer scripts that download from this repo's
  GitHub Releases. All distribution stays inside `kepptic/ghax` — no
  Homebrew tap, no crates.io publish, no npm publish required.
- Daemon discovery precedence in `attach.rs`: (1) `$GHAX_DAEMON_BUNDLE`
  env var, (2) sibling of CLI binary, (3) dev fallback at
  `<repo root>/dist/ghax-daemon.mjs`.
- Smoke suite (`test/smoke.ts`) reads `GHAX_BIN` env var so the same 80
  checks run against any binary. 80/80 against the Rust binary in 31.3s.
- `console --since <epoch-ms>` and `network --since <epoch-ms>` filter
  buffer entries server-side, so callers (notably `qa` and `canary`)
  don't have to ship hundreds of irrelevant entries across the HTTP
  RPC just to discard them locally. `console` also accepts `errors:
  true` via RPC opts so the daemon drops non-error levels before
  serialising; the Rust CLI uses this on the hot path.
- `ghax xpath <expression> [--limit N]` — query the page's DOM with an
  XPath expression, return every matching element with its tag, text
  preview, and bounding box. XPath is also usable via Playwright's
  `xpath=...` prefix in every selector-accepting command (`click`,
  `fill`, `screenshot`, `is`, etc.).
- `ghax box <@ref|selector>` — return `{x, y, width, height}` of the
  first matching element. Resolves snapshot refs (`@e3`, `@c1`) or any
  selector form.
- `ghax attach --capture-bodies[=<url-glob>]` — opt-in response-body
  capture. Without a pattern, captures every JSON/text-like response
  (application/json, text/\*, javascript, xml, html, css, graphql)
  up to 32KB each. With a glob (e.g. `'*/api/*'`), restricts to
  matching URLs so browsing doesn't blow memory on images or chunks.
  Bodies past 32KB truncate with a `[truncated N bytes]` marker.
  Included in HAR export when the content is available.
- `ghax console --source-maps` — resolve bundled stack frames back to
  their original source locations via the page's source maps. Each
  captured `pageerror` already parses its stack; with `--source-maps`,
  every frame is run through the daemon's source-map cache. Silent
  fallback to the bundled frame on any failure. Adds ~60KB to the
  daemon bundle for the `source-map` library; zero cost when the flag
  isn't used.
- `ghax shell` — interactive REPL. Reads commands from stdin, tokenises
  with shell-ish quoting, re-enters the main dispatcher per line. One
  process for the whole session, so the per-command Bun spawn cost goes
  away. Measured 1.8× faster for 10-command batches (138ms/cmd vs
  247ms/cmd for separate invocations). Works as a pipe or TTY prompt.
- Disconnect recovery. The daemon now listens for
  `browser.on('disconnected')` and self-shuts cleanly when the user's
  browser quits or a scratch browser crashes. State file gets cleared,
  next `ghax attach` is fresh. CLI-side, Playwright "browser has been
  closed" / "Target page has been closed" errors get rewritten to
  "browser has disconnected — run `ghax attach` to reconnect".
- `ghax try [<js>] [--css <rules>] [--selector <sel>] [--measure <expr>]
  [--shot <path>]` — live-injection fix-preview. Composable wrapper over
  `page.evaluate` + `page.screenshot` for the "mutate the live page,
  measure, maybe screenshot" loop. Revert = reload the page.
- `ghax perf [--wait <ms>]` — Core Web Vitals + navigation timing. Reads
  LCP (with size + URL), FCP, FP, CLS, TTFB, INP, long-task count, plus
  full navTiming breakdown. LCP/CLS/longtask come via a buffered
  PerformanceObserver.
- `ghax find <url-substring>` — list tabs whose URL contains the
  substring. Returns `[{id, url, title}]`.
- `ghax new-window [url]` — open a new OS-level window via
  `Target.createTarget({ newWindow: true, background: true })`. Same
  profile, so auth + extensions carry over. Does NOT steal focus.
- `ghax tab <id> --quiet` — skip `bringToFront`. Lets an agent lock onto
  a tab without raising the window or stealing focus.
- `ghax attach` ergonomics: auto-port fallback (scans :9222-9230 and
  picks the first free one on `--launch`), multi-CDP picker, `--headless`
  flag (scratch-profile only), and a clearer kind-mismatch error when
  `--browser chrome` is asked for but only Edge is running.
- `ghax console --dedup` — groups repeated entries by (level, text)
  into `[{level, text, count, firstAt, lastAt, url, source, stack}]`
  sorted by count desc. On capture, `pageerror` events now include a
  parsed stack `[{fn, url, line, col}]` via a new V8 stack-trace parser.
- `ghax network --status <code|family|range>` filter — `--status 404`
  (exact), `--status 4xx` (family), `--status 400-499` (range).
- `ghax network --har <path>` — export captured entries as HAR 1.2 JSON
  consumable by Charles, har-analyzer, WebPageTest, and the Chrome
  DevTools network panel.
- Request + response **headers** captured on every network entry (not
  just URL + status). Response `statusText` and `duration` also
  captured.
- `test/cross-browser.ts` + `bun run test:cross-browser` — iterates every
  Chromium-family browser `detectBrowsers()` finds, launches each
  headless in a disposable scratch profile, runs the full smoke suite
  against it, tabulates pass/fail + timing per browser. First baseline:
  Edge 64/64 in 24.3s, Chrome 64/64 in 26.5s.
- `test/benchmark.ts` + `bun run test:benchmark` — headless CLI benchmark
  against gstack-browse, playwright-cli, and agent-browser on a
  6-step workflow.
- `ghax profile [--duration sec] [--heap] [--extension <id>]` — CDP
  `Performance.getMetrics` snapshot for the active tab or an
  extension service worker. Optional duration-based delta capture and
  heap snapshot (writes a `.heapsnapshot` loadable in DevTools).
- `ghax console --follow` / `ghax network --follow` / `ghax ext sw <id>
  logs --follow` — live Server-Sent-Events streaming. Daemon exposes
  `/sse/console`, `/sse/network`, `/sse/ext-sw-logs/<ext-id>`; CLI
  consumes and prints each event as JSON. Ctrl-C exits 0.
- `ghax ext sw <id> logs [--last N] [--errors]` — dedicated SW
  console buffer (subscribes to `Runtime.consoleAPICalled` +
  `Runtime.exceptionThrown` on first call). Persists across reads,
  auto-resubscribes after hot-reload.
- `ghax ext popup <id> eval <js>` + `ghax ext options <id> eval <js>`
  — same shape as `ext panel`, for the popup and options pages.
- `ghax diff-state <before.json> <after.json>` — structural JSON
  diff. Emits RFC-6901-style paths with `+` / `-` / `~` prefixes.
- `ghax ship [--message "..."] [--no-check] [--no-build] [--no-pr]
  [--dry-run]` — opinionated commit + push + PR workflow.
- `ghax canary <url> [--interval sec] [--max sec] [--out r.json]
  [--fail-fast]` — periodic prod health check. Goto + snapshot +
  capture console errors + HTTP >=400 responses per cycle.
- `ghax review [--base origin/main] [--diff]` — emits a Claude-ready
  review prompt wrapping the branch's diff against a base.
- `ghax pair status` — v0 SSH-tunnel setup instructions.
- `ghax qa` — orchestrated QA pass over a URL list.
- `ghax qa --crawl <root>` — auto URL discovery via `<root>/sitemap.xml`,
  falls back to same-origin `<a href>` scraping up to `--depth N` hops.
- `ghax is <visible|hidden|enabled|disabled|checked|editable>
  <@ref|selector>` — assertion command. Exit 0 if condition holds, 1
  otherwise.
- `ghax storage [local|session] [get|set|remove|clear|keys] [key]
  [value]` — page-level localStorage / sessionStorage.
- `ghax ext message <ext-id> <json-payload>` — `chrome.runtime.sendMessage`
  wrapper.
- `ghax gesture dblclick <x,y>` + `ghax gesture scroll <dir> [amount]` —
  real CDP `Input.dispatch*` gestures.
- `ghax attach --launch --load-extension <path> [--data-dir <path>]` —
  pass-through for Chrome's `--load-extension` + scratch profile.
- **Invariant enforcement**: `ctx.refs` is now cleared when the active
  tab changes (via `tab <id>` or `new-window`). Previously the
  "refs survive only until next snapshot" rule held within a tab but
  broke across tab switches — `@e3` from tab A could silently resolve
  against tab B's DOM. A new smoke check (`refs cleared on tab switch`)
  asserts the invariant.
- `test/smoke.ts` — 80-check harness against a live browser.
- `test/hot-reload-smoke.ts` — fully scripted hot-reload verification.
- `test/fixtures/test-extension/` — minimal MV3 fixture.

### Changed
- ghax CLI: TypeScript/Bun → Rust 2021 edition. Single source of truth.
- Distribution: 61 MB Bun-compiled universal blob → ~2.6 MB stripped Rust
  binary on Apple Silicon (~10 MB on Linux x64) per platform.
- Cold start: ~70 ms (P50) → ~20 ms (P50). P99 ~600 ms → ~20 ms.
- Build: now requires Rust toolchain (1.80+). Bun stays as a dev tool for
  the daemon bundle (`bun build --target=node`) and the test runner.
- Daemon DRY pass: three new helpers collapse repeated shapes.
  `evalInTarget()` centralises nine `Runtime.evaluate` sites with
  consistent `exceptionDetails` handling. `getSwTarget()` owns the
  find-sw / pool.get / Runtime.enable dance across five extension
  verbs. `withCdpSession()` owns the session open + try/finally +
  detach lifecycle across five gesture/profile sites.
- Rust CLI DRY pass: new `time_util` module consolidates three copies
  of the ISO-8601 / days-to-ymd logic; new `qa_common` module shares
  the `console_errors_since` / `failed_requests_since` filters
  between `qa` and `canary`, with the filtering now happening
  daemon-side via the new `since:` opt.
- `dispatch.rs` swaps a hand-rolled percent-encoder for the
  `urlencoding` crate; `qa.rs` swaps a hand-rolled URL resolver for
  `url::Url::join`.
- `require_daemon` (Rust) now trusts `/health` as the liveness
  signal and only falls back to the `kill(pid, 0)` syscall when
  `/health` fails — every CLI invocation shaves a syscall.
- `snapshot.ts` caches `getComputedStyle()` results per element for
  the duration of one walk. The cursor-interactive pass used to
  force-recalc styles O(n · depth) times on SPA-sized trees; now
  O(n) via a scoped `WeakMap`.
- Daemon: `pageTargetId()` caches the target id on a `WeakMap<Page>`.
  Every command that walks tabs used to pay a full CDP round-trip
  per page per call. With the cache, the hot path is O(1).
- Daemon: `tabs` and `find` handlers now fan out per-page
  `pageTargetId` + `page.title()` in parallel with `Promise.all`
  instead of a serial await loop.
- `snapshot.ts`: the aria-tree disambiguation pass used to call
  `parseLine()` twice per line. Parsed once into a reused array —
  meaningful on large SPAs.
- `attach.rs` simplification (post-/simplify pass): collapsed the
  two-function `spawn_daemon` + `spawn_daemon_with_retry` recursion-
  with-flag into a single `for attempt in 0..2` loop. Extracted
  `build_daemon_cmd()` and `is_missing_module()` helpers.
- Bash scripts factor out `scripts/bootstrap-daemon-runtime.sh` — now
  the single source of truth for the daemon's `npm install` step.
  `install-link.sh` and `install-release.sh` both delegate to it.
  Includes version-mismatch detection.
- `release.sh` swaps `cargo build --release` (30-90s, artifact unused)
  for `cargo update --workspace` (~1s) — the local build was only there
  to refresh `Cargo.lock` after the version sed; CI builds the
  authoritative artifact.
- `ghax ext list` enriches each entry with manifest-derived `name`,
  `version`, and `enabled` fields.
- `ghax attach` defaults changed: no `--port` now scans :9222-9230 for
  existing CDPs. Pass `--port <n>` explicitly to opt out of the scan.
- `ghax attach --browser <kind>` now filters the scan too.
- Network capture now stores request + response headers, response
  `statusText`, and per-request `duration`.
- `bun run install-link` / `bun run uninstall-link` — symlink
  `dist/ghax` into `~/.local/bin` so the binary resolves from any
  shell without the caller qualifying the path. Idempotent, reversible.
- README reflects v0.4 features, expanded surface, and new debugging
  primitives (`perf`, `try`, `console --dedup`, `network --har`).
- Trimmed a "BUG-001" ticket label out of the user-facing daemon-failure
  error message; the surrounding text already explains the fix.

### Fixed
- Shadow-DOM selector generation: direct children of a `ShadowRoot`
  were emitting an empty segment. Now falls back to `walker.parentNode`
  when `parentElement` is null at the shadow boundary.
- Shadow-DOM selectors use ` >> ` (Playwright's chain combinator)
  instead of the invented `>>>`.

### Removed
- The Bun CLI source — `src/cli.ts` (~2,071 lines) and
  `src/browser-launch.ts` (~230 lines). The `bin/ghax` shim now
  resolves to `target/release/ghax` (Rust) only; the Bun fallback
  paths are gone.
- The `dev` package.json script (`bun run src/cli.ts`) — no source
  CLI to hot-reload anymore. Use `cargo run --release` for the Rust
  equivalent.
- The Bun-compiled `dist/ghax` binary — the `build` script now
  bundles the daemon only.

## [0.3.0] — 2026-04-18

### Added
- `ghax ext hot-reload <ext-id>` — MV3 seamless reload. Reads the extension
  manifest, fires `chrome.runtime.reload()` without awaiting, waits for the
  service worker to restart, then re-injects each declared `content_scripts`
  entry (JS + CSS) into every open tab whose URL matches the manifest's
  `matches` patterns. Returns per-tab `{tabId, url, status, error?}`. Flags:
  `--wait <seconds>` (default 5), `--no-inject`, `--verbose`. Exit codes
  3 (ext not found), 4 (CDP error), 5 (SW didn't return), 6 (some tabs failed).
- `ghax gif <recording> [out.gif]` — replay a recording and stitch a GIF via
  ffmpeg (2-pass palette for clean colors). Flags: `--delay ms` (default
  1000), `--scale px` (default 800), `--keep-frames` for debugging.
- Shadow-DOM aware snapshot cursor scan. Recursively walks open shadow roots
  and emits Playwright chain selectors (`host >> inner`) so click/fill
  commands keep working on custom elements (Shoelace, Lit, Polymer, etc.).
- Deprecation hint on `ghax ext reload` when the extension declares content
  scripts — suggests `hot-reload` instead.
- Exit-code propagation from daemon to CLI for domain-specific errors
  (missing ext, SW timeout, etc.).

## [0.2.0] — 2026-04-18

### Added
- `ghax snapshot -a -o <path>` — annotated screenshot: red overlay boxes +
  `@e<n>` labels composited onto a full-page screenshot via an injected SVG
  (avoids re-layout on React pages).
- `ghax viewport <WxH>` — resize the active tab's viewport.
- `ghax responsive [prefix] [--fullPage]` — triple-shot at mobile (375x667),
  tablet (768x1024), desktop (1440x900) widths with the viewport restored
  after.
- `ghax diff <url1> <url2>` — naive line-based text diff between two pages.
- `ghax chain` — reads a JSON array of `{cmd, args?, opts?}` from stdin and
  dispatches the steps sequentially, returning an array of per-step results.
- `ghax record start [name] / stop / status` + `ghax replay <file>` — daemon
  captures every RPC (except meta + read-only queries) into
  `.ghax/recordings/<name>.json`, then replay walks the file and
  re-dispatches.

## [0.1.0] — 2026-04-18

### Added
- Flagship `ghax browse` — attach to a running Chrome or Edge via CDP.
- Daemon architecture: compiled Bun CLI → HTTP → Node ESM bundle daemon
  (Playwright's `connectOverCDP` hangs under Bun 1.3.x, so the daemon runs
  under Node). Auto-shuts after 30min idle.
- Tab commands: `tabs`, `tab`, `goto`, `back`, `forward`, `reload`, `eval`,
  `text`, `html`, `screenshot`, `cookies`, `wait`.
- Accessibility-tree snapshots with `@e<n>` refs (`ghax snapshot -i`).
  Includes a cursor-interactive pass for Radix / Headless UI popovers that
  never land in the a11y tree.
- Interaction: `click`, `fill` (React-safe native setter + input event),
  `press`, `type` — all ref- or selector-addressable.
- Console + network capture from the moment of attach — rolling 5k-entry
  CircularBuffers, `--errors` and `--pattern` filters.
- MV3 extension internals:
  - `ghax ext list` / `targets` / `reload`
  - `ghax ext sw <id> eval <js>`
  - `ghax ext panel <id> eval <js>`
  - `ghax ext storage <id> [local|session|sync] [get|set|clear] [key] [value]`
- Real user gestures via CDP `Input.dispatchMouseEvent` /
  `Input.dispatchKeyEvent` (needed for `chrome.sidePanel.open()` and other
  user-gesture-required APIs).
- `--json` flag on every command for machine-readable output.
- `bun build --compile` single-binary CLI + Node ESM daemon bundle.

[Unreleased]: https://github.com/kepptic/ghax/compare/v0.24.6...HEAD
[0.24.6]: https://github.com/kepptic/ghax/compare/v0.24.5...v0.24.6
[0.24.5]: https://github.com/kepptic/ghax/compare/v0.24.4...v0.24.5
[0.24.4]: https://github.com/kepptic/ghax/compare/v0.24.3...v0.24.4
[0.24.3]: https://github.com/kepptic/ghax/compare/v0.24.2...v0.24.3
[0.24.2]: https://github.com/kepptic/ghax/compare/v0.24.1...v0.24.2
[0.24.1]: https://github.com/kepptic/ghax/compare/v0.24.0...v0.24.1
[0.24.0]: https://github.com/kepptic/ghax/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/kepptic/ghax/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/kepptic/ghax/compare/v0.21.3...v0.22.0
[0.21.3]: https://github.com/kepptic/ghax/compare/v0.21.2...v0.21.3
[0.21.2]: https://github.com/kepptic/ghax/compare/v0.21.1...v0.21.2
[0.21.1]: https://github.com/kepptic/ghax/compare/v0.21.0...v0.21.1
[0.21.0]: https://github.com/kepptic/ghax/compare/v0.20.3...v0.21.0
[0.20.3]: https://github.com/kepptic/ghax/compare/v0.20.2...v0.20.3
[0.20.2]: https://github.com/kepptic/ghax/compare/v0.20.1...v0.20.2
[0.20.1]: https://github.com/kepptic/ghax/compare/v0.20.0...v0.20.1
[0.20.0]: https://github.com/kepptic/ghax/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/kepptic/ghax/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/kepptic/ghax/compare/v0.17.7...v0.18.0
[0.17.7]: https://github.com/kepptic/ghax/compare/v0.17.6...v0.17.7
[0.17.6]: https://github.com/kepptic/ghax/compare/v0.17.5...v0.17.6
[0.17.5]: https://github.com/kepptic/ghax/compare/v0.17.4...v0.17.5
[0.17.4]: https://github.com/kepptic/ghax/compare/v0.17.3...v0.17.4
[0.17.3]: https://github.com/kepptic/ghax/compare/v0.17.2...v0.17.3
[0.17.2]: https://github.com/kepptic/ghax/compare/v0.17.1...v0.17.2
[0.17.1]: https://github.com/kepptic/ghax/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/kepptic/ghax/compare/v0.16.2...v0.17.0
[0.16.2]: https://github.com/kepptic/ghax/compare/v0.16.1...v0.16.2
[0.16.1]: https://github.com/kepptic/ghax/compare/v0.16.0...v0.16.1
[0.16.0]: https://github.com/kepptic/ghax/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/kepptic/ghax/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/kepptic/ghax/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/kepptic/ghax/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/kepptic/ghax/compare/v0.11.1...v0.12.0
[0.11.1]: https://github.com/kepptic/ghax/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/kepptic/ghax/compare/v0.10.1...v0.11.0
[0.10.1]: https://github.com/kepptic/ghax/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/kepptic/ghax/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/kepptic/ghax/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/kepptic/ghax/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/kepptic/ghax/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/kepptic/ghax/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/kepptic/ghax/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/kepptic/ghax/compare/v0.4.4...v0.5.0
[0.4.4]: https://github.com/kepptic/ghax/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/kepptic/ghax/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/kepptic/ghax/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/kepptic/ghax/compare/v0.3.0...v0.4.1
[0.3.0]: https://github.com/kepptic/ghax/releases/tag/v0.3.0
[0.2.0]: https://github.com/kepptic/ghax/releases/tag/v0.2.0
[0.1.0]: https://github.com/kepptic/ghax/releases/tag/v0.1.0

# Architecture

Reader-first summary of how ghax is put together today. For the design
history (why these choices were made, alternatives rejected, etc.) see
[`design/plan/02-architecture.md`](./design/plan/02-architecture.md).

## Shape

```
┌─────────────────────────────────────────────────────────────────┐
│  User's running Chrome / Edge / Chromium                        │
│  (--remote-debugging-port=9222, real profile, real extensions)  │
└────────────────────────────┬────────────────────────────────────┘
                             │ CDP (WebSocket)
                             ▼
┌─────────────────────────────────────────────────────────────────┐
│  ghax daemon (Node ESM bundle — dist/ghax-daemon.mjs)           │
│  Node 24+, unchanged from v0.4                                  │
│                                                                 │
│   Playwright's chromium.connectOverCDP   — tab-level ops        │
│   Raw CDP WebSocket pool (cdp-client.ts) — SW, side panels,     │
│                                            popups, gestures     │
│                                                                 │
│   ConsoleBuf + NetworkBuf (CircularBuffer, 5k entries each)     │
│   Active-tab pointer + ref map from last snapshot               │
│   Recording buffer (when ghax record is active)                 │
│                                                                 │
│   HTTP server on 127.0.0.1:<random>                             │
│   POST /rpc { cmd, args, opts }                                 │
│   GET  /sse/console  |  /sse/network  |  /sse/ext-sw-logs/<id>  │
│   GET  /health                                                  │
│   POST /shutdown                                                │
└────────────────────────────┬────────────────────────────────────┘
                             │ HTTP (unchanged RPC protocol)
                             ▼
┌─────────────────────────────────────────────────────────────────┐
│  ghax CLI (Rust 2024 edition — crates/cli/)                     │
│  ~2.6 MB stripped binary, ~20 ms cold start                     │
│                                                                 │
│   clap argv parsing → route to handler                          │
│   Handler → reqwest HTTP POST /rpc → serde_json → print result  │
│   SSE streams via reqwest async (console/network --follow)      │
│   Shell REPL via rustyline                                      │
│   Special cases: attach, detach, status, restart                │
└────────────────────────────┬────────────────────────────────────┘
                             │ stdout / stderr
                             ▼
                          User / agent
```

## Why CLI (Rust) + Daemon (Node)

Two processes, two runtimes, one reason per runtime:

- **Daemon stays Node** because Playwright's `connectOverCDP` is Node-only.
  The daemon is the working part of the stack; rewriting it means replacing
  Playwright, which is a separate project.
- **CLI moves to Rust** for distribution: the old Bun `--compile` output
  was 61 MB per platform. A Rust binary is ~2.6 MB stripped on Apple
  Silicon, ~10 MB on Linux x64. The HTTP RPC protocol is unchanged — Rust
  sends the same `POST /rpc { cmd, args, opts }` that Bun did.

Key performance numbers (Rust CLI vs old Bun CLI):
- **Cold start:** ~20 ms P50 (was ~70 ms P50, P99 ~600 ms under Bun).
- **Shell mode:** <15 ms/cmd (was ~30-40 ms/cmd).
- **End-to-end warm:** similar to before; dominant cost is now the RPC round
  trip to the daemon, not CLI startup.
- **Zero re-attach cost** — the daemon persists across invocations.

Build artifacts:
- `target/release/ghax` — Rust binary, ~2.6–10 MB depending on platform.
  Built via `cargo build --release` (or `npm run build:rust` for the
  in-repo shortcut).
- `dist/ghax-daemon.mjs` — ~77 KB Node ESM bundle (Playwright + source-map external).
  Built via `npm run build` (esbuild).

## Rust dependency surface

| Crate | Purpose |
|-------|---------|
| `clap` (derive) | Argv parsing |
| `reqwest` (blocking + stream) | HTTP client; blocking for simple commands, async for SSE |
| `tokio` | Async runtime for SSE streams and shell REPL |
| `serde` + `serde_json` | JSON encode / decode |
| `rustyline` | Shell mode REPL (readline-compatible) |
| `anyhow` | Error propagation |
| `which` | Cross-platform PATH lookup (ffmpeg, git, gh, node) |
| `ctrlc` | Clean Ctrl-C handling in REPL + canary poll loop |

Daemon dependency surface is unchanged: Playwright, Node built-ins.

## Daemon discovery (attach.rs)

When `ghax attach` spawns the daemon subprocess, it resolves the bundle
path in this order:

1. `$GHAX_DAEMON_BUNDLE` env var — explicit override.
2. Sibling of the CLI binary (`argv[0]/../ghax-daemon.mjs`) — covers
   Homebrew and direct-download installs where both files land together.
3. XDG install location:
   `$XDG_DATA_HOME/ghax/ghax-daemon.mjs` (default
   `~/.local/share/ghax/ghax-daemon.mjs`) — the convention used by
   both `scripts/install-link.sh` (dev) and `scripts/install-release.sh`
   (production). Lets `ghax attach` run from any cwd after a normal
   install.
4. Dev fallback: `<repo root>/dist/ghax-daemon.mjs` — works from any
   directory inside the git tree during local development.

## Serde type mirroring

The Rust CLI does not share TypeScript source with the daemon. Each RPC
return shape has a corresponding Rust struct with `#[derive(Deserialize)]`
in `crates/cli/src/`. These types are hand-mirrored from the TS
interfaces in `src/daemon.ts`. When the daemon changes a return shape,
the Rust struct must be updated in the same PR — see the CLAUDE.md
invariant.

## State

State lives in `.ghax/ghax.json` at the git root, or at `$GHAX_GLOBAL`
if that env var is set. Format:

```json
{
  "pid": 12345,
  "port": 54321,
  "browserKind": "edge",
  "browserUrl": "ws://127.0.0.1:9222/devtools/browser/<uuid>",
  "cwd": "/Users/gr/project",
  "startedAt": 1776601234000
}
```

Per-agent isolation uses `GHAX_STATE_FILE` — each agent points at its own
state file, gets its own daemon, owns its own active tab. No shared
mutable state.

Daemon auto-shuts after 30 minutes idle. A crashed daemon leaves an
orphaned state file; the next `attach` detects the dead pid and clears
it.

## The attach path

`ghax attach` has three modes, resolved in this order:

1. **Reuse** — `--port <n>` or `--data-dir <profile>` names a running
   browser. Without either, scan ports 9222-9230 and go back to the one
   this state file launched or named before (its CDP URL, which carries a
   per-process id, is kept in `<state file>.browser`). Any other browser is
   refused with its port and profile, or offered in a picker when stdin is
   a TTY: a browser whose session is detached for a moment looks unowned,
   and a bare attach once took one that way.
2. **Launch** — with `--launch`, spawn the requested browser kind with
   `--remote-debugging-port=<first free port in 9222-9230>`. Optional
   `--headless` adds `--headless=new` (the only headless mode that
   supports extensions). Scratch profile at `~/.ghax/<kind>-profile/`
   unless `--data-dir` points elsewhere.
3. **Fail** — nothing running, no `--launch`, so print instructions for
   relaunching the user's browser with the CDP flag.

`--browser <kind>` filters the scan. Asking for Chrome while only Edge
runs gives a useful error (or triggers a launch with `--launch`),
instead of silently attaching to Edge.

Playwright attaches with `connectOverCDP(url, { noDefaults: true })`.
Without it, Playwright treats the user's existing default context like one
it launched: it rewrites download behaviour and turns on focus and media
emulation. The daemon's own browser-level session makes one
`Browser.setDownloadBehavior` call at attach (`allow` + `--downloads-dir`,
or the browser's `default`), always with `eventsEnabled` so the
`downloads` verb gets `Browser.downloadWillBegin/Progress`.

## Ref resolution

`ghax snapshot -i` builds an accessibility tree and assigns `@e<n>` refs
(and `@c<n>` refs for cursor-interactive / shadow-DOM picks). The ref
map lives on the daemon's active tab. `ghax click @e3` looks up `@e3`
against that map and drives a Playwright locator.

On the CDP transport the refs are Playwright's own.
`src/snapshot.ts` calls `rootLocator.ariaSnapshotJSON({ mode: 'ai' })`,
which mints `e<n>` for every visible node that receives pointer events
and caches `{role, name, ref}` on the element (`_ariaRef`, injected
`ariaSnapshot.ts`). The next snapshot reuses the cached ref while role
and name are unchanged, so refs are stable across re-snapshots and
sparse in the printed output. The counter is per frame and per document,
so it restarts on navigation. Each registered ref is the locator
`aria-ref=e<n>`, whose engine resolves only against the LAST
ariaSnapshot taken in that frame (`_lastAriaSnapshotForQuery`), requires
`isConnected`, and returns at most one element. Two consequences:

- `snapshot.ts` must remain the daemon's only caller of `ariaSnapshot`
  or `ariaSnapshotJSON`. Any other call would silently replace the cache
  and orphan the user's refs.
- A locator-scoped snapshot (modal, `--selector`) sets the cache to that
  subtree, so modal scoping needs no locator re-rooting any more.

`resolveRef` checks `count()` before acting: zero is `STALE_REF`
(exit 6), more than one is `AMBIGUOUS_TARGET` (exit 7), so a gone or
renamed element never waits out an action timeout or lands on a
neighbour. Both are `TargetError`s (`src/errors.ts`) and always
`retry: "safe"`. Playwright prefixes refs with `f<seq>` for iframes AND for
the main frame once it has navigated away from a real document (it
renumbers the main frame so old refs can't resolve in the new one). ghax
prints and keys the `e<n>` part, keeps the full string in the `aria-ref=`
locator, and does not register refs inside `iframe` subtrees. Because the cache semantics are undocumented, Playwright is
pinned to an exact version and the smoke suite has checks that fail if a
bump changes them (stable across insertion, stale after removal, modal
scope).

Printed numbers are ghax's own, from `ctx.refRegistry`
(`src/ref-registry.ts`): one monotonic counter per prefix for the
daemon's lifetime, keyed by (freshness-marker document id, transport key:
`p<playwright ref>`, `b<backendNodeId>`, cursor ids). A tab change or
navigation forgets identities but keeps the counters, so a number is
never handed to a second element, and `docOf(ref)` lets `batch` refuse a
ref minted on a document that is no longer loaded (`STALE_REF`).

**Scopes.** `scopeOf(docId)` gives each document a token `s<N>` (also
monotonic, never reused). A snapshot reports it (`scope` in the result)
and records it as `ctx.snapshotScope`. Refs are accepted bare (`@e8`) or
qualified (`@s3:e8`); `checkRefScope` runs before any page work and
refuses a ref the counter never issued, a qualified ref whose number was
minted in a different scope, and any ref whose scope is not the current
one. Bare refs stay safe because numbers are daemon-wide unique and
`docOf` remembers each one's document: a bare ref from another document
fails exactly like a qualified one. `clearSnapshotRefs(ctx, why)` (tab
switch, bridge navigation) parks the old scope in `ctx.goneScopes` so the
`STALE_REF` message says why it ended. Re-snapshotting the same document
keeps the same scope and, through the registry, the same refs.

**Retry disposition.** Every RPC error carries `retry`. Each RPC and each
`batch` step runs in `withDispatchScope` (an `AsyncLocalStorage` flag);
`resolveRef`/`resolveBridgeTarget` call `markDelivered()` once a target
resolved. `retryOf` then decides: an explicit `retry` on the error wins
(`TargetError`, `STALE_REF` and `BRIDGE_TARGET_NOT_ACTIONABLE` are
`safe`: they fire before input is sent); a read-only verb is `safe`; a
usage error (exit 1/2) is `safe`; otherwise `unsafe` if a target had
resolved and `unknown` if not. `batch` and the CLI's `chain` stop on
`unsafe` whatever `stopOnError` says.

Over the bridge the daemon keeps the same promise itself:
the registry keys a backend node id to `{ref, role, name}`, a
snapshot reuses the ref while role and name match and mints a new one
otherwise, and unscoped snapshots prune ids that left the AX tree
(`--selector` snapshots never prune). `@c` refs use the page registry's
per-element id as their number. The map resets with the ref map.

`ghax batch` skips its automatic re-snapshot when nothing could have moved
a ref. Each snapshot first reads a freshness marker,
`window.__ghaxMark` (per-document random id + a MutationObserver count of
childList/characterData and the attributes behind role, name, visibility
and state, observed in every open shadow root; roots attached later are
found by rescanning open roots on each read and count as a change; no
page prototype is patched) joined with `location.href`, and stores it as
`ctx.lastSnapshotMarker` (null after a `--selector` or modal-scoped
snapshot, whose ref map is partial). Before a ref step, batch re-reads it and
re-snapshots only on a mismatch or a failed read. On a match it still
rechecks each step ref's role and name (bridge:
`Accessibility.getPartialAXTree`; CDP: the `aria-ref` locator AND
`getByRole(role, {name, exact})`) and re-snapshots if one moved. The marker is read
before the snapshot, so a change during the snapshot errs toward an extra
re-snapshot. Steps report `autoSnapshot: "skipped" | "taken"`.

Refs die on tab change: `tab <id>` and `new-window` clear the ref map
when the active page changes, so a stale `@e3` from a previous tab can't
silently resolve against the wrong DOM. When the active tab is closed from
outside, the next command fails (exit 4) and the daemon has no active tab
until one is chosen: it never moves to another tab by itself.

`ghax batch` skips that re-snapshotting ceremony for you: when a step
inside a batch plan references an `@e<n>` ref and the page changed since
the last snapshot (freshness marker, below), the daemon auto-runs a
fresh snapshot first and resolves the ref against the current DOM.
That's the main reason batch exists — on framework-heavy forms where
an earlier step (like opening a combobox) reshuffles the ARIA tree,
the ref lookup inside the same batch still lands on the intended
element. Opt out with `--no-auto-snapshot`.

`ghax snapshot` is also **dialog-aware**: when a modal is open (by
`[role=dialog]`, `[role=alertdialog]`, `<dialog open>`, or
`[aria-modal=true]`), the walker treats the top-most visible modal
as the new root instead of inheriting `aria-hidden="true"` from the
outer app. `--no-dialog-scope` falls back to body-rooted.

Over the bridge, `snapshot` is a constant-cost operation: three domain
enables, one evaluate + `describeNode` (+ fire-and-forget release) to
pick the root (`--selector`, top-most modal, or body), one
`Accessibility.getFullAXTree`, and one evaluate for the cursor pass.
Nothing is written into the DOM. `@e` refs keep the AX node's backend id;
`@c` refs keep an id into `window.__ghax.nodes` in ghax's isolated world (a `WeakMap` element to
id, so the same element keeps its id across snapshots, plus an id to
element `Map` pruned of disconnected nodes). A cursor ref is looked up
only when a verb acts on it; a missing registry or a disconnected node is
`STALE_REF`, never a best guess. A selector resolves only when it matches
exactly one element; more is `AMBIGUOUS_TARGET`.

Before acting, bridge `click`/`fill`/`upload` run `src/actionability.ts`
in the page (one `Runtime.callFunctionOn` on the resolved node). For
click and upload the node is resolved into ghax's isolated world
(`bridgeIsolatedWorld`: `Page.createIsolatedWorld` once per document,
dropped on main-frame navigation or context teardown, re-created once on a
stale-context error), which is also where the cursor registry, root
selection and `--selector` lookups run: the page shares the DOM with that
world but not its JS prototypes or globals. Fill resolves in the main world
for the page's `monaco` global. It is a
port of Playwright's rules, not its code: `retarget('button-link')`,
`getAriaDisabled` (native disabled, `fieldset[disabled]` minus its first
legend, inherited `aria-disabled` through shadow hosts for the roles in
`kAriaDisabledRoles`), `inert`, read-only for fill, and for click
`checkVisibility` (no opacity check, `display:contents` via its first
rendered child, as in Playwright's `computeBox`), scroll to centre, and
`expectHitTarget`'s root-chain hit test, repeated once after centring
when the first test finds a coverer (sticky headers). The function is shipped with `toString()`, so it must stay
self-contained. A refusal is `BRIDGE_TARGET_NOT_ACTIONABLE` with a
reason; a node that no longer exists is `STALE_REF`. `--force`
skips everything but "connected" and the rect. The Playwright path runs
the same function in `precheck` mode (inherited `aria-disabled` and
`inert` only) because Playwright's own actionability waits out its timeout
on those two instead of failing.

Shadow DOM: the cursor-interactive pass walks open shadow roots and
emits Playwright chain selectors (`host >> inner`). This is the only
form of selector Playwright accepts for descending into shadow trees
(checked against the pinned 1.64.1).

## Extension internals

MV3 extensions live as multiple CDP targets: one service worker, plus
separate page targets for popup, options, and any side panels.
`cdp-client.ts` maintains a pool keyed by target ID.

Each `ghax ext <sub>` command:

1. Resolves the requested extension via `/json/list` + manifest peek.
2. Connects to the right target (SW for `ext sw eval`, popup page for
   `ext popup eval`, etc.) via a fresh CDP session.
3. Sends `Runtime.evaluate` with the user's JS.
4. Returns the serialized result.

`ext hot-reload` is the one orchestrated ext command:

1. Connect to the SW. Read its manifest.
2. Fire `chrome.runtime.reload()` without awaiting (the SW disconnects
   us before the promise resolves).
3. Wait for the SW to restart (poll `/json/list` every 500ms).
4. For each `content_scripts[]` entry, query tabs matching its
   `matches` patterns and call `chrome.scripting.executeScript` to
   re-inject. Same for declared `css`.

## Capture buffers

Rolling 5k-entry CircularBuffers for console + network. Populated from
Playwright's `page.on('console' | 'pageerror' | 'request' | 'response')`
events, plus CDP-direct subscriptions for service-worker console
(`Runtime.consoleAPICalled` + `Runtime.exceptionThrown`).

Page errors get their stack trace parsed into structured frames
(`{fn, url, line, col}`) via `parseStack()` in `buffers.ts`. The
V8 `at fn (url:line:col)` and anonymous `at url:line:col` forms are
both handled.

Network entries store request + response headers, method, URL, status,
statusText, duration, resourceType, plus enough to reconstruct HAR 1.2
for export. Bodies are **not** captured by default — memory cost is too
high for a 5k rolling window.

## Streaming (SSE)

`ghax console --follow` / `ghax network --follow` / `ghax ext sw <id>
logs --follow` are thin wrappers over the daemon's `/sse/<stream>`
endpoints. Each CLI invocation opens a long-lived HTTP read, prints one
JSON line per event, exits on Ctrl-C. The daemon sends `:ping\n\n` every
15s to keep the connection alive through proxies.

## Background-window workflow

`ghax new-window [url]` calls CDP `Target.createTarget({ newWindow: true,
background: true })` against the browser-level CDP session. The new
window opens in the user's real browser (same profile, same auth, same
extensions) but doesn't raise or steal focus. The daemon auto-locks the
new tab as active so subsequent commands operate there without an
explicit `tab <id>` step.

Multi-agent parallelism comes free from this: each agent uses its own
`GHAX_STATE_FILE`, gets its own daemon + active-tab pointer, and
creates its own windows. They share the browser process but don't step
on each other.

## Source-map resolution

`ghax console --source-maps` lives in `src/source-maps.ts`. The
daemon holds a single `SourceMapCache` on `ctx.sourceMapCache` that
stores parsed `SourceMapConsumer` instances keyed by bundled script
URL. `null` means "tried and failed, don't retry" so we don't hammer
an unreachable script or a build that shipped without maps.

Flow per stack frame:
1. Check cache for the script URL.
2. On miss: fetch the script (3s timeout), scan for the *last*
   `//# sourceMappingURL=...` comment. Multiple are allowed in bundled
   output (one per chunk); the final one is authoritative.
3. Resolve the map URL. Inline data URIs are base64-decoded or
   URI-decoded in place. External URLs are fetched with another 3s
   timeout.
4. `new SourceMapConsumer(mapJson)` returns a parsed consumer.
5. `consumer.originalPositionFor({line, column})` returns the original
   `{source, line, column, name}`.
6. Emit a new `StackFrame` with resolved `url/line/col`, preserving
   the bundled position as `{bundledUrl, bundledLine, bundledCol}` for
   correlation.

Silent fallback: any failure at any step returns the original frame
unchanged. Source-map resolution never breaks a console read.

The `source-map` npm package (Mozilla) adds ~60KB to the daemon
bundle. Zero cost when `--source-maps` isn't passed — the cache is
lazy.

## Shell mode (REPL)

`ghax shell` is a `rustyline`-based REPL that tokenises each input line
(shell-ish quoting: single/double quotes, backslash escapes — no glob,
no env expansion) and re-enters the clap dispatcher per line.

Why it matters: even at ~20 ms cold start, agents that issue dozens of
commands per session benefit from zero-spawn overhead inside the REPL.
Shell mode targets <15 ms/cmd (budget enforced by `test/perf-bench.ts`).
Previously measured ~1.8x speedup vs separate invocations with the Bun
binary; the Rust baseline is faster to begin with.

The daemon doesn't care whether commands arrive from fresh CLI
invocations or from a long-running shell process. Same HTTP RPC,
same handlers, same state.

## CDP instrumentation

`src/cdp-stats.ts` keeps per-method counters (`calls`, `errors`,
`totalMs`, `maxMs`). The bridge owns one instance and records every
command in `Bridge.send()`, so a command queued while the extension
reconnects is counted once, wait included. `ghax bridge stats` reads it.

On the CDP transport a module-level instance counts only the CDP
sessions the daemon opens itself (`traceSend` wraps `newCDPSession` /
`newBrowserCDPSession` results, and `CdpTarget.send` in the raw pool).
Playwright's own protocol traffic goes through its private connection
object and is not counted. To see it, start the daemon with Playwright's
debug logger: `DEBUG=pw:protocol DEBUG_FILE=/tmp/pw-protocol.log ghax
attach` (attach passes its environment through to the daemon).

`--trace` is stripped from argv by the CLI and sent as `opts.trace`. The
daemon snapshots the relevant counters before the handler runs, diffs
after, and returns `trace: {transport, handlerMs, cdpCalls, cdpMs,
byMethod}` beside `data` in the RPC envelope, so the printed result never
changes. `rpc.rs` turns it into one stderr line.

## Disconnect recovery

When the user closes their browser (or a scratch browser crashes),
Playwright fires `browser.on('disconnected')`. The daemon subscribes
to that event at connect time and calls `shutdown('browser-disconnected')`
via `setImmediate` to avoid running inside a Playwright event handler.

`shutdown()` clears the state file, unwinds HTTP listeners and the CDP
pool, and exits. The next `ghax attach` is fresh.

On the CLI side, the main dispatch catch clause rewrites raw Playwright
disconnect errors — `"browser has been closed"`, `"Target page has been
closed"`, anything matching `/disconnected/i` — into a one-liner:
`"browser has disconnected — run \`ghax attach\` to reconnect"`. Exit
code is `NOT_ATTACHED` so wrapper scripts can branch on it.

Between the CLI and the daemon, `rpc.rs` retries a failed request once,
gated by `rpc::retry_class_for`. Reads (an explicit allowlist) retry on a
connect or request error, never after a timeout (the daemon is still
running the first attempt). Everything else retries only when the
TCP connect failed, because the daemon finishes a command even if the CLI
stops waiting: a timed-out `click` may already have clicked. Unknown verbs
default to the no-retry side. Every call has an HTTP timeout
(`rpc::timeout_for`): a verb's own `--timeout` plus 30 s, else
`GHAX_RPC_TIMEOUT` if set, else 120 s (sized up for `batch`, `perf`,
`profile`, `ext hot-reload`). Nothing is unbounded unless asked. The daemon's own replay after a bridge drop
is a separate table, `BRIDGE_RETRY_SAFE` (see
`docs/design/plan/08-bridge-reliability.md` §2.3).

## What lives where

### Rust CLI (`crates/cli/src/`)

| File | Purpose |
|------|---------|
| `main.rs` | Entry point, clap dispatch |
| `attach.rs` | Browser detection, CDP probe, daemon spawn, daemon discovery |
| `rpc.rs` | `reqwest::blocking` HTTP client wrapper (`makeSimple` equivalent) |
| `sse.rs` | Async SSE stream parser (`console --follow`, `network --follow`) |
| `shell.rs` | `rustyline` REPL, tokenizer, dispatch loop |
| `types.rs` | Serde structs mirroring every RPC return shape |
| `commands/` | One file per complex verb (qa, canary, ship, review, …) |

### Node daemon (`src/`)

| File | Lines | Purpose |
|------|-------|---------|
| `src/daemon.ts` | ~1700 | RPC dispatch, all daemon-side handlers, SSE endpoints, capture wiring |
| `src/cdp-client.ts` | ~350 | Target pool, WebSocket management, raw CDP helpers |
| `src/cdp-stats.ts` | ~100 | Per-method CDP call counters behind `bridge stats` and `--trace` |
| `src/snapshot.ts` | ~500 | a11y tree walker, ref assignment, cursor-interactive + shadow-DOM pass |
| `src/buffers.ts` | ~130 | CircularBuffer, entry types, parseStack |
| `src/source-maps.ts` | ~120 | SourceMapCache + resolver (opt-in via --source-maps) |
| `src/config.ts` | ~80 | State file resolution (uses Node child_process) |

## Security model

- Daemon binds to `127.0.0.1` only. No auth, no network exposure.
- No `exec` of untrusted strings — the only arbitrary-JS path is
  `Runtime.evaluate` on the connected browser, which is already under
  the user's control.
- `ghax ext storage` can read extension auth tokens; treat its output
  like `localStorage.getItem` — don't paste it into chat.
- Multi-tenant `ghax pair` (exposing the daemon to remote agents with
  bearer-token auth) is the one v0.5 item deliberately deferred. For
  "me on another machine" use cases, the shipped SSH-tunnel mode
  (`ghax pair`) covers it without changing the daemon's security
  surface.

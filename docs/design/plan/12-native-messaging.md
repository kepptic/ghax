# 12 — Bridge over native messaging

Replaces the extension's port scan (plan 09) with Chrome native messaging.

## Why

The extension found daemons by dialling every port in 9223-9262. That costs a
steady stream of refused connects, caps the number of daemons at the window
size (raised 10 → 40 in v0.20.3 after it ran out), and leaves the window
squattable: any local process can listen on a free port in it.

## Shape

```
extension ──connectNative('com.kepptic.ghax')──▶ ghax-native-host (stdio, 4-byte LE length + JSON)
                                                    │ reads ~/.ghax/daemons/<pid>.json (bridgePort != null)
                                                    ├─ ws://127.0.0.1:<bridgePort A>
                                                    └─ ws://127.0.0.1:<bridgePort B>
```

- **Registry:** the existing daemon registry (`src/config.ts` `registerDaemon`,
  `~/.ghax/daemons`, `GHAX_DAEMON_REGISTRY` in tests). Entries with a
  `bridgePort` are bridge daemons. No second registry: the brief proposed
  `~/.ghax/bridge-daemons`, but every daemon already writes this one on listen,
  removes it on exit, and readers skip dead pids. The host never prunes;
  pruning stays with the CLI.
- **Host** (`src/native-host.ts` → `dist/ghax-native-host.mjs`, node builtins
  only): sends `host-hello`, then `daemons` on start and whenever the live set
  changes (fs.watch + 1 s poll). It opens a ws only on the extension's
  `connect {port, sid}` and only to a registered port. Frames go back as
  `message {port, sid, data, chunk?}`; frames over 256 Ki chars are cut into
  pieces (Chrome caps host→extension messages at 1 MiB; screenshots exceed it).
  `sid` is a per-dial relay id so a superseded relay that is still closing can't
  deliver `closed` to its replacement on the same port.
- **Extension:** `NativeSocket` mimics the WebSocket surface BridgeConnection
  uses (readyState, open/message/close, send, close), so the connection state
  machine, tab ownership and the daemon protocol are unchanged. On the native
  transport the connection set follows the host's `daemons` list exactly; a
  daemon leaving the list is disposed (its tab goes back to the pool). The
  base-port legacy fallback (silence = bound) never applies to native.
- **Fallback:** connectNative failing or no `host-hello` within 1.5 s → the old
  scan. Retried every 5 min while on the scan, and immediately if the host dies
  mid-session.
- **Daemon port:** with a host manifest installed (`nativeHostInstalled()`) and
  no `--bridge-port`, the daemon binds port 0. `GHAX_BRIDGE_SCAN=1` forces the
  scan window, which `sync-local` sets so it can reach a not-yet-reloaded
  extension.
- **Install:** `ghax-native-host.mjs --install` writes a launcher (with the
  installing node's absolute path baked in: browsers start hosts with a GUI
  PATH that lacks Homebrew/nvm) and `com.kepptic.ghax.json` into each existing
  browser's `NativeMessagingHosts` dir (macOS, Linux; Windows needs registry
  keys and is left on the scan). `allowed_origins` = id of `--extension-dir`
  (Chrome's unpacked id: SHA-256 of the absolute path, first 32 hex digits
  mapped to a-p; checked against a real install) + ids of ghax bridges found in
  browser profiles + ids already in the manifest.

## Known limits

- A host manifest present but an extension not reloaded since this release:
  the daemon binds an ephemeral port the old extension can't scan. Reload the
  extension, or `GHAX_BRIDGE_SCAN=1`.
- An extension loaded from a path that is neither the installing checkout nor
  visible in profile Preferences is not in `allowed_origins`; it falls back to
  the scan until `--install --extension-id <id>` adds it.
- Windows: scan only.

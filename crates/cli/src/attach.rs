//! `attach`, `detach`, and `restart` commands — Phase 2A.
//!
//! Ports `src/browser-launch.ts` + the `cmdAttach`/`spawnDaemon`/`cmdDetach`/
//! `cmdRestart`/`pickEndpoint` sections of `src/cli.ts` exactly.
//!
//! Wiring into dispatch.rs (human to do — do NOT auto-modify dispatch.rs):
//!
//!   In the first `match verb { … }` arm inside `dispatch_inner`, replace the
//!   existing stub lines for attach/detach/restart with:
//!
//!     "attach"  => crate::attach::cmd_attach(&args::parse(rest), &cfg),
//!     "detach"  => crate::attach::cmd_detach(&cfg),
//!     "restart" => crate::attach::cmd_restart(&args::parse(rest), &cfg),
//!
//!   Also add `mod attach;` to main.rs.

use anyhow::Result;
use serde::Deserialize;
use std::io::{self, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::args::Parsed;
use crate::dispatch::EXIT_USAGE;
use crate::state::{self, Config, DaemonState};

// ── Exit codes (mirror dispatch.rs constants) ─────────────────────────────────

const EXIT_OK: i32 = 0;
const EXIT_NOT_ATTACHED: i32 = 2;
// const EXIT_DAEMON_FAILED: i32 = 10;  // used below in spawn error path

// ── Port range (mirrors PORT_BASE / PORT_RANGE in cli.ts) ────────────────────

const PORT_BASE: u16 = 9222;
const PORT_RANGE: u16 = 9; // probes 9222..=9230 inclusive
// `--launch` scans further: bridge daemons sit on 9223-9262 and other
// sessions' scratch browsers fill the low ports.
const LAUNCH_PORT_RANGE: u16 = 100;
// The bridge extension dials only 9223-9262 (BRIDGE_PORT_RANGE in src/bridge.ts). A scratch browser's CDP
// listener there locks bridge daemons out, so auto-pick never lands in it.
const BRIDGE_PORT_FIRST: u16 = 9223;
const BRIDGE_PORT_LAST: u16 = 9262;

fn in_bridge_range(port: u16) -> bool {
    (BRIDGE_PORT_FIRST..=BRIDGE_PORT_LAST).contains(&port)
}

fn pick_launch_port(bindable: impl Fn(u16) -> bool) -> Option<u16> {
    (PORT_BASE..PORT_BASE + LAUNCH_PORT_RANGE).find(|&p| !in_bridge_range(p) && bindable(p))
}

// ─────────────────────────────────────────────────────────────────────────────
// Browser types — mirror browser-launch.ts
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BrowserKind {
    Edge,
    Chrome,
    Chromium,
    Brave,
    Arc,
}

impl BrowserKind {
    fn as_str(&self) -> &'static str {
        match self {
            BrowserKind::Edge => "edge",
            BrowserKind::Chrome => "chrome",
            BrowserKind::Chromium => "chromium",
            BrowserKind::Brave => "brave",
            BrowserKind::Arc => "arc",
        }
    }

    fn from_str(s: &str) -> Option<Self> {
        match s {
            // Beta reports itself as Edge over CDP; `--launch` picks the app.
            "edge" | "edge-beta" => Some(BrowserKind::Edge),
            "chrome" => Some(BrowserKind::Chrome),
            "chromium" => Some(BrowserKind::Chromium),
            "brave" => Some(BrowserKind::Brave),
            "arc" => Some(BrowserKind::Arc),
            _ => None,
        }
    }

    fn label(&self) -> &'static str {
        match self {
            BrowserKind::Edge => "Microsoft Edge",
            BrowserKind::Chrome => "Google Chrome",
            BrowserKind::Chromium => "Chromium",
            BrowserKind::Brave => "Brave",
            BrowserKind::Arc => "Arc",
        }
    }
}

#[derive(Debug, Clone)]
pub struct BrowserBinary {
    pub kind: BrowserKind,
    pub path: PathBuf,
    pub label: &'static str,
}

// ─────────────────────────────────────────────────────────────────────────────
// CDP endpoint types
// ─────────────────────────────────────────────────────────────────────────────

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct CdpVersionInfo {
    pub browser: String,
    #[serde(rename = "Protocol-Version")]
    pub protocol_version: String,
    #[serde(rename = "User-Agent")]
    pub user_agent: String,
    #[serde(rename = "V8-Version")]
    pub v8_version: Option<String>,
    #[serde(rename = "WebKit-Version")]
    pub webkit_version: Option<String>,
    #[serde(rename = "webSocketDebuggerUrl")]
    pub web_socket_debugger_url: String,
}

#[derive(Debug, Clone)]
pub struct CdpEndpoint {
    /// ws://127.0.0.1:<port>/devtools/browser/<uuid>
    pub browser_url: String,
    /// http://127.0.0.1:<port>
    pub http_url: String,
    pub port: u16,
    pub version: CdpVersionInfo,
}

// ─────────────────────────────────────────────────────────────────────────────
// Browser detection — mirrors browser-launch.ts
// ─────────────────────────────────────────────────────────────────────────────

#[cfg(target_os = "macos")]
fn mac_binaries() -> Vec<(BrowserKind, &'static str)> {
    vec![
        (
            BrowserKind::Edge,
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ),
        (
            BrowserKind::Chrome,
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        ),
        (
            BrowserKind::Chromium,
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ),
        (
            BrowserKind::Brave,
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        ),
        (BrowserKind::Arc, "/Applications/Arc.app/Contents/MacOS/Arc"),
    ]
}

#[cfg(target_os = "linux")]
fn linux_binaries() -> Vec<(BrowserKind, Vec<&'static str>)> {
    vec![
        (
            BrowserKind::Edge,
            vec!["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"],
        ),
        (
            BrowserKind::Chrome,
            vec!["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"],
        ),
        (
            BrowserKind::Chromium,
            vec!["/usr/bin/chromium", "/usr/bin/chromium-browser"],
        ),
        (BrowserKind::Brave, vec!["/usr/bin/brave-browser"]),
        (BrowserKind::Arc, vec![]),
    ]
}

#[cfg(windows)]
fn win_binaries() -> Vec<(BrowserKind, Vec<&'static str>)> {
    vec![
        (
            BrowserKind::Edge,
            vec![
                "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
                "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
            ],
        ),
        (
            BrowserKind::Chrome,
            vec![
                "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
                "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
            ],
        ),
        (BrowserKind::Chromium, vec![]),
        (
            BrowserKind::Brave,
            vec!["C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"],
        ),
        (BrowserKind::Arc, vec![]),
    ]
}

fn is_executable(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(p)
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        p.exists()
    }
}

/// Detect installed Chromium-family browsers on the current platform.
/// Mirrors `detectBrowsers()` in browser-launch.ts.
pub fn detect_browsers() -> Vec<BrowserBinary> {
    let mut found = Vec::new();

    #[cfg(target_os = "macos")]
    {
        for (kind, candidate) in mac_binaries() {
            let p = Path::new(candidate);
            if is_executable(p) {
                found.push(BrowserBinary {
                    label: kind.label(),
                    kind,
                    path: p.to_path_buf(),
                });
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        for (kind, candidates) in linux_binaries() {
            for candidate in candidates {
                let p = Path::new(candidate);
                if is_executable(p) {
                    found.push(BrowserBinary {
                        label: kind.label(),
                        kind: kind.clone(),
                        path: p.to_path_buf(),
                    });
                    break; // first hit per kind
                }
            }
        }
        // Also try PATH via `which`-style lookup using std::process::Command
        // For each kind not yet found, try `which <name>`.
        let kinds_found: Vec<_> = found.iter().map(|b| b.kind.clone()).collect();
        let path_names = [
            (
                BrowserKind::Edge,
                &["microsoft-edge", "microsoft-edge-stable"][..],
            ),
            (
                BrowserKind::Chrome,
                &["google-chrome", "google-chrome-stable"][..],
            ),
            (BrowserKind::Chromium, &["chromium", "chromium-browser"][..]),
            (BrowserKind::Brave, &["brave-browser"][..]),
        ];
        for (kind, names) in &path_names {
            if kinds_found.contains(kind) {
                continue;
            }
            for name in *names {
                if let Ok(out) = std::process::Command::new("which").arg(name).output()
                    && out.status.success()
                {
                    let path =
                        PathBuf::from(String::from_utf8_lossy(&out.stdout).trim().to_string());
                    if is_executable(&path) {
                        found.push(BrowserBinary {
                            label: kind.label(),
                            kind: kind.clone(),
                            path,
                        });
                        break;
                    }
                }
            }
        }
    }

    #[cfg(windows)]
    {
        for (kind, candidates) in win_binaries() {
            for candidate in candidates {
                let p = Path::new(candidate);
                if p.exists() {
                    found.push(BrowserBinary {
                        label: kind.label(),
                        kind: kind.clone(),
                        path: p.to_path_buf(),
                    });
                    break;
                }
            }
        }
    }

    found
}

// ─────────────────────────────────────────────────────────────────────────────
// CDP probe helpers — mirrors browser-launch.ts
// ─────────────────────────────────────────────────────────────────────────────

/// Probe a single port for a live CDP endpoint.
/// Returns `None` on any error or non-CDP response.
/// Mirrors `probeCdp()` in browser-launch.ts.
fn probe_cdp(port: u16) -> Option<CdpEndpoint> {
    let http_url = format!("http://127.0.0.1:{port}");
    let client = crate::http::local_client_builder()
        .timeout(Duration::from_millis(1500))
        .build()
        .ok()?;
    let resp = client.get(format!("{http_url}/json/version")).send().ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let version: CdpVersionInfo = resp.json().ok()?;
    if version.web_socket_debugger_url.is_empty() {
        return None;
    }
    Some(CdpEndpoint {
        browser_url: version.web_socket_debugger_url.clone(),
        http_url,
        port,
        version,
    })
}

/// Scan `[start, start+count)` for live CDP endpoints.
/// Mirrors `scanCdpPorts()` in browser-launch.ts.
fn scan_cdp_ports(start: u16, count: u16) -> Vec<CdpEndpoint> {
    // TS does parallel probes with Promise.all; blocking reqwest can't trivially
    // parallelise without threads.  Sequentially probing 9 ports at 1.5s timeout
    // each would be 13.5s worst-case — too slow.  Use rayon if available, but
    // since rayon isn't in deps, spawn threads manually.  Each probe runs in a
    // short-lived thread; we collect in port order.
    let ports: Vec<u16> = (start..start + count).collect();
    let results: Vec<Option<CdpEndpoint>> = {
        use std::sync::{Arc, Mutex};
        let slots: Arc<Mutex<Vec<Option<CdpEndpoint>>>> =
            Arc::new(Mutex::new(vec![None; ports.len()]));
        let mut handles = Vec::new();
        for (i, &port) in ports.iter().enumerate() {
            let slots = Arc::clone(&slots);
            handles.push(std::thread::spawn(move || {
                let ep = probe_cdp(port);
                slots.lock().unwrap()[i] = ep;
            }));
        }
        for h in handles {
            let _ = h.join();
        }
        Arc::try_unwrap(slots).unwrap().into_inner().unwrap()
    };
    results.into_iter().flatten().collect()
}

// ─────────────────────────────────────────────────────────────────────────────
// Browser kind inference — mirrors `inferKindFromVersion` in cli.ts
// ─────────────────────────────────────────────────────────────────────────────

fn infer_kind_from_ua(user_agent: &str) -> BrowserKind {
    let ua = user_agent.to_lowercase();
    if ua.contains("edg/") {
        BrowserKind::Edge
    } else if ua.contains("chrome/") {
        BrowserKind::Chrome
    } else {
        BrowserKind::Chromium
    }
}

fn describe_endpoint(ep: &CdpEndpoint) -> String {
    format!(
        "{} {} on :{}",
        infer_kind_from_ua(&ep.version.user_agent).as_str(),
        ep.version.browser,
        ep.port
    )
}

// ─────────────────────────────────────────────────────────────────────────────
// Profile dir — mirrors `profileDirFor` in browser-launch.ts
// ─────────────────────────────────────────────────────────────────────────────

fn profile_dir_for(kind: &BrowserKind) -> PathBuf {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".ghax")
        .join(format!("{}-profile", kind.as_str()))
}

/// Default kept profile for `--browser edge-beta`.
fn beta_profile_dir() -> PathBuf {
    profile_dir_for(&BrowserKind::Edge).with_file_name("edge-beta-profile")
}

// ─────────────────────────────────────────────────────────────────────────────
// Launch instructions — mirrors `launchInstructions` in browser-launch.ts
// ─────────────────────────────────────────────────────────────────────────────

fn launch_instructions(port: u16, browsers: &[BrowserBinary]) -> String {
    #[cfg(target_os = "macos")]
    {
        let mut lines = vec![
            "No running browser found on CDP port.".to_string(),
            "NOTE: Edge 150+ and Chrome 136+ ignore --remote-debugging-port on the default profile, so relaunching your normal browser with only that flag will NOT work.".to_string(),
            String::new(),
            "Recommended: `ghax attach --launch [--browser edge|chrome]` to launch a fresh instance in a scratch profile.".to_string(),
            String::new(),
            "Manual alternative — launch with a dedicated profile dir:".to_string(),
        ];
        for b in browsers {
            let profile_dir = profile_dir_for(&b.kind);
            lines.push(format!("  # {}", b.label));
            lines.push(format!(
                "  \"{}\" --remote-debugging-port={} --user-data-dir=\"{}\" &",
                b.path.display(),
                port,
                profile_dir.display()
            ));
            lines.push(String::new());
        }
        lines.push(format!("Then: ghax attach --port {port}"));
        lines.join("\n")
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = browsers; // silence unused warning on non-mac
        format!(
            "No running browser on :{port}. NOTE: Edge 150+/Chrome 136+ ignore --remote-debugging-port on the default profile, so relaunching your normal browser with only that flag will NOT work. Recommended: 'ghax attach --launch [--browser edge|chrome]'. Manual alternative: launch with both --remote-debugging-port={port} and --user-data-dir=\"$HOME/.ghax/<kind>-profile\", then 'ghax attach --port {port}'."
        )
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Browser launch — mirrors `launchBrowser` in browser-launch.ts
// ─────────────────────────────────────────────────────────────────────────────

struct LaunchResult {
    // Logged in launch messages so the user can kill the right process if it hangs.
    #[allow(dead_code)]
    pid: u32,
    endpoint: CdpEndpoint,
    #[allow(dead_code)]
    data_dir: PathBuf,
}

fn launch_browser(
    binary: &BrowserBinary,
    port: u16,
    data_dir: Option<PathBuf>,
    headless: bool,
    load_extension: Option<&str>,
) -> Result<LaunchResult> {
    let data_dir = data_dir.unwrap_or_else(|| profile_dir_for(&binary.kind));
    std::fs::create_dir_all(&data_dir)
        .map_err(|e| anyhow::anyhow!("cannot create profile dir {}: {e}", data_dir.display()))?;
    // A profile already open in a browser hands our launch to that browser
    // and the CDP port never opens: fail fast instead of a 10 s timeout.
    if let Some(holder) = crate::browser_owner::profile_lock_holder(&data_dir) {
        return Err(anyhow::anyhow!(
            "profile {} is already open in another browser (pid {holder}).\n  Pass --data-dir <new dir> for a separate scratch profile, or attach to that browser instead.",
            data_dir.display()
        ));
    }

    let mut args: Vec<String> = vec![
        format!("--remote-debugging-port={port}"),
        format!("--user-data-dir={}", data_dir.display()),
        "--no-first-run".to_string(),
        "--no-default-browser-check".to_string(),
        "--disable-features=IsolateOrigins,site-per-process".to_string(),
    ];

    if headless {
        // Chromium 109+ only; --headless=new supports extensions.
        args.push("--headless=new".to_string());
    }

    if let Some(ext_path) = load_extension {
        let resolved = std::fs::canonicalize(ext_path).unwrap_or_else(|_| PathBuf::from(ext_path));
        let manifest = resolved.join("manifest.json");
        if !manifest.exists() {
            return Err(anyhow::anyhow!(
                "--load-extension: no manifest.json in {}",
                resolved.display()
            ));
        }
        let joined = resolved.display().to_string();
        args.push(format!("--load-extension={joined}"));
        args.push(format!("--disable-extensions-except={joined}"));
    }

    let mut cmd = std::process::Command::new(&binary.path);
    cmd.args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());

    let child = cmd
        .spawn()
        .map_err(|e| anyhow::anyhow!("Failed to launch {}: {e}", binary.path.display()))?;
    let pid = child.id();
    // `unref` equivalent — we intentionally don't wait on the child.
    drop(child);

    // Poll CDP up to 10s.
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Some(ep) = probe_cdp(port) {
            // Another launch may have won this port between our free-port
            // probe and spawn. Only accept the browser on our profile.
            if !crate::browser_owner::port_serves_profile(port, &data_dir) {
                return Err(anyhow::anyhow!(
                    "Launched {} (pid {pid}) but :{port} is served by a different browser (profile {}); another launch took the port. Retry 'ghax attach --launch'.",
                    binary.label,
                    crate::browser_owner::describe(&crate::browser_owner::user_data_dir_for_port(
                        port
                    ))
                ));
            }
            return Ok(LaunchResult {
                pid,
                endpoint: ep,
                data_dir,
            });
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Err(anyhow::anyhow!(
        "Launched {} (pid {pid}) but CDP on :{port} never came up.",
        binary.label
    ))
}

// ─────────────────────────────────────────────────────────────────────────────
// Daemon bundle resolution
//
// Precedence:
//   1. GHAX_DAEMON_BUNDLE env var
//   2. Sibling of the CLI binary: <exe dir>/ghax-daemon.mjs
//   3. XDG stable location: $XDG_DATA_HOME/ghax/ghax-daemon.mjs
//      (falls back to $HOME/.local/share/ghax/ghax-daemon.mjs).
//      This is where both install-link.sh (dev) and install-release.sh
//      (production) place the bundle, so installed users hit this tier.
//   4. Dev fallback: walk up from cwd looking for package.json with
//      "name": "@ghax/cli", then use <root>/dist/ghax-daemon.mjs
//   5. Self-heal: download the bundle from GitHub Releases into the XDG
//      stable location, then re-resolve. See `self_heal_daemon_bundle`
//      below for why this tier exists — short version: the cargo-dist
//      one-liner installer only knows about the declared binary, so a
//      `curl … | sh` install has nowhere else to get ghax-daemon.mjs from.
// ─────────────────────────────────────────────────────────────────────────────

pub(crate) fn stable_share_dir() -> Option<PathBuf> {
    if let Ok(val) = std::env::var("XDG_DATA_HOME")
        && !val.is_empty()
    {
        return Some(PathBuf::from(val).join("ghax"));
    }
    std::env::var("HOME")
        .ok()
        .map(|h| PathBuf::from(h).join(".local").join("share").join("ghax"))
}

/// Non-healing resolution of tiers 1–4. Returns the bundle path AND a short
/// label of which tier resolved it — used both by `resolve_daemon_bundle`
/// (which then logs the tier and falls through to self-heal on `None`) and by
/// `ghax version --full` (which must NOT trigger a download). The inner
/// `Result` distinguishes a hard error (e.g. a checkout with a missing
/// `dist/` build) from "not found here, try the next tier" (`Ok(None)`).
pub(crate) fn locate_daemon_bundle() -> Result<Option<(PathBuf, &'static str)>> {
    // 1. Explicit env override.
    if let Ok(val) = std::env::var("GHAX_DAEMON_BUNDLE") {
        let p = PathBuf::from(&val);
        if p.exists() {
            return Ok(Some((p, "GHAX_DAEMON_BUNDLE")));
        }
        return Err(anyhow::anyhow!("GHAX_DAEMON_BUNDLE={val} does not exist"));
    }

    // 2. Adjacent to the running binary.
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let adjacent = dir.join("ghax-daemon.mjs");
        if adjacent.exists() {
            return Ok(Some((adjacent, "binary-adjacent")));
        }
    }

    // 3. XDG stable location — what the installers populate.
    if let Some(share) = stable_share_dir() {
        let bundle = share.join("ghax-daemon.mjs");
        if bundle.exists() {
            return Ok(Some((bundle, "XDG-install")));
        }
    }

    // 4. Dev fallback — walk up from cwd looking for package.json with
    //    "name": "@ghax/cli", then expect dist/ghax-daemon.mjs there.
    if let Ok(cwd) = std::env::current_dir() {
        let mut dir = cwd.as_path();
        loop {
            let pkg = dir.join("package.json");
            if pkg.exists()
                && let Ok(raw) = std::fs::read_to_string(&pkg)
            {
                let v: serde_json::Value = serde_json::from_str(&raw).unwrap_or_default();
                if v.get("name").and_then(|n| n.as_str()) == Some("@ghax/cli") {
                    let bundle = dir.join("dist").join("ghax-daemon.mjs");
                    if bundle.exists() {
                        return Ok(Some((bundle, "repo-dist")));
                    }
                    return Err(anyhow::anyhow!(
                        "Found @ghax/cli at {} but dist/ghax-daemon.mjs is missing. Run `npm run build` first.",
                        dir.display()
                    ));
                }
            }
            match dir.parent() {
                Some(p) => dir = p,
                None => break,
            }
        }
    }

    Ok(None)
}

fn resolve_daemon_bundle() -> Result<PathBuf> {
    if let Some((bundle, tier)) = locate_daemon_bundle()? {
        // Surface WHICH bundle path resolved (and via which tier) — the silent
        // preference order is the stale-binary trap. One line to stderr at
        // spawn time, so `ghax attach` says what it's about to run.
        eprintln!("ghax: daemon bundle → {} [{tier}]", bundle.display());
        return Ok(bundle);
    }

    // 5. Self-heal — fetch it from GitHub Releases. Opt out with
    //    GHAX_NO_SELF_HEAL=1 (CI, offline boxes, or anyone who'd rather see
    //    the error below and install manually).
    if std::env::var("GHAX_NO_SELF_HEAL").ok().as_deref() != Some("1")
        && let Some(share) = stable_share_dir()
    {
        match self_heal_daemon_bundle(&share) {
            Ok(bundle) => return Ok(bundle),
            Err(e) => eprintln!("ghax: automatic daemon-bundle download failed: {e}"),
        }
    }

    let hint = stable_share_dir()
        .map(|p| p.join("ghax-daemon.mjs").display().to_string())
        .unwrap_or_else(|| "~/.local/share/ghax/ghax-daemon.mjs".to_string());
    Err(anyhow::anyhow!(
        "Cannot locate ghax-daemon.mjs. Tried $GHAX_DAEMON_BUNDLE, the binary's directory, \
         the install location ({hint}), and an automatic download. Run \
         `bash scripts/install-link.sh` from a checkout, or `npm run install-release` to \
         install a published build, or set GHAX_DAEMON_BUNDLE to point at one directly."
    ))
}

// ─────────────────────────────────────────────────────────────────────────────
// Self-heal: fetch ghax-daemon.mjs from GitHub Releases when it's missing.
//
// The cargo-dist shell/powershell installers (`ghax-installer.sh` /
// `ghax-installer.ps1`, published as release assets and advertised as the
// one-line install) only install the binaries declared to cargo-dist —
// they have no notion of the release archive's other files. The daemon
// bundle rides along in the archive via dist-workspace.toml's `include`,
// but cargo-dist's generated installer discards everything except the
// named binary once it's copied into place. Net effect: the advertised
// `curl … | sh` one-liner produces a `ghax` with no daemon anywhere the
// tiers above can find it.
//
// Rather than teaching cargo-dist about a second artifact (its installer
// generator doesn't support that in 0.31), the CLI heals itself here: pull
// the platform archive matching this binary's own version straight from
// GitHub Releases, verify its SHA-256 against the published checksum file,
// and lift just ghax-daemon.mjs out of it into the XDG stable dir. If the
// daemon also needs its node_modules (playwright/source-map), that's
// already handled by the existing bootstrap-on-missing-module retry in
// `spawn_daemon` — this function's only job is getting the .mjs itself
// onto disk.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_SLUG: &str = "kepptic/ghax";

/// Map this binary's own OS/arch to the cargo-dist target triple its release
/// archives are published under. `None` means there's no matching archive
/// (e.g. aarch64 Windows, dropped in dist-workspace.toml) — self-heal can't
/// help and the caller falls through to the manual-install error.
fn target_triple() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some("aarch64-apple-darwin"),
        ("macos", "x86_64") => Some("x86_64-apple-darwin"),
        ("linux", "aarch64") => Some("aarch64-unknown-linux-gnu"),
        ("linux", "x86_64") => Some("x86_64-unknown-linux-gnu"),
        ("windows", "x86_64") => Some("x86_64-pc-windows-msvc"),
        _ => None,
    }
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn self_heal_daemon_bundle(share_dir: &Path) -> Result<PathBuf> {
    let triple = target_triple().ok_or_else(|| {
        anyhow::anyhow!(
            "no published release archive for {}-{}",
            std::env::consts::OS,
            std::env::consts::ARCH
        )
    })?;
    let ext = if std::env::consts::OS == "windows" {
        "zip"
    } else {
        "tar.xz"
    };
    let tag = format!("v{}", env!("CARGO_PKG_VERSION"));
    let archive_name = format!("ghax-{triple}.{ext}");
    let base = format!("https://github.com/{REPO_SLUG}/releases/download/{tag}");

    eprintln!("ghax: ghax-daemon.mjs not found — fetching {archive_name} from release {tag}...");

    let client = crate::http::client_builder()
        .timeout(Duration::from_secs(60))
        .user_agent(concat!("ghax/", env!("CARGO_PKG_VERSION")))
        .build()?;

    let archive_bytes = client
        .get(format!("{base}/{archive_name}"))
        .send()?
        .error_for_status()
        .map_err(|e| anyhow::anyhow!("downloading {archive_name}: {e}"))?
        .bytes()?;
    let sha_text = client
        .get(format!("{base}/{archive_name}.sha256"))
        .send()?
        .error_for_status()
        .map_err(|e| anyhow::anyhow!("downloading {archive_name}.sha256: {e}"))?
        .text()?;
    let expected = sha_text
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_lowercase();
    let actual = sha256_hex(&archive_bytes);
    if expected.is_empty() || expected != actual {
        return Err(anyhow::anyhow!(
            "SHA-256 mismatch for {archive_name}: expected {expected}, got {actual}"
        ));
    }

    let tmp = std::env::temp_dir().join(format!("ghax-selfheal-{}", std::process::id()));
    std::fs::create_dir_all(&tmp)
        .map_err(|e| anyhow::anyhow!("creating temp dir {}: {e}", tmp.display()))?;
    let archive_path = tmp.join(&archive_name);
    std::fs::write(&archive_path, &archive_bytes)?;

    // Extract just the one member we need. `tar` handles both .tar.xz
    // (macOS/Linux, GNU or bsdtar) and .zip (Windows ships bsdtar as
    // tar.exe since 10.1803, which auto-detects zip) with the same flags.
    let member = format!("ghax-{triple}/ghax-daemon.mjs");
    let status = std::process::Command::new("tar")
        .arg("-xf")
        .arg(&archive_path)
        .arg("-C")
        .arg(&tmp)
        .arg(&member)
        .status()
        .map_err(|e| anyhow::anyhow!("failed to run `tar` to extract {member}: {e}"))?;
    if !status.success() {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(anyhow::anyhow!(
            "`tar` exited with {status} extracting {member}"
        ));
    }

    let extracted = tmp.join(&member);
    std::fs::create_dir_all(share_dir)
        .map_err(|e| anyhow::anyhow!("creating {}: {e}", share_dir.display()))?;
    let dest = share_dir.join("ghax-daemon.mjs");
    std::fs::copy(&extracted, &dest)
        .map_err(|e| anyhow::anyhow!("installing ghax-daemon.mjs to {}: {e}", dest.display()))?;
    let _ = std::fs::remove_dir_all(&tmp);

    eprintln!("ghax: installed ghax-daemon.mjs → {}", dest.display());
    Ok(dest)
}

// ─────────────────────────────────────────────────────────────────────────────
// State-file helpers needed by attach (supplement state.rs)
// ─────────────────────────────────────────────────────────────────────────────

/// Create the state directory if it doesn't exist, and add `.ghax/` to
/// `.gitignore` if present but missing the entry. Mirrors `ensureStateDir`
/// in config.ts.
fn ensure_state_dir(cfg: &Config) -> Result<()> {
    std::fs::create_dir_all(&cfg.state_dir)
        .map_err(|e| anyhow::anyhow!("Cannot create {}: {e}", cfg.state_dir.display()))?;

    // Best-effort .gitignore append — same as the TS implementation.
    let gitignore = cfg.project_dir.join(".gitignore");
    if let Ok(content) = std::fs::read_to_string(&gitignore) {
        let has_entry = content.lines().any(|l| {
            let t = l.trim_end_matches('/');
            t == ".ghax"
        });
        if !has_entry {
            let sep = if content.ends_with('\n') { "" } else { "\n" };
            let _ = std::fs::OpenOptions::new()
                .append(true)
                .open(&gitignore)
                .and_then(|mut f| {
                    use std::io::Write;
                    writeln!(f, "{sep}.ghax/")
                });
        }
    }
    Ok(())
}

/// Clear the state file. Mirrors `clearState` in config.ts.
fn clear_state(cfg: &Config) {
    let _ = std::fs::remove_file(&cfg.state_file);
}

/// How long a daemon may take to become healthy. Playwright's connect gives up
/// by itself after 30s and says why, so wait longer than that: the user gets
/// its reason, and a slow browser on a loaded machine still attaches.
const DAEMON_START_SECS: u64 = 45;

/// Poll state file + health until the daemon is live, on a 100ms tick.
///
/// On timeout the daemon is stopped. Left running, it could finish connecting
/// later and write its own state over that of the next `ghax attach`.
///
/// `stderr_path` (optional): if the daemon dies before health, read its stderr
/// from this file and surface it in the error message — fix for BUG-001 where
/// the daemon's `Cannot find package 'playwright'` error was silently
/// discarded and the user got the unhelpful "didn't become healthy" message.
fn wait_for_daemon(
    cfg: &Config,
    child: &mut std::process::Child,
    stderr_path: Option<&std::path::Path>,
) -> Result<DaemonState> {
    let deadline = Instant::now() + Duration::from_secs(DAEMON_START_SECS);
    let expected_pid = child.id();
    let client = crate::http::local_client_builder()
        .timeout(Duration::from_millis(1500))
        .build()?;

    loop {
        if let Some(s) = state::read_state(cfg)
            && s.pid == expected_pid as i32
        {
            let url = format!("http://127.0.0.1:{}/health", s.port);
            if let Ok(resp) = client.get(&url).send()
                && resp.status().is_success()
                && let Ok(body) = resp.json::<serde_json::Value>()
                && body.get("ok").and_then(|v| v.as_bool()) == Some(true)
            {
                return Ok(s);
            }
        }
        // Daemon died before becoming healthy — surface its stderr immediately
        // instead of waiting out the deadline. try_wait, not kill(pid, 0): an
        // exited child stays a zombie until reaped, and a zombie looks alive.
        if !matches!(child.try_wait(), Ok(None)) {
            return Err(daemon_failure(
                stderr_path,
                "exited before becoming healthy",
            ));
        }
        // Checked after the health probe, so a daemon that got ready during the
        // last sleep still counts.
        if Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    stop_child(child);
    Err(daemon_failure(
        stderr_path,
        &format!("did not become healthy within {DAEMON_START_SECS}s"),
    ))
}

/// Stop a daemon this call spawned and wait until it is gone, so an immediate
/// retry can't meet it. SIGTERM first (the daemon removes its state file), then
/// a hard kill. Windows has no SIGTERM and goes straight to the hard kill.
fn stop_child(child: &mut std::process::Child) {
    if cfg!(unix) {
        // SAFETY: plain kill(2) on our own child, not reaped yet, so the pid is
        // still its own.
        unsafe {
            libc_kill(child.id() as i32, 15);
        }
        for _ in 0..30 {
            if !matches!(child.try_wait(), Ok(None)) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// True when the daemon's stderr indicates a missing bare-import module —
/// the signature for the auto-bootstrap path. Centralised so the detection
/// stays consistent between `daemon_failure` and `spawn_daemon`.
fn is_missing_module(stderr: &str) -> bool {
    stderr.contains("ERR_MODULE_NOT_FOUND") || stderr.contains("Cannot find package")
}

/// Compose a daemon spawn-failure error. Reads stderr if available and adds
/// a manual-fix hint when the missing-module case slipped past auto-bootstrap.
fn daemon_failure(stderr_path: Option<&std::path::Path>, what: &str) -> anyhow::Error {
    let stderr = stderr_path
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let mut msg = format!("Daemon {what}.");
    if let Some(s) = &stderr {
        msg.push_str("\n\n--- daemon stderr ---\n");
        msg.push_str(s);
        msg.push_str("\n----------------------");
        if is_missing_module(s) {
            msg.push_str(
                "\n\nThe daemon needs a playwright runtime beside it.\nFix: cd ~/.local/share/ghax && npm install\n(or re-run `npm run install-link` from the ghax repo)",
            );
        }
    } else {
        msg.push_str(" (no stderr captured)");
    }
    anyhow::anyhow!(msg)
}

// ─────────────────────────────────────────────────────────────────────────────
// spawnDaemon — mirrors `spawnDaemon` in cli.ts
// ─────────────────────────────────────────────────────────────────────────────

/// Build the `node ghax-daemon.mjs` Command with stderr piped to `stderr_file`.
/// Shared by both the initial spawn and the post-bootstrap retry so a future
/// env-var addition only needs to land in one place.
fn build_daemon_cmd(
    cfg: &Config,
    endpoint: &CdpEndpoint,
    kind: &BrowserKind,
    capture_bodies: Option<&str>,
    downloads_dir: Option<&str>,
    bundle: &std::path::Path,
    stderr_file: std::fs::File,
) -> std::process::Command {
    let mut cmd = std::process::Command::new("node");
    cmd.arg("--enable-source-maps")
        .arg(bundle)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::from(stderr_file))
        .env("GHAX_STATE_FILE", cfg.state_file.as_os_str())
        .env("GHAX_CDP_HTTP_URL", &endpoint.http_url)
        .env("GHAX_CDP_BROWSER_URL", &endpoint.browser_url)
        .env("GHAX_BROWSER_KIND", kind.as_str());
    if let Some(pattern) = capture_bodies {
        cmd.env("GHAX_CAPTURE_BODIES", pattern);
    }
    if let Some(dir) = downloads_dir {
        cmd.env("GHAX_DOWNLOADS_DIR", dir);
    }

    // Detach the daemon into its own session (setsid) so it survives the
    // parent CLI's process-group teardown.
    //
    // The daemon must outlive `ghax attach`, which returns as soon as the
    // daemon is healthy. But `Command::spawn` puts the child in the CLI's
    // *process group* and *session*. When `ghax attach` runs under a harness
    // that reaps the command's process group on exit — Claude Code's Bash
    // tool, CI runners, and terminal job-control that SIGHUPs the group on
    // shell close all do this — the signal reaches the daemon too. The
    // daemon runs its clean `shutdown()` (which unlinks its own state file)
    // and exits, so the *very next* `ghax` command sees "not attached" or
    // "daemon (pid N) is not running" even though attach printed success.
    // (Field report: docs/reports/resolved/2026-06-06-edge-attach-daemon-not-persisting.md)
    //
    // `setsid()` starts a new session + process group with no controlling
    // terminal, insulating the daemon from `kill(-pgid)` group signals and
    // terminal-close SIGHUP alike. Async-signal-safe, so it's fine in the
    // post-fork/pre-exec window.
    detach_session(&mut cmd);

    cmd
}

/// What `spawn_daemon_bridge` hands `build_daemon_cmd_bridge`: the bridge-mode
/// knobs that become `GHAX_BRIDGE_*` env vars on the daemon.
#[derive(Clone, Copy)]
struct BridgeSpawnOpts<'a> {
    bridge_port: u16,
    port_explicit: bool,
    control_active: bool,
    bind_filter: Option<&'a str>,
    pair_code: Option<&'a str>,
}

/// `--extension` bridge-mode variant of `build_daemon_cmd`: no CDP endpoint
/// env vars at all (there is no `connectOverCDP` in this mode) — just
/// `GHAX_BRIDGE=1` + the port the daemon's WebSocket server should listen
/// on. `GHAX_BROWSER_KIND` is a display label only in this mode (bridge
/// mode is browser-agnostic; the daemon never launches or detects one).
fn build_daemon_cmd_bridge(
    cfg: &Config,
    opts: &BridgeSpawnOpts<'_>,
    bundle: &std::path::Path,
    stderr_file: std::fs::File,
) -> std::process::Command {
    let BridgeSpawnOpts {
        bridge_port,
        port_explicit,
        control_active,
        bind_filter,
        pair_code,
    } = *opts;
    let mut cmd = std::process::Command::new("node");
    cmd.arg("--enable-source-maps")
        .arg(bundle)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::from(stderr_file))
        .env("GHAX_STATE_FILE", cfg.state_file.as_os_str())
        .env("GHAX_BRIDGE", "1")
        .env("GHAX_BRIDGE_PORT", bridge_port.to_string())
        .env("GHAX_BROWSER_KIND", "chrome");
    // Without --bridge-port the daemon walks up from the base until it finds a
    // free port, which is how a second agent's daemon gets a bridge at all. An
    // explicit port is a request, not a hint: it binds or it fails.
    if port_explicit {
        cmd.env("GHAX_BRIDGE_PORT_EXPLICIT", "1");
    }
    if control_active {
        cmd.env("GHAX_BRIDGE_CONTROL", "active");
    }
    // Restrict which extension instance may bind, so a second browser (or a
    // forgotten install in another profile) parks instead of racing.
    if let Some(filter) = bind_filter {
        cmd.env("GHAX_BRIDGE_BROWSER", filter);
    }
    if let Some(code) = pair_code {
        cmd.env("GHAX_BRIDGE_PAIR_CODE", code);
    }
    detach_session(&mut cmd);
    cmd
}

/// Shared setsid pre_exec — see the comment above its call site in
/// `build_daemon_cmd` for why the daemon needs its own session.
fn detach_session(cmd: &mut std::process::Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                unsafe extern "C" {
                    fn setsid() -> i32;
                }
                // -1 only when the caller is already a process-group leader,
                // which a freshly-forked child never is. Ignore the return
                // rather than abort the spawn.
                // SAFETY: setsid(2) takes no arguments and is async-signal-safe.
                setsid();
                Ok(())
            });
        }
    }
    #[cfg(not(unix))]
    {
        let _ = cmd;
    }
}

fn open_stderr_capture(cfg: &Config) -> Result<(std::path::PathBuf, std::fs::File)> {
    let path = cfg
        .state_dir
        .join(format!("ghax-daemon-spawn-{}.stderr", std::process::id()));
    let file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&path)
        .map_err(|e| anyhow::anyhow!("Failed to open daemon stderr capture: {e}"))?;
    Ok((path, file))
}

fn spawn_daemon(
    cfg: &Config,
    endpoint: &CdpEndpoint,
    kind: &BrowserKind,
    capture_bodies: Option<&str>,
    downloads_dir: Option<&str>,
    agent_name: Option<&str>,
) -> Result<DaemonState> {
    ensure_state_dir(cfg)?;
    let bundle = resolve_daemon_bundle()?;
    run_spawn_retry_loop(cfg, &bundle, |stderr_file| {
        let mut cmd = build_daemon_cmd(
            cfg,
            endpoint,
            kind,
            capture_bodies,
            downloads_dir,
            &bundle,
            stderr_file,
        );
        set_agent_name(&mut cmd, agent_name);
        cmd
    })
}

/// `ghax attach --extension` variant of `spawn_daemon` — starts the daemon
/// in bridge mode (`GHAX_BRIDGE=1`) instead of pointing it at a CDP
/// endpoint. `control_active` maps to `GHAX_BRIDGE_CONTROL=active`, which
/// makes the daemon drive the browser's active tab as soon as the extension
/// connects. See `build_daemon_cmd_bridge` and daemon.ts's bridge-mode
/// branch in `main()`.
fn spawn_daemon_bridge(
    cfg: &Config,
    bridge_port: u16,
    port_explicit: bool,
    control_active: bool,
    bind_filter: Option<&str>,
    pair_code: Option<&str>,
    agent_name: Option<&str>,
) -> Result<DaemonState> {
    ensure_state_dir(cfg)?;
    let bundle = resolve_daemon_bundle()?;
    let opts = BridgeSpawnOpts {
        bridge_port,
        port_explicit,
        control_active,
        bind_filter,
        pair_code,
    };
    run_spawn_retry_loop(cfg, &bundle, |stderr_file| {
        let mut cmd = build_daemon_cmd_bridge(cfg, &opts, &bundle, stderr_file);
        set_agent_name(&mut cmd, agent_name);
        cmd
    })
}

/// `ghax attach --name <label>` reaches the daemon as GHAX_AGENT.
fn set_agent_name(cmd: &mut std::process::Command, agent_name: Option<&str>) {
    if let Some(name) = agent_name {
        cmd.env("GHAX_AGENT", name);
    }
}

/// An 8-digit pairing code from the OS CSPRNG.
///
/// This code is the authentication secret for the bridge pairing gate, so it
/// must be UNPREDICTABLE — an earlier clock+pid mix was computable by any local
/// process that knew the daemon's start time and pid, which defeats the point.
/// 8 digits (10^8 space) plus the daemon-side throttle in src/bridge.ts makes
/// localhost brute-force infeasible while staying short enough to type/speak.
/// Rejection sampling avoids the modulo bias a bare `% 100_000_000` would add.
fn mint_pair_code() -> String {
    loop {
        let mut buf = [0u8; 4];
        getrandom::fill(&mut buf).expect("OS CSPRNG unavailable");
        let n = u32::from_le_bytes(buf);
        // Largest multiple of 1e8 that fits in u32 (4.29e9): 4_200_000_000.
        // Discard the biased tail so every 8-digit code is equally likely.
        if n < 4_200_000_000 {
            return format!("{:08}", n % 100_000_000);
        }
    }
}

/// Shared attempt/bootstrap-retry loop used by both `spawn_daemon` (CDP
/// mode) and `spawn_daemon_bridge` (`--extension` mode): up to 2 attempts —
/// initial spawn, then an optional bootstrap-and-retry if the daemon's
/// stderr signals a missing bare-import dep (the BUG-001 case — playwright/
/// source-map/ws not installed beside the bundle). `build_cmd` receives a
/// fresh stderr-capture file per attempt and returns the ready-to-spawn
/// `Command`.
fn run_spawn_retry_loop(
    cfg: &Config,
    bundle: &std::path::Path,
    mut build_cmd: impl FnMut(std::fs::File) -> std::process::Command,
) -> Result<DaemonState> {
    if let Some(dir) = bundle.parent() {
        bootstrap_daemon_runtime(dir, false, RUNTIME_WAIT, install_runtime)?;
    }
    let mut last_err: Option<anyhow::Error> = None;
    for attempt in 0..2 {
        let (stderr_path, stderr_file) = open_stderr_capture(cfg)?;
        let mut cmd = build_cmd(stderr_file);
        let mut child = cmd
            .spawn()
            .map_err(|e| anyhow::anyhow!("Failed to spawn daemon (node {bundle:?}): {e}"))?;

        // Dropping `child` afterwards leaves the daemon running on its own.
        match wait_for_daemon(cfg, &mut child, Some(&stderr_path)) {
            Ok(state) => {
                let _ = std::fs::remove_file(&stderr_path);
                return Ok(state);
            }
            Err(e) => {
                let stderr_text = std::fs::read_to_string(&stderr_path).unwrap_or_default();
                let _ = std::fs::remove_file(&stderr_path);

                // First failure + missing-module signature → bootstrap and retry.
                // Second failure or unrelated cause → propagate.
                if attempt == 0 && is_missing_module(&stderr_text) {
                    let Some(parent) = bundle.parent() else {
                        return Err(e);
                    };
                    bootstrap_daemon_runtime(parent, true, RUNTIME_WAIT, install_runtime)
                        .map_err(|be| anyhow::anyhow!("{e}\n\nAuto-bootstrap also failed: {be}"))?;
                    last_err = Some(e);
                    continue;
                }
                return Err(e);
            }
        }
    }
    Err(last_err.unwrap_or_else(|| anyhow::anyhow!("daemon failed after retry")))
}

const RUNTIME_WAIT: Duration = Duration::from_secs(180);
const RUNTIME_DEPS: [(&str, &str); 3] = [
    ("playwright", PLAYWRIGHT_VERSION),
    ("source-map", SOURCE_MAP_VERSION),
    ("ws", WS_VERSION),
];

fn runtime_version(version: &str) -> Option<[u64; 3]> {
    let mut parts = version.split('.');
    let numbers = [
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    ];
    parts.next().is_none().then_some(numbers)
}

fn lock_runtime(dir: &Path, timeout: Duration) -> Result<std::fs::File> {
    let path = dir.join(".ghax-runtime.lock");
    let file = std::fs::File::options()
        .create(true)
        .write(true)
        .truncate(false)
        .open(&path)?;
    let start = Instant::now();
    let mut waiting = false;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(std::fs::TryLockError::Error(e)) => return Err(e.into()),
            Err(std::fs::TryLockError::WouldBlock) => {
                let remaining = timeout.saturating_sub(start.elapsed());
                if remaining.is_zero() {
                    anyhow::bail!(
                        "Timed out waiting for {}. Retry ghax attach.",
                        path.display()
                    );
                }
                if !waiting {
                    eprintln!(
                        "ghax: waiting for another attach to update {}",
                        dir.display()
                    );
                    waiting = true;
                }
                std::thread::sleep(Duration::from_millis(100).min(remaining));
            }
        }
    }
}

fn bootstrap_daemon_runtime(
    dir: &Path,
    missing_import: bool,
    timeout: Duration,
    install: impl FnOnce(&Path, bool) -> Result<()>,
) -> Result<()> {
    // Only Node's missing-import retry requires a successful install.
    match refresh_runtime(dir, missing_import, timeout, install) {
        Err(e) if !missing_import => {
            eprintln!(
                "ghax: warning: could not refresh runtime in {} ({e}). Using installed versions.",
                dir.display()
            );
            Ok(())
        }
        result => result,
    }
}

fn refresh_runtime(
    dir: &Path,
    missing_import: bool,
    timeout: Duration,
    install: impl FnOnce(&Path, bool) -> Result<()>,
) -> Result<()> {
    let path = dir.join("package.json");
    // Only create a new runtime after Node confirms a missing import.
    // A checkout can resolve dependencies from an ancestor directory.
    let plan = || -> Result<_> {
        let (previous, mut pkg) = match std::fs::read_to_string(&path) {
            Ok(raw) => {
                let pkg: serde_json::Value = serde_json::from_str(&raw)?;
                if pkg["name"] != "ghax-daemon-runtime" {
                    return Ok(None);
                }
                (Some(raw), pkg)
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                if !missing_import {
                    return Ok(None);
                }
                (
                    None,
                    serde_json::json!({"name":"ghax-daemon-runtime", "private":true, "type":"module"}),
                )
            }
            Err(e) => return Err(e.into()),
        };
        // npm reconciles the whole manifest, even when only one module needs repair.
        let mut needed = missing_import;
        let mut changed = false;
        if !pkg["dependencies"].is_object() {
            pkg["dependencies"] = serde_json::json!({});
        }
        for (name, pin) in RUNTIME_DEPS {
            let module = dir.join("node_modules").join(name).join("package.json");
            let installed: serde_json::Value = std::fs::read(module)
                .ok()
                .and_then(|raw| serde_json::from_slice(&raw).ok())
                .unwrap_or_default();
            let version = installed["version"].as_str().unwrap_or_default();
            needed |= runtime_version(version) < runtime_version(pin);
            let declared = pkg["dependencies"][name].as_str().unwrap_or_default();
            let target = [pin, version, declared]
                .into_iter()
                .max_by_key(|v| runtime_version(v))
                .unwrap();
            if target != declared {
                pkg["dependencies"][name] = target.into();
                changed = true;
            }
        }
        Ok(needed.then_some((previous, pkg, changed)))
    };
    if plan()?.is_none() {
        return Ok(());
    }
    let _lock = lock_runtime(dir, timeout)?;
    let Some((previous, pkg, changed)) = plan()? else {
        return Ok(());
    };
    eprintln!("ghax: updating runtime dependencies in {}", dir.display());
    if !changed {
        return install(dir, missing_import);
    }
    let result = std::fs::write(&path, serde_json::to_vec_pretty(&pkg)?)
        .map_err(anyhow::Error::from)
        .and_then(|_| install(dir, missing_import));
    if let Err(e) = &result {
        // A manifest left by a failed first install would mark a checkout as managed.
        match previous {
            Some(raw) => std::fs::write(&path, raw),
            None => std::fs::remove_file(&path),
        }
        .map_err(|restore| {
            anyhow::anyhow!("{e}. Failed to restore {}: {restore}", path.display())
        })?;
    }
    result
}

fn install_runtime(dir: &Path, missing_import: bool) -> Result<()> {
    let mut npm = std::process::Command::new(if cfg!(windows) { "npm.cmd" } else { "npm" });
    npm.args([
        "install",
        "--silent",
        "--no-audit",
        "--no-fund",
        "--omit=dev",
    ]);
    if !missing_import {
        npm.args(["--fetch-timeout=15000", "--fetch-retries=1"]);
    }
    let status = npm
        .current_dir(dir)
        .status()
        .map_err(|e| anyhow::anyhow!("Failed to run npm install in {}: {e}", dir.display()))?;
    if !status.success() {
        return Err(anyhow::anyhow!(
            "npm install in {} exited with {status}",
            dir.display()
        ));
    }
    Ok(())
}

// Kept in sync with package.json by bootstrap_versions_match_package_json.
const PLAYWRIGHT_VERSION: &str = "1.66.1";
const SOURCE_MAP_VERSION: &str = "0.8.0";
const WS_VERSION: &str = "8.23.4";

// ─────────────────────────────────────────────────────────────────────────────
// Choosing a browser that is already running
// ─────────────────────────────────────────────────────────────────────────────

/// Ask in a terminal. Anything but a listed number means none: the browsers
/// here belong to someone else until the user says otherwise.
fn pick_endpoint(mut endpoints: Vec<CdpEndpoint>) -> Option<CdpEndpoint> {
    println!("Running browsers, none started from here:");
    for (i, ep) in endpoints.iter().enumerate() {
        println!("  [{}] {}", i + 1, describe_with_profile(ep));
    }
    print!("Attach to [1-{}] (Enter = none): ", endpoints.len());
    let _ = io::stdout().flush();
    let mut line = String::new();
    let _ = io::stdin().read_line(&mut line);
    let n = picked(&line, endpoints.len())?;
    Some(endpoints.swap_remove(n))
}

/// Index for a 1-based answer.
fn picked(line: &str, count: usize) -> Option<usize> {
    let n: usize = line.trim().parse().ok()?;
    (1..=count).contains(&n).then(|| n - 1)
}

/// Provably on that profile: "couldn't tell" is no.
fn runs_profile(ep: &CdpEndpoint, want: &Path) -> bool {
    matches!(
        crate::browser_owner::user_data_dir_for_port(ep.port),
        Some(Some(have))
            if crate::browser_owner::normalize(&have) == crate::browser_owner::normalize(want)
    )
}

fn describe_with_profile(ep: &CdpEndpoint) -> String {
    format!(
        "{} (profile {})",
        describe_endpoint(ep),
        crate::browser_owner::describe(&crate::browser_owner::user_data_dir_for_port(ep.port))
    )
}

// ─────────────────────────────────────────────────────────────────────────────
// Public command entrypoints
// ─────────────────────────────────────────────────────────────────────────────

/// `ghax attach` — mirror of `cmdAttach` in cli.ts.
pub fn cmd_attach(parsed: &Parsed, cfg: &Config) -> Result<i32> {
    crate::update::maybe_show_banner();

    // `--name <label>`: how this agent shows up as a tab owner in every other
    // agent's `ghax tabs`. The daemon reads GHAX_AGENT and stores it in its
    // ~/.ghax/daemons entry; the spawn functions pass it through `Command::env`
    // (process-wide `set_var` is unsafe in edition 2024), and exporting the env
    // var yourself works the same.
    let agent_name: Option<&str> = parsed.flags.get("name").and_then(|v| v.as_str());

    let explicit_port: Option<u16> = parsed
        .flags
        .get("port")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse().ok());

    let browser_opt: Option<BrowserKind> = parsed
        .flags
        .get("browser")
        .and_then(|v| v.as_str())
        .and_then(BrowserKind::from_str);

    let mut launch = matches!(
        parsed.flags.get("launch"),
        Some(serde_json::Value::Bool(true))
    );

    // `--ephemeral [label]`: a throwaway Edge Beta profile, deleted on detach.
    // Implies --launch. The label is `--ephemeral <label>`, else `--name`,
    // else GHAX_AGENT, else `scratch`.
    let ephemeral_label: Option<String> = match parsed.flags.get("ephemeral") {
        None => None,
        Some(v) => {
            if parsed.flags.contains_key("data-dir")
                || parsed.flags.contains_key("load-extension")
                || parsed.flags.contains_key("extension")
            {
                eprintln!(
                    "--ephemeral can't be combined with --data-dir, --load-extension or --extension"
                );
                return Ok(EXIT_NOT_ATTACHED);
            }
            launch = true;
            Some(crate::ephemeral::resolve_label(v.as_str().or(agent_name))?)
        }
    };
    // `--browser edge-beta`: Edge Beta on a profile that is kept, for sign-ins
    // that must survive `detach`.
    let want_beta = parsed.flags.get("browser").and_then(|v| v.as_str()) == Some("edge-beta");
    if want_beta && !launch && explicit_port.is_none() && !parsed.flags.contains_key("extension") {
        // A port scan can't tell Beta from stable Edge: never guess.
        eprintln!(
            "--browser edge-beta needs --launch [--data-dir <dir>], or --port <n> for one that is already open"
        );
        return Ok(EXIT_NOT_ATTACHED);
    }
    if let Some(d) = parsed.flags.get("data-dir").and_then(|v| v.as_str())
        && crate::ephemeral::in_root(Path::new(d))
    {
        eprintln!(
            "--data-dir {d} is inside ~/.ghax/ephemeral, where profiles are deleted. Pick another folder."
        );
        return Ok(EXIT_NOT_ATTACHED);
    }
    let headless = matches!(
        parsed.flags.get("headless"),
        Some(serde_json::Value::Bool(true))
    );

    // --capture-bodies forms:
    //   absent   → None
    //   (bool)   → Some("*")     captures everything
    //   (string) → Some(pattern) URL-filter
    let capture_bodies: Option<String> = match parsed.flags.get("capture-bodies") {
        None => None,
        Some(serde_json::Value::Bool(true)) => Some("*".to_string()),
        Some(serde_json::Value::String(s)) => Some(s.clone()),
        _ => None,
    };
    let capture_bodies_ref: Option<&str> = capture_bodies.as_deref();

    // --downloads-dir <path>: override where attached-browser downloads land.
    // Absent → daemon defaults to the user's real ~/Downloads.
    let downloads_dir: Option<String> = parsed
        .flags
        .get("downloads-dir")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let downloads_dir_ref: Option<&str> = downloads_dir.as_deref();

    // ── Already attached? Short-circuit. ────────────────────────────────────
    if let Some(existing) = state::read_state(cfg) {
        if state::is_process_alive(existing.pid) {
            // Quick health check.
            let url = format!("http://127.0.0.1:{}/health", existing.port);
            let alive = crate::http::local_client_builder()
                .timeout(Duration::from_millis(1500))
                .build()
                .ok()
                .and_then(|c| c.get(&url).send().ok())
                .and_then(|r| r.json::<serde_json::Value>().ok())
                .and_then(|b| b.get("ok").and_then(|v| v.as_bool()))
                == Some(true);

            if alive {
                // A profile the caller wants kept must not end up being the
                // throwaway browser this state file already drives.
                let cdp = crate::browser_owner::cdp_port_of(&existing.browser_url);
                let wants_kept = ephemeral_label.is_none()
                    && (want_beta
                        || ["data-dir", "load-extension", "extension"]
                            .iter()
                            .any(|f| parsed.flags.contains_key(*f)));
                if wants_kept && let Some(l) = crate::ephemeral::driven_label(&existing) {
                    eprintln!(
                        "refusing to attach: this state file drives ephemeral '{l}', whose profile is deleted on detach.\n  Use a separate GHAX_STATE_FILE, or run 'ghax detach' first."
                    );
                    return Ok(EXIT_NOT_ATTACHED);
                }
                if want_beta {
                    let dir = parsed
                        .flags
                        .get("data-dir")
                        .and_then(|v| v.as_str())
                        .map(PathBuf::from)
                        .or_else(|| launch.then(beta_profile_dir));
                    let same = cdp.is_some_and(|p| {
                        crate::ephemeral::port_runs_beta(p)
                            && explicit_port.is_none_or(|e| e == p)
                            && dir.is_none_or(|d| crate::ephemeral::port_serves_dir(p, &d))
                    });
                    if !same {
                        eprintln!(
                            "refusing to attach: this state file already drives a different browser ({}).\n  Use a separate GHAX_STATE_FILE, or run 'ghax detach' first.",
                            existing.browser_kind
                        );
                        return Ok(EXIT_NOT_ATTACHED);
                    }
                }
                // Saying "already attached" to a different label would leave
                // the caller working in the wrong account.
                if let Some(want) = ephemeral_label.as_deref() {
                    let driven = crate::ephemeral::driven_label(&existing);
                    let any_label = parsed
                        .flags
                        .get("ephemeral")
                        .and_then(|v| v.as_str())
                        .is_none()
                        && agent_name.is_none()
                        && std::env::var("GHAX_AGENT").map_or(true, |s| s.is_empty());
                    let same = match driven.as_deref() {
                        Some(have) => any_label || have == want,
                        None => false,
                    };
                    if !same {
                        let now = driven.map_or_else(
                            || format!("another browser ({})", existing.browser_kind),
                            |l| format!("ephemeral '{l}'"),
                        );
                        eprintln!(
                            "refusing to attach: this state file already drives {now}, not ephemeral '{want}'.\n  Use a separate GHAX_STATE_FILE per label, or run 'ghax detach' first."
                        );
                        return Ok(EXIT_NOT_ATTACHED);
                    }
                }
                println!(
                    "already attached — pid {}, port {}, browser {}",
                    existing.pid, existing.port, existing.browser_kind
                );
                return Ok(EXIT_OK);
            }
        }
        // Stale state file.
        clear_state(cfg);
    }

    // ── Bridge mode (`--extension`) — no CDP endpoint involved at all. ──────
    if matches!(
        parsed.flags.get("extension"),
        Some(serde_json::Value::Bool(true))
    ) {
        return cmd_attach_extension(parsed, cfg);
    }

    // ── Step 1: find an endpoint ─────────────────────────────────────────────
    // `--launch` never reuses a listener (TASK-021): it always starts a new
    // browser on a free port, so the scan below is skipped entirely.
    let mut endpoint: Option<CdpEndpoint> = None;
    let takeover = matches!(
        parsed.flags.get("takeover"),
        Some(serde_json::Value::Bool(true))
    );
    let data_dir_opt: Option<PathBuf> = parsed
        .flags
        .get("data-dir")
        .and_then(|v| v.as_str())
        .map(PathBuf::from);

    // An open ephemeral browser with this label is reused, not relaunched.
    let mut ephemeral_dir: Option<PathBuf> = None;
    let mut ephemeral_launched = false;
    if let Some(label) = ephemeral_label.as_deref() {
        crate::ephemeral::verify_binary()?;
        if let Some(inst) = crate::ephemeral::find_live(label) {
            let served = crate::ephemeral::port_serves_dir(inst.record.cdp_port, &inst.dir);
            match probe_cdp(inst.record.cdp_port).filter(|_| served) {
                Some(ep) => {
                    println!(
                        "reusing ephemeral '{label}' on :{} ({})",
                        inst.record.cdp_port,
                        inst.dir.display()
                    );
                    endpoint = Some(ep);
                    launch = false;
                    ephemeral_dir = Some(inst.dir.clone());
                }
                None => {
                    eprintln!(
                        "ephemeral '{label}' is open (pid {}) but CDP :{} does not answer.\n  Close it with 'ghax ephemeral close {label}' and retry.",
                        inst.record.browser_pid, inst.record.cdp_port
                    );
                    return Ok(EXIT_NOT_ATTACHED);
                }
            }
        }
    }

    if launch || endpoint.is_some() {
        // fall through to the launch path (or the reused ephemeral endpoint)
    } else if let Some(port) = explicit_port {
        if let Some(hit) = probe_cdp(port) {
            let hit_kind = infer_kind_from_ua(&hit.version.user_agent);
            if browser_opt.is_none() || browser_opt.as_ref() == Some(&hit_kind) {
                endpoint = Some(hit);
            }
        }
    } else {
        let mut found = scan_cdp_ports(PORT_BASE, PORT_RANGE);
        if let Some(ref kind) = browser_opt {
            found.retain(|ep| &infer_kind_from_ua(&ep.version.user_agent) == kind);
        }
        // A running browser is somebody's: a session that is detached for a
        // moment looks the same as nobody. On 2026-12-27 a bare attach took
        // another session's signed-in browser that way. So only go back to
        // one this state file launched or named before; anything else has to
        // be named.
        // Its port is asked directly: `--launch` also uses ports past the scan.
        let mine = crate::browser_owner::remembered(cfg)
            .filter(|_| data_dir_opt.is_none())
            .and_then(|url| {
                let ep = probe_cdp(crate::browser_owner::cdp_port_of(&url)?)?;
                (ep.browser_url == url).then_some(ep)
            })
            .filter(|ep| {
                browser_opt
                    .as_ref()
                    .is_none_or(|k| &infer_kind_from_ua(&ep.version.user_agent) == k)
            });
        let named_profile = |ep: &CdpEndpoint| {
            data_dir_opt
                .as_ref()
                .is_some_and(|want| runs_profile(ep, want))
        };
        if mine.is_some() {
            endpoint = mine;
        } else if let Some(i) = found.iter().position(named_profile) {
            endpoint = Some(found.swap_remove(i));
        } else if !found.is_empty() {
            if io::stdin().is_terminal() && data_dir_opt.is_none() {
                endpoint = pick_endpoint(found);
                if endpoint.is_none() {
                    eprintln!("not attached");
                    return Ok(EXIT_NOT_ATTACHED);
                }
            } else {
                eprintln!(
                    "refusing to attach: say which browser. None of these was started from here, so it may be another session's or yours:"
                );
                for ep in &found {
                    eprintln!(
                        "  {}\n    ghax attach --port {}",
                        describe_with_profile(ep),
                        ep.port
                    );
                }
                eprintln!("For a browser of your own: ghax attach --launch");
                return Ok(EXIT_NOT_ATTACHED);
            }
        }
    }

    let mut kind: BrowserKind = browser_opt.clone().unwrap_or(BrowserKind::Edge);
    let mut profile: Option<Option<PathBuf>> = None;

    if endpoint.is_none() {
        // ── Step 2: launch path ──────────────────────────────────────────────
        let browsers = detect_browsers();

        if !launch {
            // If --browser filtered out live CDPs, give a helpful error.
            if let (Some(requested), None) = (browser_opt.as_ref(), explicit_port) {
                let any_running = scan_cdp_ports(PORT_BASE, PORT_RANGE);
                if !any_running.is_empty() {
                    let describe_list: Vec<String> = any_running
                        .iter()
                        .map(|ep| {
                            format!(
                                "{} on :{}",
                                infer_kind_from_ua(&ep.version.user_agent).as_str(),
                                ep.port
                            )
                        })
                        .collect();
                    eprintln!(
                        "--browser {} requested, but only {} running.\n  Pass --launch to start {}, or name a running one with --port <n>.",
                        requested.as_str(),
                        describe_list.join(", "),
                        requested.as_str(),
                    );
                    return Ok(EXIT_NOT_ATTACHED);
                }
            }
            eprintln!(
                "{}",
                launch_instructions(explicit_port.unwrap_or(PORT_BASE), &browsers)
            );
            return Ok(EXIT_NOT_ATTACHED);
        }

        if browsers.is_empty() {
            eprintln!(
                "No supported browsers installed. Expected Edge, Chrome, Chromium, Brave, or Arc."
            );
            return Ok(EXIT_NOT_ATTACHED);
        }

        let beta: Option<BrowserBinary> = if ephemeral_label.is_some() || want_beta {
            Some(BrowserBinary {
                kind: BrowserKind::Edge,
                path: crate::ephemeral::verify_binary()?,
                label: "Microsoft Edge Beta",
            })
        } else {
            None
        };
        let target = if let Some(ref b) = beta {
            Some(b)
        } else if let Some(ref kind) = browser_opt {
            browsers.iter().find(|b| &b.kind == kind)
        } else {
            browsers
                .iter()
                .find(|b| b.kind == BrowserKind::Edge)
                .or_else(|| browsers.first())
        };

        let target = match target {
            Some(t) => t,
            None => {
                eprintln!(
                    "Browser {} not found. Installed: {}",
                    browser_opt.as_ref().unwrap().as_str(),
                    browsers
                        .iter()
                        .map(|b| b.kind.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                );
                return Ok(EXIT_NOT_ATTACHED);
            }
        };

        // Pick the launch port.
        // Never reuse a listener: anything bound to the port (another
        // session's browser, a bridge daemon on 9223+) is skipped.
        let launch_port: u16;
        if let Some(port) = explicit_port {
            if !crate::browser_owner::port_is_bindable(port) {
                eprintln!(
                    "--launch --port {port}: :{port} is already in use{}. --launch always starts a new browser.\n  Drop --port to auto-pick a free one, or attach without --launch to use the running browser.",
                    probe_cdp(port)
                        .map(|ep| format!(" by {}", describe_endpoint(&ep)))
                        .unwrap_or_default()
                );
                return Ok(EXIT_NOT_ATTACHED);
            }
            launch_port = port;
        } else {
            match pick_launch_port(crate::browser_owner::port_is_bindable) {
                Some(p) => {
                    if p != PORT_BASE {
                        println!(":{PORT_BASE} in use — using :{p}");
                    }
                    launch_port = p;
                }
                None => {
                    eprintln!(
                        "No free port in {PORT_BASE}..{} (all occupied). Pass --port to override.",
                        PORT_BASE + LAUNCH_PORT_RANGE - 1
                    );
                    return Ok(EXIT_NOT_ATTACHED);
                }
            }
        }

        let load_ext = parsed.flags.get("load-extension").and_then(|v| v.as_str());
        let data_dir_opt = match ephemeral_label.as_deref() {
            Some(label) => Some(crate::ephemeral::create_dir(label)?),
            // Never share stable Edge's default scratch profile: Beta is newer
            // and upgrades the files it opens.
            None if want_beta && data_dir_opt.is_none() => Some(beta_profile_dir()),
            None => data_dir_opt.clone(),
        };

        let ext_note = load_ext
            .map(|e| format!(" with unpacked extension from {e}"))
            .unwrap_or_default();
        let profile_note = data_dir_opt
            .as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| format!("~/.ghax/{}-profile", target.kind.as_str()));
        let headless_note = if headless { " [headless]" } else { "" };

        println!(
            "launching {}{} with CDP on :{launch_port} (profile: {profile_note}){ext_note}",
            target.label, headless_note
        );

        let launched = match launch_browser(
            target,
            launch_port,
            data_dir_opt.clone(),
            headless,
            load_ext,
        ) {
            Ok(l) => l,
            Err(e) => {
                // The browser may be running even though the launch failed
                // (lost port race, CDP timeout): stop it, then drop the folder.
                if ephemeral_label.is_some()
                    && let Some(dir) = data_dir_opt.as_ref()
                {
                    crate::ephemeral::discard(dir);
                }
                return Err(e);
            }
        };
        if let Some(label) = ephemeral_label.as_deref() {
            let dir = launched.data_dir.clone();
            // Fail closed: the port must be served by THIS profile, provably.
            if !crate::ephemeral::port_serves_dir(launched.endpoint.port, &dir) {
                crate::ephemeral::discard(&dir);
                return Err(anyhow::anyhow!(
                    "could not confirm :{} is the new ephemeral browser; closed it. Retry.",
                    launched.endpoint.port
                ));
            }
            if let Err(e) = crate::ephemeral::write_record(
                &dir,
                &crate::ephemeral::Record {
                    label: label.to_string(),
                    browser_pid: launched.pid as i32,
                    cdp_port: launched.endpoint.port,
                    state_file: cfg.state_file.clone(),
                    shared_with: vec![],
                    created: crate::ephemeral::now_secs(),
                },
            ) {
                crate::ephemeral::discard(&dir);
                return Err(e);
            }
            ephemeral_dir = Some(dir);
            ephemeral_launched = true;
        }
        profile = Some(Some(launched.data_dir.clone()));
        endpoint = Some(launched.endpoint);
        kind = target.kind.clone();
    } else if let Some(ref ep) = endpoint {
        kind = browser_opt
            .clone()
            .unwrap_or_else(|| infer_kind_from_ua(&ep.version.user_agent));

        // Ownership guard (TASK-021): refuse a browser another live daemon
        // drives, or one whose profile isn't the --data-dir asked for.
        let found = crate::browser_owner::user_data_dir_for_port(ep.port);
        if want_beta {
            let throwaway = matches!(&found, Some(Some(d)) if crate::ephemeral::in_root(d));
            if throwaway || !crate::ephemeral::port_runs_beta(ep.port) {
                eprintln!(
                    "refusing to attach: :{} is {}, not Edge Beta on a kept profile",
                    ep.port,
                    if throwaway {
                        "a throwaway --ephemeral browser"
                    } else {
                        "another browser"
                    }
                );
                return Ok(EXIT_NOT_ATTACHED);
            }
        }
        if !takeover {
            if let Some(owner) = crate::browser_owner::other_owner(cfg, ep.port) {
                eprintln!(
                    "refusing to attach: {} (profile {}) is already driven by another ghax daemon: {}\n  Use 'ghax attach --launch' for your own browser, or pass --takeover to share it anyway.",
                    describe_endpoint(ep),
                    crate::browser_owner::describe(&found),
                    owner.describe()
                );
                return Ok(EXIT_NOT_ATTACHED);
            }
            if let Some(want) = data_dir_opt.as_ref() {
                let want_n = crate::browser_owner::normalize(want);
                let matches = match &found {
                    Some(Some(have)) => crate::browser_owner::normalize(have) == want_n,
                    Some(None) => false,
                    // Can't read the profile on this host: don't guess.
                    None => false,
                };
                if !matches {
                    eprintln!(
                        "refusing to attach: {} uses profile {}, not --data-dir {}.\n  Use 'ghax attach --launch --data-dir {}' to start a browser on that profile, or pass --takeover to attach anyway.",
                        describe_endpoint(ep),
                        crate::browser_owner::describe(&found),
                        want_n.display(),
                        want.display()
                    );
                    return Ok(EXIT_NOT_ATTACHED);
                }
            }
        }
        profile = found;
    }

    let ep = endpoint.unwrap(); // always Some at this point
    let state = match spawn_daemon(
        cfg,
        &ep,
        &kind,
        capture_bodies_ref,
        downloads_dir_ref,
        agent_name,
    ) {
        Ok(s) => s,
        Err(e) => {
            // A browser this call launched is closed, not left behind. One that
            // was already open (reuse, restart) holds sign-ins: keep it.
            if let Some(label) = ephemeral_label.as_deref()
                && !ephemeral_launched
            {
                eprintln!(
                    "ghax: ephemeral '{label}' is still open with its sign-ins. Retry 'ghax attach --ephemeral {label}', or 'ghax ephemeral close {label}' to delete it."
                );
            } else if let Some(label) = ephemeral_label.as_deref()
                && let Some(inst) = crate::ephemeral::find_live(label)
                && Some(&inst.dir) == ephemeral_dir.as_ref()
                && crate::browser_owner::other_owner(cfg, ep.port).is_none()
            {
                let _ = crate::ephemeral::close(&inst);
            }
            return Err(e);
        }
    };
    crate::browser_owner::remember(cfg, &ep.browser_url);
    // This daemon now drives the instance: its detach closes it.
    if let Some(dir) = ephemeral_dir.as_ref() {
        crate::ephemeral::adopt(dir, cfg);
    }
    // POSIX convention — stay quiet on fresh success. `--verbose` restores
    // the pid/port/browser one-liner for humans; the `already attached`
    // branch above still prints because that's informational, not success.
    let verbose = matches!(
        parsed.flags.get("verbose"),
        Some(serde_json::Value::Bool(true))
    ) || std::env::var("GHAX_VERBOSE").is_ok();
    let profile_s = crate::browser_owner::describe(&profile);
    if parsed.json() {
        println!(
            "{}",
            serde_json::json!({
                "pid": state.pid,
                "port": state.port,
                "browser": state.browser_kind,
                "cdpPort": ep.port,
                "userDataDir": profile_s,
                "ephemeral": ephemeral_label,
            })
        );
    } else {
        if verbose {
            println!(
                "attached — pid {}, port {}, browser {}",
                state.pid, state.port, state.browser_kind
            );
        }
        // Always say which profile we drive, on stderr so a quiet
        // success keeps stdout empty.
        eprintln!("profile: {profile_s} (cdp :{})", ep.port);
    }
    Ok(EXIT_OK)
}

// ─────────────────────────────────────────────────────────────────────────────
// `ghax attach --extension` — the chrome.debugger bridge (experimental).
//
// Since Edge 150 / Chrome 136, `--remote-debugging-port` is silently
// ignored on the browser's default profile, so nothing above this comment
// (CDP endpoint scanning, `chromium.connectOverCDP`, browser launching) can
// reach the user's real, already-logged-in session. This path sidesteps
// all of that: it starts the daemon in bridge mode (`GHAX_BRIDGE=1`, see
// bridge.ts + daemon.ts) and waits for the ghax-bridge MV3 extension
// (`extension/`) to connect over a localhost WebSocket and relay CDP
// through `chrome.debugger` instead. Only `goto`/`eval`/`text` work this
// way today — see extension/README.md for the full scope note.
// ─────────────────────────────────────────────────────────────────────────────

/// How long `attach --extension` waits for the browser: `--timeout <ms>`, 60 s
/// without it. `None` for a value that is not a positive number of ms.
fn extension_wait(parsed: &Parsed) -> Option<Duration> {
    let Some(raw) = parsed.flags.get("timeout") else {
        return Some(Duration::from_secs(60));
    };
    let ms: u64 = raw.as_str()?.parse().ok()?;
    (ms > 0).then(|| Duration::from_millis(ms))
}

fn cmd_attach_extension(parsed: &Parsed, cfg: &Config) -> Result<i32> {
    let Some(wait) = extension_wait(parsed) else {
        eprintln!("ghax: --timeout needs milliseconds, e.g. --timeout 180000");
        return Ok(EXIT_USAGE);
    };
    let requested_port = parsed
        .flags
        .get("bridge-port")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<u16>().ok());
    let port_explicit = requested_port.is_some();
    let bridge_port: u16 = requested_port.unwrap_or(9223);
    let control_active = matches!(
        parsed.flags.get("control-active"),
        Some(serde_json::Value::Bool(true))
    );
    // In bridge mode --browser is a BIND FILTER, not a launch target: only a
    // matching extension instance may drive; others park.
    let bind_filter = parsed.flags.get("browser").and_then(|v| v.as_str());

    // --pair requires the extension to supply a matching code in `hello`,
    // closing the "any local process can drive the browser" gap. The bridge WS
    // is already localhost-only; this is defense-in-depth against other local
    // processes. A bare `--pair` mints an 8-digit code; `--pair <code>` uses one.
    let pair_code: Option<String> = match parsed.flags.get("pair") {
        Some(serde_json::Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(serde_json::Value::Bool(true)) => Some(mint_pair_code()),
        _ => None,
    };

    match resolve_extension_dir() {
        Some(dir) => {
            println!(
                "ghax bridge (experimental): load unpacked from {}",
                dir.display()
            );
            ensure_build_info(&dir);
        }
        None => println!(
            "ghax bridge (experimental): could not auto-locate the extension/ directory.\n  \
             Load unpacked from the `extension/` directory of your ghax checkout \
             (or set GHAX_EXTENSION_DIR to point at it)."
        ),
    }
    println!(
        "  1. edge://extensions or chrome://extensions → enable Developer mode → Load unpacked."
    );
    if control_active {
        println!(
            "  2. Nothing else to click — with --control-active the daemon drives the browser's active tab as soon as the extension connects."
        );
    } else {
        println!(
            "  2. Click the \"ghax bridge\" toolbar icon → \"Control this tab\" on the tab you want ghax to drive."
        );
    }
    if let Some(code) = &pair_code {
        println!("  ⚷  Pairing required. In the ghax bridge popup, enter this code: {code}");
    }
    println!("Starting daemon in bridge mode...");

    let state = spawn_daemon_bridge(
        cfg,
        bridge_port,
        port_explicit,
        control_active,
        bind_filter,
        pair_code.as_deref(),
        parsed.flags.get("name").and_then(|v| v.as_str()),
    )?;

    // The daemon may have auto-picked a higher port because another agent's
    // daemon already holds the base one. Report where it ACTUALLY landed — the
    // extension scans the whole window, so this needs no action, but a user
    // debugging two sessions has to be able to tell them apart.
    let actual_port = bridge_port_from_state(&state).unwrap_or(bridge_port);
    if actual_port != bridge_port {
        println!(
            "  Port {bridge_port} was busy (another ghax daemon?) — this one took {actual_port}."
        );
    }
    println!(
        "Waiting up to {}s for the extension on ws://127.0.0.1:{actual_port}...",
        wait.as_secs_f32()
    );

    match wait_for_extension(state.port, actual_port, wait, control_active) {
        Ok((info, controlled_tab)) => {
            let label = match &info {
                Some((agent, version)) => format!(" ({agent} v{version})"),
                None => String::new(),
            };
            // Same stale-extension warning `ghax version --full` prints, but
            // fired the moment the extension's hello actually lands here —
            // no need to wait for the user to separately run `version --full`
            // to find out they forgot to reload it after an update.
            if let Some((_, version)) = &info {
                let cli_version = env!("CARGO_PKG_VERSION");
                if version != cli_version {
                    eprintln!(
                        "ghax: WARNING: bridge extension is v{version}, CLI is v{cli_version} — reload it in edge://extensions (or chrome://extensions)."
                    );
                }
            }
            let tab_note = match controlled_tab {
                Some(id) => format!(", controlling tab {id}"),
                None => String::new(),
            };
            println!(
                "ghax bridge: extension connected{label}{tab_note} — pid {}, port {}, bridge port {actual_port}",
                state.pid, state.port
            );
            Ok(EXIT_OK)
        }
        Err(e) => {
            eprintln!("ghax: {e}");
            Ok(EXIT_NOT_ATTACHED)
        }
    }
}

/// The bridge WebSocket port the daemon actually bound, parsed out of the
/// state file's `browserUrl` (`bridge://127.0.0.1:9224`). The daemon may not
/// have got the port that was asked for — another agent's daemon holds it —
/// so this is the only authoritative source.
fn bridge_port_from_state(state: &DaemonState) -> Option<u16> {
    state
        .browser_url
        .strip_prefix("bridge://")?
        .rsplit(':')
        .next()?
        .parse()
        .ok()
}

/// The extension's `(agent, version)` from the bridge handshake.
type ExtensionInfo = (String, String);

/// Poll `GET /bridge-status` on the daemon until the extension's `hello`
/// handshake lands (and, when `require_control` is set, until it reports a
/// controlled tab), or `timeout` elapses. Returns the extension's
/// `(agent, version)` plus the controlled tab id (if any). `port` is the
/// daemon's RPC port; `bridge_port` only appears in the timeout message, which
/// has to name the WebSocket the extension failed to reach.
fn wait_for_extension(
    port: u16,
    bridge_port: u16,
    timeout: Duration,
    require_control: bool,
) -> Result<(Option<ExtensionInfo>, Option<i64>)> {
    let deadline = Instant::now() + timeout;
    let client = crate::http::local_client_builder()
        .timeout(Duration::from_millis(1500))
        .build()?;
    let url = format!("http://127.0.0.1:{port}/bridge-status");
    // A no-candidate window closing is not final: the matching browser may
    // still connect and bind. Remember the latest report and surface it only
    // when the normal timeout ends. Ambiguity cannot fix itself: fail now.
    let mut no_candidate: Option<String> = None;
    loop {
        if let Ok(resp) = client.get(&url).send()
            && resp.status().is_success()
            && let Ok(body) = resp.json::<serde_json::Value>()
        {
            if let Some(msg) = selection_failure(&body) {
                if selection_state(&body) == Some("no-candidate") {
                    no_candidate = Some(msg);
                } else {
                    return Err(anyhow::anyhow!(msg));
                }
            } else {
                no_candidate = None;
            }
            if body.get("connected").and_then(|v| v.as_bool()) == Some(true) {
                let controlled = body.get("controlledTabId").and_then(|v| v.as_i64());
                // With --control-active, don't declare success until
                // the active tab is actually under control, or the
                // first `ghax goto` would race the control handshake.
                if !require_control || controlled.is_some() {
                    let info = body.get("extensionInfo").and_then(|v| v.as_object());
                    let agent = info
                        .and_then(|m| m.get("agent"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown")
                        .to_string();
                    let version = info
                        .and_then(|m| m.get("version"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("?")
                        .to_string();
                    return Ok((Some((agent, version)), controlled));
                }
            }
        }
        if Instant::now() >= deadline {
            if let Some(msg) = no_candidate {
                return Err(anyhow::anyhow!(msg));
            }
            let extra = if require_control {
                "\n  (--control-active) The extension connected but never reported a controlled tab. \
                 Make sure a normal tab is focused (not edge://extensions itself)."
            } else {
                ""
            };
            return Err(anyhow::anyhow!(
                "timed out after {}s waiting for the ghax bridge extension on :{bridge_port}. \
                 On a busy machine give it longer: --timeout 180000.\n  \
                 Check: extension loaded unpacked (developer mode on), and — without --control-active — \
                 that you clicked \"Control this tab\" in its popup. The daemon is still running — \
                 `ghax detach` to stop it, or retry once the extension is loaded.{extra}",
                timeout.as_secs_f32()
            ));
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

fn selection_state(body: &serde_json::Value) -> Option<&str> {
    body.get("selection")?.get("state")?.as_str()
}

/// `/bridge-status` `selection` → the attach error for a first-bind that
/// refused to guess (plan 11, phase 1), or None while it's still open or bound.
/// One row per instance the daemon saw: browser · label · instanceId · port.
fn selection_failure(body: &serde_json::Value) -> Option<String> {
    let sel = body.get("selection")?;
    let state = sel.get("state").and_then(|v| v.as_str())?;
    if state != "ambiguous" && state != "no-candidate" {
        return None;
    }
    let filter = sel.get("filter").and_then(|v| v.as_str());
    let instances = sel
        .get("instances")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let text = |i: &serde_json::Value, k: &str| -> String {
        match i.get(k).and_then(|v| v.as_str()) {
            Some(s) if !s.is_empty() => s.to_string(),
            _ => "-".to_string(),
        }
    };
    let rows: Vec<String> = instances
        .iter()
        // An ambiguous pick lists only the browsers that tied; no-candidate
        // lists everything seen, since none of it matched.
        .filter(|i| {
            state != "ambiguous" || i.get("matches").and_then(|v| v.as_bool()) == Some(true)
        })
        .map(|i| {
            let port = i.get("port").and_then(|v| v.as_u64()).unwrap_or(0);
            let gone = if i.get("connected").and_then(|v| v.as_bool()) == Some(false) {
                "  (disconnected)"
            } else {
                ""
            };
            let name = match i.get("profile").and_then(|v| v.as_str()) {
                Some(p) if !p.is_empty() => p.to_string(),
                _ => text(i, "label"),
            };
            let pick = match i.get("suggest").and_then(|v| v.as_str()) {
                Some(s) if state == "ambiguous" && !s.is_empty() => {
                    // Quote forms with whitespace so they paste into a shell as one arg.
                    if s.chars().any(char::is_whitespace) {
                        format!("  → --browser '{s}'")
                    } else {
                        format!("  → --browser {s}")
                    }
                }
                _ if state == "ambiguous" => "  → no unique selector".to_string(),
                _ => String::new(),
            };
            format!(
                "  {} · {} · {} · :{port}{gone}{pick}",
                text(i, "browser"),
                name,
                text(i, "instanceId")
            )
        })
        .collect();
    let list = if rows.is_empty() {
        "  (none)".to_string()
    } else {
        rows.join("\n")
    };
    // A pending profile lookup is a retry, not a missing browser: the daemon's
    // own message says which peer, and the "waited" tail below would mislead.
    if let Some(m) = sel
        .get("message")
        .and_then(|v| v.as_str())
        .filter(|m| state != "ambiguous" && m.contains("profile lookup pending"))
    {
        return Some(m.to_string());
    }
    // Installed-profile verdicts (several installed matches, the one match not
    // connected, an unreadable inventory) are decided from disk, not from the
    // connected rows: the rows alone would read "0 browsers match (none)".
    // The daemon's message names the profiles, the unread files and any peer
    // whose profile lookup failed.
    let code = sel.get("code").and_then(|v| v.as_str()).unwrap_or("");
    if let Some(m) = sel.get("message").and_then(|v| v.as_str()).filter(|m| {
        code == "BRIDGE_PROFILES_INCOMPLETE"
            || m.contains("installed profile")
            || m.contains("installed browser profiles")
    }) {
        return Some(m.to_string());
    }
    Some(if state == "ambiguous" {
        let head = match filter {
            Some(f) => format!(
                "BRIDGE_AMBIGUOUS: {} browsers match --browser {f}; pick one with the --browser form shown (rows marked no unique selector need a popup label set in one browser):",
                rows.len()
            ),
            None => format!(
                "BRIDGE_AMBIGUOUS: {} browsers connected and no --browser picks one:",
                rows.len()
            ),
        };
        format!(
            "{head}\n{list}\n  Fix: `ghax detach && ghax attach --extension --browser <browser|profile|brand:profile>`, \
             or keep this daemon and run `ghax bridge use <instanceId|browser|profile|brand:profile>`."
        )
    } else {
        let head = match filter {
            Some(f) => {
                format!("BRIDGE_NO_CANDIDATE: no connected browser matches --browser {f}. Seen:")
            }
            None => "BRIDGE_NO_CANDIDATE: no connected browser. Seen:".to_string(),
        };
        format!(
            "{head}\n{list}\n  Waited the full attach timeout for a matching browser. The daemon is still running \
             and binds the first matching browser that connects. `ghax detach` stops it."
        )
    })
}

/// Best-effort discovery of the `extension/` directory to tell the user
/// where to `Load unpacked` from. Same tier ordering as
/// `resolve_daemon_bundle`, minus the GitHub-release self-heal (there's
/// nothing to download — the extension only exists in the source repo).
fn resolve_extension_dir() -> Option<PathBuf> {
    if let Ok(val) = std::env::var("GHAX_EXTENSION_DIR") {
        let p = PathBuf::from(&val);
        if p.join("manifest.json").exists() {
            return Some(p);
        }
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let candidate = dir.join("extension");
        if candidate.join("manifest.json").exists() {
            return Some(candidate);
        }
    }
    if let Some(share) = stable_share_dir() {
        let candidate = share.join("extension");
        if candidate.join("manifest.json").exists() {
            return Some(candidate);
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let mut dir = cwd.as_path();
        loop {
            let pkg = dir.join("package.json");
            if pkg.exists()
                && let Ok(raw) = std::fs::read_to_string(&pkg)
            {
                let v: serde_json::Value = serde_json::from_str(&raw).unwrap_or_default();
                if v.get("name").and_then(|n| n.as_str()) == Some("@ghax/cli") {
                    let candidate = dir.join("extension");
                    if candidate.join("manifest.json").exists() {
                        return Some(candidate);
                    }
                }
            }
            match dir.parent() {
                Some(p) => dir = p,
                None => break,
            }
        }
    }
    None
}

/// `ghax detach` — mirror of `cmdDetach` in cli.ts.
pub fn cmd_detach(cfg: &Config) -> Result<i32> {
    detach_impl(cfg, true)
}

pub(crate) fn detach_impl(cfg: &Config, close_ephemeral: bool) -> Result<i32> {
    let close_eph = |cfg: &Config| {
        if close_ephemeral {
            report_ephemeral_closed(crate::ephemeral::close_for_state(cfg));
        }
    };
    let state = match state::read_state(cfg) {
        None => {
            // The daemon exits by itself when idle and takes its state file
            // with it; its throwaway browser is still open and signed in.
            close_eph(cfg);
            println!("not attached");
            print_registered_daemons_hint();
            return Ok(EXIT_OK);
        }
        Some(s) => s,
    };

    if !state::is_process_alive(state.pid) {
        clear_state(cfg);
        close_eph(cfg);
        println!("stale state file cleared");
        return Ok(EXIT_OK);
    }

    // POST /shutdown — ignore errors (fall through to SIGTERM).
    let _ = crate::http::local_client_builder()
        .timeout(Duration::from_millis(1500))
        .build()
        .ok()
        .and_then(|c| {
            c.post(format!("http://127.0.0.1:{}/shutdown", state.port))
                .send()
                .ok()
        });

    // Poll up to 1s (20 × 50ms) for the process to exit.
    for _ in 0..20 {
        if !state::is_process_alive(state.pid) {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    // SIGTERM if still running, and only if that pid is still our daemon: a
    // reused pid could be any app of the user's.
    if state::is_process_alive(state.pid) {
        if state::pid_is_ghax_daemon(state.pid) {
            #[cfg(unix)]
            unsafe {
                libc_kill(state.pid, 15); // SIGTERM = 15
            }
        } else {
            eprintln!(
                "ghax: pid {} is no longer a ghax daemon (reused pid?); not signalling it",
                state.pid
            );
        }
    }

    clear_state(cfg);
    close_eph(cfg);
    println!("detached");
    Ok(EXIT_OK)
}

fn report_ephemeral_closed(labels: Vec<String>) {
    for l in labels {
        println!("closed ephemeral '{l}' and deleted its profile");
    }
}

/// `detach` never stops a daemon it wasn't pointed at, but saying "not
/// attached" while another directory's daemon is running is how people end up
/// with two. Name them and the exact env var that targets each.
fn print_registered_daemons_hint() {
    let live = state::registry_dir()
        .map(|dir| state::live_registered_daemons(&dir))
        .unwrap_or_default();
    if live.is_empty() {
        return;
    }
    eprintln!(
        "ghax: {} daemon(s) attached from elsewhere. To stop one:",
        live.len()
    );
    for e in &live {
        eprintln!(
            "  GHAX_STATE_FILE={} ghax detach   ({})",
            e.state_file.display(),
            e.describe()
        );
    }
}

/// `ghax restart` — mirror of `cmdRestart` in cli.ts.
/// Restart keeps an ephemeral browser (and its sign-ins): only the daemon is
/// replaced, and the new one reattaches to the same label.
pub fn cmd_restart(parsed: &Parsed, cfg: &Config) -> Result<i32> {
    // Everything that can refuse runs before the detach: a refusal after it
    // would leave the browser with no daemon.
    let has = |f: &str| parsed.flags.contains_key(f);
    let flag = |f: &str| parsed.flags.get(f).and_then(|v| v.as_str());
    let mut p = parsed.clone();
    let recorded = state::read_state(cfg);
    // The URL carries the browser's own id: after a crash or reboot another
    // session's browser can answer on the recorded port. Three tries, since
    // one slow answer is not a closed browser.
    let same_browser = recorded.as_ref().is_some_and(|st| {
        crate::browser_owner::cdp_port_of(&st.browser_url).is_some_and(|port| {
            (0..3).any(|_| probe_cdp(port).is_some_and(|ep| ep.browser_url == st.browser_url))
        })
    });
    let label = if recorded.is_some() && !same_browser {
        None
    } else {
        crate::ephemeral::label_for_state(cfg)
    };
    let was_ephemeral = label.is_some();
    if let Some(label) = label {
        if ["data-dir", "load-extension", "extension"]
            .into_iter()
            .any(has)
            || flag("browser") == Some("edge-beta")
            || flag("ephemeral").is_some_and(|l| l != label)
        {
            eprintln!(
                "this daemon drives ephemeral '{label}'; restart it without --data-dir, --load-extension, --extension, --browser edge-beta or another label"
            );
            return Ok(EXIT_NOT_ATTACHED);
        }
        crate::ephemeral::verify_binary()?;
        p.flags
            .insert("ephemeral".to_string(), serde_json::Value::String(label));
        p.flags.remove("launch");
    } else if !["port", "launch", "data-dir", "extension", "ephemeral"]
        .into_iter()
        .any(has)
    {
        let Some(st) = recorded.as_ref() else {
            eprintln!("not attached, so there is nothing to restart; run 'ghax attach'");
            return Ok(EXIT_NOT_ATTACHED);
        };
        // Go back to the same browser: a port scan could pick another one,
        // signed in to another account.
        let Some(port) = crate::browser_owner::cdp_port_of(&st.browser_url) else {
            eprintln!(
                "this daemon drives a browser over the bridge; restart it with --extension (plus --browser, if you used it)"
            );
            return Ok(EXIT_NOT_ATTACHED);
        };
        let wanted = flag("browser");
        if wanted == Some("edge-beta") && !crate::ephemeral::port_runs_beta(port) {
            eprintln!("this daemon doesn't drive Edge Beta; add --launch or --port <n>");
            return Ok(EXIT_NOT_ATTACHED);
        }
        // A different browser has to be named, and refusing after the detach
        // would leave this one with no daemon.
        if let Some(w) = wanted
            && w != "edge-beta"
            && w != st.browser_kind
        {
            eprintln!(
                "this daemon drives {}, not {w}. Say which {w}: add --port <n>, or --launch for a new one",
                st.browser_kind
            );
            return Ok(EXIT_NOT_ATTACHED);
        }
        if wanted.is_none_or(|w| w == "edge-beta" || w == st.browser_kind) {
            if !same_browser {
                eprintln!(
                    "the browser this daemon drove no longer answers on :{port}, so there is nothing to restart onto.\n  Run 'ghax detach', then 'ghax attach'."
                );
                return Ok(EXIT_NOT_ATTACHED);
            }
            p.flags.insert(
                "port".to_string(),
                serde_json::Value::String(port.to_string()),
            );
            // The port names it. Brave, Arc and Chromium look like Chrome over
            // CDP, so attach would refuse the kind it was launched as.
            if wanted != Some("edge-beta") {
                p.flags.remove("browser");
            }
        }
    }
    // A browser we already share stays shared.
    if same_browser
        && let Some(port) = recorded
            .as_ref()
            .and_then(|st| crate::browser_owner::cdp_port_of(&st.browser_url))
            .filter(|port| {
                // With --ephemeral, --port is where a new one would listen.
                was_ephemeral
                    || (!has("ephemeral")
                        && p.flags.get("port").and_then(|v| v.as_str()) == Some(&port.to_string()))
            })
        && crate::browser_owner::other_owner(cfg, port).is_some()
    {
        p.flags
            .insert("takeover".to_string(), serde_json::Value::Bool(true));
    }
    if let Some(d) = flag("data-dir")
        && crate::ephemeral::in_root(Path::new(d))
    {
        eprintln!("--data-dir {d} is inside ~/.ghax/ephemeral, where profiles are deleted");
        return Ok(EXIT_NOT_ATTACHED);
    }
    let port = flag("port").and_then(|v| v.parse::<u16>().ok());
    if (has("port") && port.is_none()) || (has("data-dir") && flag("data-dir").is_none()) {
        eprintln!("--port needs a number and --data-dir a folder, so nothing was restarted");
        return Ok(EXIT_NOT_ATTACHED);
    }
    // A running browser named by port or profile should be one attach will take.
    let dir = flag("data-dir").map(Path::new);
    if (port.is_some() || dir.is_some())
        && !["launch", "extension", "ephemeral"]
            .into_iter()
            .any(|f| p.flags.contains_key(f))
    {
        let kind = flag("browser").and_then(BrowserKind::from_str);
        let takeover = p.flags.get("takeover") == Some(&serde_json::Value::Bool(true));
        let running = match port {
            Some(port) => probe_cdp(port).into_iter().collect(),
            None if flag("browser") == Some("edge-beta") => vec![],
            None => scan_cdp_ports(PORT_BASE, PORT_RANGE),
        };
        let usable = running.iter().any(|ep| {
            kind.as_ref()
                .is_none_or(|k| &infer_kind_from_ua(&ep.version.user_agent) == k)
                && (takeover || crate::browser_owner::other_owner(cfg, ep.port).is_none())
                && ((takeover && port.is_some()) || dir.is_none_or(|d| runs_profile(ep, d)))
        });
        if !usable {
            eprintln!(
                "no running browser fits, or another ghax daemon drives it, so nothing was restarted. Add --takeover to share one that is driven, or --launch to start a new one"
            );
            return Ok(EXIT_NOT_ATTACHED);
        }
    }
    if p.flags.contains_key("launch")
        && !p.flags.contains_key("ephemeral")
        && !p.flags.contains_key("extension")
    {
        let dir = flag("data-dir").map(PathBuf::from).unwrap_or_else(|| {
            if flag("browser") == Some("edge-beta") {
                beta_profile_dir()
            } else {
                profile_dir_for(
                    &flag("browser")
                        .and_then(BrowserKind::from_str)
                        .unwrap_or(BrowserKind::Edge),
                )
            }
        });
        if crate::browser_owner::profile_lock_holder(&dir).is_some() {
            eprintln!(
                "profile {} is still open; run 'ghax restart' without --launch to go back to it",
                dir.display()
            );
            return Ok(EXIT_NOT_ATTACHED);
        }
        if let Some(port) = flag("port").and_then(|v| v.parse::<u16>().ok())
            && !crate::browser_owner::port_is_bindable(port)
        {
            eprintln!("--port {port} is in use; pick another or drop --port");
            return Ok(EXIT_NOT_ATTACHED);
        }
    }
    // The checks above catch the usual refusals early, but only attach itself
    // knows them all. Whatever it refuses, go back to the browser we were on.
    let back = recorded
        .filter(|_| same_browser && !was_ephemeral)
        .and_then(|st| {
            let port = crate::browser_owner::cdp_port_of(&st.browser_url)?;
            Some((port, st.browser_url))
        });
    // Asked before the detach: a session that claims the browser while we are
    // off it must not be overridden.
    let was_shared = back
        .as_ref()
        .is_some_and(|(port, _)| crate::browser_owner::other_owner(cfg, *port).is_some());
    detach_impl(cfg, false)?;
    let result = cmd_attach(&p, cfg);
    let Some((port, url)) = back.filter(|_| !matches!(result, Ok(EXIT_OK))) else {
        return result;
    };
    // The daemon itself can't start on this browser: a retry won't help.
    if result.is_err()
        && p.flags.get("port").and_then(|v| v.as_str()) == Some(port.to_string().as_str())
    {
        return result;
    }
    if reattach(parsed, cfg, port, &url, was_shared) {
        eprintln!("not restarted as asked; still on the browser from before (:{port})");
    } else {
        eprintln!("not restarted, and the browser from before (:{port}) could not be reattached");
    }
    if result.is_err() && p.flags.contains_key("launch") && !p.flags.contains_key("ephemeral") {
        eprintln!("if --launch had already opened a browser, it is still open");
    }
    result
}

/// Put the daemon back on the browser at `url` after a failed restart. True
/// only when the state file really points at it again.
fn reattach(parsed: &Parsed, cfg: &Config, port: u16, url: &str, was_shared: bool) -> bool {
    // A failed `--extension` attach leaves its bridge daemon running, and
    // attach would call that "already attached".
    if state::read_state(cfg).is_some() && detach_impl(cfg, false).is_err() {
        return false;
    }
    // Same browser, not just the same port; one slow answer is not a closed one.
    if !(0..3).any(|_| probe_cdp(port).is_some_and(|ep| ep.browser_url == url)) {
        return false;
    }
    let mut old = parsed.clone();
    for f in [
        "browser",
        "data-dir",
        "launch",
        "extension",
        "ephemeral",
        "json",
    ] {
        old.flags.remove(f);
    }
    old.flags.insert(
        "port".to_string(),
        serde_json::Value::String(port.to_string()),
    );
    if was_shared {
        old.flags
            .insert("takeover".to_string(), serde_json::Value::Bool(true));
    } else {
        // --takeover was meant for the browser asked for, not for this one.
        old.flags.remove("takeover");
    }
    matches!(cmd_attach(&old, cfg), Ok(EXIT_OK))
        && state::read_state(cfg).is_some_and(|st| st.browser_url == url)
}

// Reuse the kill shim from state.rs (already compiled in the same crate).
#[cfg(unix)]
unsafe fn libc_kill(pid: i32, sig: i32) -> i32 {
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    // SAFETY: plain POSIX kill(2); the caller picks pid and signal.
    unsafe { kill(pid, sig) }
}

#[cfg(not(unix))]
#[allow(dead_code)]
unsafe fn libc_kill(_pid: i32, _sig: i32) -> i32 {
    0
}

/// extension/background.js statically imports build-info.js (gitignored,
/// written by `npm run build`). A missing static import stops the MV3 service
/// worker from registering at all, so the extension sits "enabled" but never
/// dials the daemon. Write the null stub (same as
/// scripts/ensure-ext-build-info.mjs) so the next reload works, and say so.
fn ensure_build_info(dir: &std::path::Path) {
    let target = dir.join("build-info.js");
    if target.exists() {
        return;
    }
    match std::fs::write(&target, "self.GHAX_BUILD_INFO = null;\n") {
        Ok(()) => eprintln!(
            "ghax: WARNING: {} was missing, so the bridge extension could not start. \
             Wrote a stub; reload the extension in edge://extensions (or run `npm run build` for real version info).",
            target.display()
        ),
        Err(e) => eprintln!(
            "ghax: WARNING: {} is missing and could not be written ({e}). The bridge extension will not start until `npm run build` runs.",
            target.display()
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn stop_child_ends_a_process_that_ignores_sigterm() {
        let mut child = std::process::Command::new("sh")
            .args(["-c", "trap '' TERM; while :; do sleep 0.1; done"])
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_millis(200));
        stop_child(&mut child);
        assert!(matches!(child.try_wait(), Ok(Some(_))));
    }

    const TEST_WAIT: Duration = Duration::from_millis(200);

    fn test_runtime(ws: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("ghax-runtime-test-{}", getrandom::u64().unwrap()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("package.json");
        let mut pkg = serde_json::json!({"name":"ghax-daemon-runtime"});
        for (name, version) in RUNTIME_DEPS {
            pkg["dependencies"][name] = version.into();
            let module = dir.join("node_modules").join(name);
            std::fs::create_dir_all(&module).unwrap();
            let version = if name == "ws" { ws } else { version };
            std::fs::write(
                module.join("package.json"),
                format!(r#"{{"version":"{version}"}}"#),
            )
            .unwrap();
        }
        std::fs::write(path, pkg.to_string()).unwrap();
        dir
    }

    #[cfg(unix)]
    #[test]
    fn read_only_runtime_skips_install() {
        use std::os::unix::fs::PermissionsExt;
        let dir = test_runtime("8.0.0");
        let permissions = std::fs::metadata(&dir).unwrap().permissions();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        // Hold the lock if privileged access bypasses the mode bits.
        let _lock = lock_runtime(&dir, TEST_WAIT).ok();
        bootstrap_daemon_runtime(&dir, false, TEST_WAIT, |_, _| panic!("unexpected install"))
            .unwrap();
        std::fs::set_permissions(&dir, permissions).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn held_lock_skips_refresh_after_timeout() {
        let dir = test_runtime("8.0.0");
        let lock = lock_runtime(&dir, TEST_WAIT).unwrap();
        let start = Instant::now();
        bootstrap_daemon_runtime(&dir, false, TEST_WAIT, |_, _| panic!("unexpected install"))
            .unwrap();
        assert!(start.elapsed() >= TEST_WAIT);
        drop(lock);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn unlocked_file_allows_refresh_without_downgrading_ws() {
        let dir = test_runtime("8.100.0");
        bootstrap_daemon_runtime(&dir, false, TEST_WAIT, |_, _| panic!("unexpected install"))
            .unwrap();
        std::fs::write(dir.join(".ghax-runtime.lock"), b"").unwrap();
        std::fs::remove_dir_all(dir.join("node_modules/source-map")).unwrap();
        let mut attempted = false;
        bootstrap_daemon_runtime(&dir, false, TEST_WAIT, |_, retry| {
            assert!(!retry);
            let pkg: serde_json::Value =
                serde_json::from_slice(&std::fs::read(dir.join("package.json"))?)?;
            assert_eq!(pkg["dependencies"]["ws"], "8.100.0");
            attempted = true;
            Ok(())
        })
        .unwrap();
        assert!(attempted);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn missing_import_reinstalls_matching_modules_with_newer_manifest() {
        let dir = test_runtime(WS_VERSION);
        let path = dir.join("package.json");
        let original = std::fs::read_to_string(&path)
            .unwrap()
            .replace(WS_VERSION, "9.0.0");
        std::fs::write(&path, &original).unwrap();
        let error = bootstrap_daemon_runtime(&dir, true, TEST_WAIT, |_, retry| {
            assert!(retry);
            assert_eq!(std::fs::read_to_string(&path)?, original);
            anyhow::bail!("attempted repair")
        })
        .unwrap_err();
        assert_eq!(error.to_string(), "attempted repair");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn unmanaged_manifest_skips_install() {
        let dir = test_runtime("invalid");
        std::fs::write(dir.join("package.json"), r#"{"name":"ghax"}"#).unwrap();
        for retry in [false, true] {
            bootstrap_daemon_runtime(&dir, retry, TEST_WAIT, |_, _| panic!("unexpected install"))
                .unwrap();
        }
        assert!(!dir.join(".ghax-runtime.lock").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn missing_runtime_module_propagates_install_failure() {
        let dir = test_runtime("8.0.0");
        std::fs::remove_dir_all(dir.join("node_modules/ws")).unwrap();
        let error =
            bootstrap_daemon_runtime(&dir, true, TEST_WAIT, |_, _| anyhow::bail!("offline"))
                .unwrap_err();
        assert_eq!(error.to_string(), "offline");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_first_install_leaves_no_manifest() {
        let dir = test_runtime(WS_VERSION);
        let path = dir.join("package.json");
        std::fs::remove_file(&path).unwrap();
        bootstrap_daemon_runtime(&dir, true, TEST_WAIT, |_, _| {
            assert!(path.exists());
            anyhow::bail!("offline")
        })
        .unwrap_err();
        assert!(!path.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_runtime_refresh_restores_manifest() {
        let dir = test_runtime("invalid");
        let path = dir.join("package.json");
        let original = r#"{"name":"ghax-daemon-runtime","dependencies":{"ws":"8.0.0"}}"#;
        std::fs::write(&path, original).unwrap();
        let mut attempted = false;
        bootstrap_daemon_runtime(&dir, false, TEST_WAIT, |_, _| {
            attempted = true;
            let pkg: serde_json::Value = serde_json::from_slice(&std::fs::read(&path)?)?;
            for (name, version) in RUNTIME_DEPS {
                assert_eq!(pkg["dependencies"][name], version);
            }
            anyhow::bail!("offline")
        })
        .unwrap();
        assert!(attempted);
        assert_eq!(std::fs::read_to_string(path).unwrap(), original);
        drop(lock_runtime(&dir, TEST_WAIT).unwrap());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn bootstrap_versions_match_package_json() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../package.json");
        let raw = std::fs::read_to_string(path).expect("read package.json");
        let pkg: serde_json::Value = serde_json::from_str(&raw).expect("parse package.json");
        let dep = |name: &str| pkg["dependencies"][name].as_str().unwrap_or("").to_string();
        assert_eq!(
            PLAYWRIGHT_VERSION,
            dep("playwright"),
            "PLAYWRIGHT_VERSION drifted from package.json"
        );
        assert_eq!(
            SOURCE_MAP_VERSION,
            dep("source-map"),
            "SOURCE_MAP_VERSION drifted from package.json"
        );
        assert_eq!(
            WS_VERSION,
            dep("ws"),
            "WS_VERSION drifted from package.json"
        );
    }

    fn state_with_browser_url(browser_url: &str) -> DaemonState {
        DaemonState {
            pid: 1234,
            port: 9222,
            browser_url: browser_url.to_string(),
            browser_kind: String::new(),
            attached_at: String::new(),
            cwd: String::new(),
        }
    }

    #[test]
    fn bridge_port_from_state_parses_the_bridge_url() {
        let state = state_with_browser_url("bridge://127.0.0.1:9224");
        assert_eq!(bridge_port_from_state(&state), Some(9224));
    }

    #[test]
    fn bridge_port_from_state_rejects_a_non_bridge_url() {
        let state = state_with_browser_url("http://127.0.0.1:9222");
        assert_eq!(bridge_port_from_state(&state), None);
    }

    #[test]
    fn selection_failure_lists_tied_browsers_when_ambiguous() {
        let body = serde_json::json!({ "selection": {
            "state": "ambiguous", "filter": null,
            "instances": [
                { "instanceId": "aaa111", "browser": "edge", "label": "Work", "port": 9223, "connected": true, "matches": true },
                { "instanceId": "bbb222", "browser": "chrome", "label": "", "port": 9223, "connected": true, "matches": true },
            ],
        }});
        let msg = selection_failure(&body).expect("ambiguous must fail attach");
        assert!(
            msg.starts_with("BRIDGE_AMBIGUOUS: 2 browsers connected"),
            "{msg}"
        );
        assert!(msg.contains("edge · Work · aaa111 · :9223"), "{msg}");
        assert!(msg.contains("chrome · - · bbb222 · :9223"), "{msg}");
        assert!(msg.contains("ghax bridge use"), "{msg}");
    }

    #[test]
    fn selection_failure_names_what_was_seen_when_nothing_matches() {
        let body = serde_json::json!({ "selection": {
            "state": "no-candidate", "filter": "edge",
            "instances": [
                { "instanceId": "ccc333", "browser": "chrome", "label": "", "port": 9224, "connected": true, "matches": false },
            ],
        }});
        let msg = selection_failure(&body).expect("no-candidate must fail attach");
        assert!(msg.contains("matches --browser edge"), "{msg}");
        assert!(msg.contains("chrome · - · ccc333 · :9224"), "{msg}");
    }

    #[test]
    fn selection_failure_prints_the_daemon_message_for_installed_profile_verdicts() {
        let cases = [
            (
                "ambiguous",
                "BRIDGE_AMBIGUOUS",
                "BRIDGE_AMBIGUOUS: 2 installed browser profiles match 'kepptic' (edge:KEPPTIC (Profile 2), chrome:Kepptic (Profile 5)); pick one",
            ),
            (
                "no-candidate",
                "BRIDGE_NO_CANDIDATE",
                "BRIDGE_NO_CANDIDATE: installed profile edge:KEPPTIC (Profile 2) matches --browser kepptic but has not connected; unresolved peers (not bound, identity unproven): edge·abc123: profile lookup found no single profile dir holding this instance",
            ),
            (
                "no-candidate",
                "BRIDGE_PROFILES_INCOMPLETE",
                "BRIDGE_PROFILES_INCOMPLETE: can't verify 'kepptic' is unique: chrome /x/Google/Chrome: Local State unreadable (EACCES); use edge:kepptic",
            ),
        ];
        for (state, code, message) in cases {
            let body = serde_json::json!({ "selection": {
                "state": state, "code": code, "filter": "kepptic", "message": message, "instances": [],
            }});
            let msg = selection_failure(&body).expect("must fail attach");
            assert_eq!(msg, message);
            assert!(!msg.contains("(none)"), "{msg}");
        }
    }

    /// Serve `/bridge-status` bodies from `body_for(elapsed)` on a loopback
    /// port until the process ends; returns the port.
    fn serve_bridge_status(body_for: impl Fn(Duration) -> String + Send + 'static) -> u16 {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let t0 = Instant::now();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                let body = body_for(t0.elapsed());
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
            }
        });
        port
    }

    fn no_candidate_body() -> String {
        serde_json::json!({ "connected": false, "selection": {
            "state": "no-candidate", "filter": "edge",
            "instances": [{ "instanceId": "ccc333", "browser": "chrome", "label": "", "port": 9224, "connected": true, "matches": false }],
        }})
        .to_string()
    }

    #[test]
    fn extension_wait_uses_the_timeout_flag() {
        let wait = |args: &[&str]| {
            let argv: Vec<String> = args.iter().map(|s| s.to_string()).collect();
            extension_wait(&crate::args::parse(&argv))
        };
        assert_eq!(wait(&["--extension"]), Some(Duration::from_secs(60)));
        assert_eq!(
            wait(&["--extension", "--timeout", "180000"]),
            Some(Duration::from_secs(180))
        );
        assert_eq!(wait(&["--timeout", "3m"]), None);
        assert_eq!(wait(&["--timeout", "0"]), None);
        assert_eq!(wait(&["--timeout"]), None);
    }

    #[test]
    fn no_candidate_keeps_waiting_until_the_timeout_then_reports() {
        let port = serve_bridge_status(|_| no_candidate_body());
        let t0 = Instant::now();
        let err = wait_for_extension(port, 9223, Duration::from_millis(1200), false)
            .expect_err("nothing ever matches");
        assert!(
            t0.elapsed() >= Duration::from_millis(1200),
            "returned early: {:?}",
            t0.elapsed()
        );
        let msg = err.to_string();
        assert!(msg.contains("BRIDGE_NO_CANDIDATE"), "{msg}");
        assert!(msg.contains("chrome · - · ccc333"), "{msg}");
    }

    #[test]
    fn no_candidate_then_a_match_connects_before_the_timeout() {
        let port = serve_bridge_status(|elapsed| {
            if elapsed < Duration::from_millis(500) {
                no_candidate_body()
            } else {
                serde_json::json!({ "connected": true, "extensionInfo": { "agent": "edge", "version": "1.0" } })
                    .to_string()
            }
        });
        let (info, _) = wait_for_extension(port, 9223, Duration::from_secs(5), false)
            .expect("a late match must bind, not fail");
        assert_eq!(info.map(|i| i.0), Some("edge".to_string()));
    }

    #[test]
    fn ambiguous_still_fails_immediately() {
        let port = serve_bridge_status(|_| {
            serde_json::json!({ "connected": false, "selection": { "state": "ambiguous", "instances": [] } })
                .to_string()
        });
        let t0 = Instant::now();
        let err = wait_for_extension(port, 9223, Duration::from_secs(30), false).unwrap_err();
        assert!(
            t0.elapsed() < Duration::from_secs(5),
            "should not wait: {:?}",
            t0.elapsed()
        );
        assert!(err.to_string().contains("BRIDGE_AMBIGUOUS"));
    }

    #[test]
    fn selection_failure_is_none_while_settling_or_bound() {
        for state in ["idle", "settling", "bound"] {
            let body = serde_json::json!({ "selection": { "state": state } });
            assert!(selection_failure(&body).is_none(), "{state}");
        }
        // A pre-phase-1 daemon has no `selection` at all.
        assert!(selection_failure(&serde_json::json!({ "connected": false })).is_none());
    }

    #[test]
    fn launch_port_skips_the_bridge_range() {
        assert_eq!(pick_launch_port(|_| true), Some(9222));
        assert_eq!(pick_launch_port(|p| p != 9222), Some(9263));
        assert_eq!(pick_launch_port(|p| p > 9270), Some(9271));
        assert_eq!(pick_launch_port(|_| false), None);
    }

    #[test]
    fn bridge_port_from_state_rejects_an_unparseable_port() {
        let state = state_with_browser_url("bridge://host:notaport");
        assert_eq!(bridge_port_from_state(&state), None);
    }
}

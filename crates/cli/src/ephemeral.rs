//! Throwaway ("ephemeral") browsers: `ghax attach --launch --ephemeral`.
//!
//! Each instance gets its own fresh profile under `~/.ghax/ephemeral/<label>-<rand>`
//! (mode 0700). Every tab and window inside one instance shares cookies, so SSO
//! works; separate instances share nothing. `ghax detach` (or
//! `ghax ephemeral close <label>`) closes the browser and deletes the folder.
//!
//! macOS only, and only on Microsoft Edge Beta: a browser with its own bundle id
//! never receives links from other apps unless the user makes it the default,
//! so a throwaway instance can't take over link handling from the user's normal
//! Edge or Chrome. The binary is checked (bundle id + signing team) before each
//! launch.

// The Edge Beta checks only run on macOS; elsewhere --ephemeral refuses.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use anyhow::{Result, anyhow};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::state::{self, Config};

pub const EDGE_BETA_APP: &str = "/Applications/Microsoft Edge Beta.app";
pub const EDGE_BETA_BIN: &str =
    "/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta";
const EXPECTED_BUNDLE_ID: &str = "com.microsoft.edgemac.Beta";
const EXPECTED_TEAM: &str = "UBF8T346G9";
const RECORD: &str = "ghax-ephemeral.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub label: String,
    pub browser_pid: i32,
    pub cdp_port: u16,
    /// State file of the daemon that drives it; `detach` on that file closes it.
    pub state_file: PathBuf,
    /// Earlier drivers still attached when `--takeover` moved the record: if
    /// the new driver's daemon dies first, their detach must still close it.
    #[serde(default)]
    pub shared_with: Vec<PathBuf>,
    pub created: u64,
}

#[derive(Debug, Clone)]
pub struct Instance {
    pub dir: PathBuf,
    pub record: Record,
}

pub fn root() -> Result<PathBuf> {
    let home = state::home_dir().ok_or_else(|| anyhow!("cannot resolve home directory"))?;
    Ok(home.join(".ghax").join("ephemeral"))
}

/// Labels become folder names: keep them to a safe, short alphabet.
pub fn valid_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 64
        && !label.starts_with('.')
        && label
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

/// `--name`, else `GHAX_AGENT`, else `scratch-<pid>`. The fallback is unique
/// per call so an unlabelled session never inherits another one's sign-ins.
pub fn resolve_label(name: Option<&str>) -> Result<String> {
    let label = name
        .map(str::to_string)
        .or_else(|| std::env::var("GHAX_AGENT").ok().filter(|s| !s.is_empty()))
        .unwrap_or_else(|| format!("scratch-{}", std::process::id()));
    if !valid_label(&label) {
        return Err(anyhow!(
            "--ephemeral label '{label}' must be 1-64 chars of A-Z a-z 0-9 . _ - (no leading dot)"
        ));
    }
    Ok(label)
}

pub fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn rand_suffix() -> String {
    let mut buf = [0u8; 6];
    getrandom::fill(&mut buf).expect("OS CSPRNG unavailable");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// Refuse anything but a Microsoft-signed Edge Beta. The stable Edge bundle id
/// is the one that holds the user's link handling, so it is never accepted.
#[cfg(target_os = "macos")]
pub fn verify_binary() -> Result<PathBuf> {
    let bin = PathBuf::from(EDGE_BETA_BIN);
    if !bin.is_file() {
        return Err(anyhow!(
            "this needs Microsoft Edge Beta at {EDGE_BETA_APP} (not installed)"
        ));
    }
    let plist = format!("{EDGE_BETA_APP}/Contents/Info.plist");
    let out = std::process::Command::new("/usr/bin/plutil")
        .args(["-extract", "CFBundleIdentifier", "raw", "-o", "-", &plist])
        .output()
        .map_err(|e| anyhow!("cannot read {plist}: {e}"))?;
    let bundle_id = String::from_utf8_lossy(&out.stdout).trim().to_string();
    check_bundle_id(&bundle_id)?;
    let out = std::process::Command::new("/usr/bin/codesign")
        .args(["-dv", "--verbose=2", EDGE_BETA_APP])
        .output()
        .map_err(|e| anyhow!("codesign failed: {e}"))?;
    let info = String::from_utf8_lossy(&out.stderr);
    let team = info
        .lines()
        .find_map(|l| l.strip_prefix("TeamIdentifier="))
        .unwrap_or("")
        .trim();
    if !out.status.success() || team != EXPECTED_TEAM {
        return Err(anyhow!(
            "refusing Edge Beta: {EDGE_BETA_APP} is signed by team '{team}', expected {EXPECTED_TEAM}"
        ));
    }
    // Apple-anchored Developer ID chain with Microsoft's team in the leaf:
    // a self-signed cert that merely claims the team id fails here.
    let req = format!(
        "=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"{EXPECTED_TEAM}\" and identifier \"{EXPECTED_BUNDLE_ID}\""
    );
    let ok = std::process::Command::new("/usr/bin/codesign")
        .args(["--verify", "--strict", "-R", &req, EDGE_BETA_APP])
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if !ok {
        return Err(anyhow!(
            "refusing Edge Beta: {EDGE_BETA_APP} fails codesign --verify"
        ));
    }
    check_arch(&bin, host_cpu())?;
    Ok(bin)
}

const CPU_X86_64: u32 = 0x0100_0007;
const CPU_ARM64: u32 = 0x0100_000c;

/// The Mac's real CPU. Asks sysctl because an Intel ghax under Rosetta would
/// report x86_64 for itself; the key is missing on Intel Macs.
#[cfg(target_os = "macos")]
fn host_cpu() -> u32 {
    let arm = std::process::Command::new("/usr/sbin/sysctl")
        .args(["-n", "hw.optional.arm64"])
        .output()
        .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).trim() == "1");
    if arm { CPU_ARM64 } else { CPU_X86_64 }
}

/// CPU types in a Mach-O header (thin 64-bit, or universal). Read here rather
/// than with `lipo`, which needs the Xcode command line tools.
fn macho_cpus(head: &[u8]) -> Vec<u32> {
    let be = |at: usize| {
        head.get(at..at + 4)
            .map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    };
    // fat_arch is 20 bytes, fat_arch_64 is 32; cputype comes first in both.
    let entry = match be(0) {
        Some(0xcafe_babe) => 20,
        Some(0xcafe_babf) => 32,
        // Thin 64-bit little-endian: the cputype follows the magic.
        Some(0xcffa_edfe) => return be(4).map(u32::swap_bytes).into_iter().collect(),
        _ => return vec![],
    };
    let count = be(4).unwrap_or(0).min(16) as usize;
    (0..count).filter_map(|i| be(8 + i * entry)).collect()
}

/// macOS refuses to open an Intel-only Edge Beta on Apple silicon, while a
/// direct launch runs it under Rosetta: say so instead of half-working.
fn check_arch(bin: &Path, host: u32) -> Result<()> {
    use std::io::Read;
    let mut head = Vec::new();
    std::fs::File::open(bin)
        .and_then(|f| f.take(1024).read_to_end(&mut head))
        .map_err(|e| anyhow!("cannot read {}: {e}", bin.display()))?;
    if macho_cpus(&head).contains(&host) {
        return Ok(());
    }
    let need = if host == CPU_ARM64 {
        "Apple silicon"
    } else {
        "Intel"
    };
    Err(anyhow!(
        "refusing Edge Beta: {EDGE_BETA_APP} has no {need} build for this Mac. Install Microsoft's universal Edge Beta"
    ))
}

#[cfg(not(target_os = "macos"))]
pub fn verify_binary() -> Result<PathBuf> {
    Err(anyhow!(
        "--ephemeral and --browser edge-beta are macOS only for now"
    ))
}

fn check_bundle_id(id: &str) -> Result<()> {
    if id == "com.microsoft.edgemac" {
        return Err(anyhow!(
            "refusing Edge Beta: {EDGE_BETA_APP} has the stable Edge bundle id"
        ));
    }
    if id != EXPECTED_BUNDLE_ID {
        return Err(anyhow!(
            "refusing Edge Beta: bundle id '{id}', expected {EXPECTED_BUNDLE_ID}"
        ));
    }
    Ok(())
}

/// New empty profile folder, 0700, under the ephemeral root.
pub fn create_dir(label: &str) -> Result<PathBuf> {
    let root = root()?;
    std::fs::create_dir_all(&root)?;
    check_root(&root)?;
    set_mode_700(&root)?;
    let dir = root.join(format!("{label}-{}", rand_suffix()));
    std::fs::create_dir(&dir).map_err(|e| anyhow!("cannot create {}: {e}", dir.display()))?;
    set_mode_700(&dir)?;
    Ok(dir)
}

#[cfg(unix)]
fn set_mode_700(p: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o700))?;
    Ok(())
}
#[cfg(not(unix))]
fn set_mode_700(_p: &Path) -> Result<()> {
    Ok(())
}

pub fn write_record(dir: &Path, rec: &Record) -> Result<()> {
    std::fs::write(dir.join(RECORD), serde_json::to_vec_pretty(rec)?)?;
    Ok(())
}

/// Point the record at the daemon that now drives this instance.
pub fn adopt(dir: &Path, cfg: &Config) {
    if let Some(mut rec) = read_record(dir)
        && rec.state_file != cfg.state_file
    {
        let previous = std::mem::replace(&mut rec.state_file, cfg.state_file.clone());
        rec.shared_with.retain(|s| !same_path(s, &cfg.state_file));
        if crate::browser_owner::other_owners(cfg, rec.cdp_port)
            .iter()
            .any(|o| same_path(&o.state_file, &previous))
        {
            rec.shared_with.push(previous);
        }
        let _ = write_record(dir, &rec);
    }
}

fn same_path(a: &Path, b: &Path) -> bool {
    crate::browser_owner::normalize(a) == crate::browser_owner::normalize(b)
}

fn read_record(dir: &Path) -> Option<Record> {
    serde_json::from_slice(&std::fs::read(dir.join(RECORD)).ok()?).ok()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Proc {
    Runs,
    Gone,
    /// `ps` could not answer: never treated as gone (no deletion on doubt).
    Unknown,
}

/// Does `pid` run a browser on exactly this profile?
fn pid_runs_profile(pid: i32, dir: &Path) -> Proc {
    if pid <= 0 || !state::is_process_alive(pid) {
        return Proc::Gone;
    }
    let Ok(out) = std::process::Command::new("/bin/ps")
        .args(["-ww", "-o", "command=", "-p", &pid.to_string()])
        .output()
    else {
        return Proc::Unknown;
    };
    if !out.status.success() {
        // ps exits 1 when the pid vanished between the two checks.
        return if state::is_process_alive(pid) {
            Proc::Unknown
        } else {
            Proc::Gone
        };
    }
    let cmd = String::from_utf8_lossy(&out.stdout);
    match crate::browser_owner::parse_user_data_dir(&cmd) {
        Some(have)
            if crate::browser_owner::normalize(&have) == crate::browser_owner::normalize(dir) =>
        {
            Proc::Runs
        }
        // A live pid on another profile (reused pid): ours is gone.
        _ => Proc::Gone,
    }
}

/// Strict: true only when the listener on `port` provably runs this profile.
pub fn port_serves_dir(port: u16, dir: &Path) -> bool {
    matches!(
        crate::browser_owner::user_data_dir_for_port(port),
        Some(Some(have)) if crate::browser_owner::normalize(&have) == crate::browser_owner::normalize(dir)
    )
}

/// Strict: true only when the listener on `port` provably is Edge Beta. Over
/// CDP it is indistinguishable from stable Edge.
pub fn port_runs_beta(port: u16) -> bool {
    crate::browser_owner::command_for_port(port).is_some_and(|c| {
        c.trim_end() == EDGE_BETA_BIN || c.starts_with(&format!("{EDGE_BETA_BIN} "))
    })
}

/// Is `p` (existing or not) inside the folder whose contents get swept?
pub fn in_root(p: &Path) -> bool {
    root().is_ok_and(|r| path_is_under(p, &r))
}

fn path_is_under(p: &Path, root: &Path) -> bool {
    let resolve = |p: &Path| {
        let p = std::path::absolute(crate::browser_owner::normalize(p)).unwrap_or_default();
        // Resolve symlinks through the part that exists, keep the rest.
        p.ancestors()
            .find_map(|a| {
                let real = std::fs::canonicalize(a).ok()?;
                Some(real.join(p.strip_prefix(a).ok()?))
            })
            .unwrap_or(p.clone())
    };
    resolve(p).starts_with(resolve(root))
}

/// Undo a launch that failed part-way: stop any browser on this profile
/// (pid from its SingletonLock, re-verified), then delete the folder.
pub fn discard(dir: &Path) {
    for _ in 0..10 {
        if let Some(pid) = crate::browser_owner::profile_lock_holder(dir) {
            if let Err(e) = stop(pid, dir) {
                // Keep the folder: deleting it under a live browser hides it.
                eprintln!("ghax: {e}; kept {}", dir.display());
                return;
            }
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    if let Err(e) = remove_with_retry(dir) {
        eprintln!("ghax: could not remove {}: {e}", dir.display());
    }
}

/// Label of the instance this state file's daemon is connected to, if any.
/// Matched on the CDP port: a record can outlive its daemon, so its state file
/// alone doesn't prove what the current daemon drives.
pub fn driven_label(st: &state::DaemonState) -> Option<String> {
    let port = crate::browser_owner::cdp_port_of(&st.browser_url)?;
    sweep_and_list()
        .into_iter()
        .find(|i| i.record.cdp_port == port)
        .map(|i| i.record.label)
}

/// Label `restart` should go back to: what the daemon drives, or, once it has
/// exited, the newest instance it left open.
pub fn label_for_state(cfg: &Config) -> Option<String> {
    if let Some(st) = state::read_state(cfg) {
        return driven_label(&st);
    }
    let want = crate::browser_owner::normalize(&cfg.state_file);
    sweep_and_list()
        .into_iter()
        .rfind(|i| crate::browser_owner::normalize(&i.record.state_file) == want)
        .map(|i| i.record.label)
}

/// The root must be a real directory owned by us, not a symlink elsewhere.
fn check_root(root: &Path) -> Result<()> {
    let meta = std::fs::symlink_metadata(root)?;
    if !meta.is_dir() {
        return Err(anyhow!(
            "{} is not a plain directory (symlink?); refusing to use it",
            root.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let uid = std::fs::metadata(state::home_dir().unwrap_or_default())
            .map(|m| m.uid())
            .unwrap_or(u32::MAX);
        if meta.uid() != uid {
            return Err(anyhow!("{} is not owned by you; refusing", root.display()));
        }
    }
    Ok(())
}

/// A folder is only ever deleted if it is a real directory directly under the
/// ephemeral root (never a symlink, never anything else).
fn safe_remove(dir: &Path) -> Result<()> {
    let root = root()?;
    check_root(&root)?;
    let meta = std::fs::symlink_metadata(dir)?;
    if !meta.is_dir() || dir.parent() != Some(root.as_path()) {
        return Err(anyhow!(
            "not removing {}: outside {}",
            dir.display(),
            root.display()
        ));
    }
    std::fs::remove_dir_all(dir)?;
    Ok(())
}

/// Live instances; removes folders whose browser is gone. A folder with no
/// record is a launch in progress unless it is over 10 minutes old.
pub fn sweep_and_list() -> Vec<Instance> {
    let Ok(root) = root() else { return vec![] };
    if let Err(e) = check_root(&root) {
        if root.exists() || std::fs::symlink_metadata(&root).is_ok() {
            eprintln!("ghax: {e}");
        }
        return vec![];
    }
    let Ok(rd) = std::fs::read_dir(&root) else {
        return vec![];
    };
    let mut live = Vec::new();
    for e in rd.flatten() {
        let dir = e.path();
        let Ok(meta) = std::fs::symlink_metadata(&dir) else {
            continue;
        };
        if !meta.is_dir() {
            continue;
        }
        match read_record(&dir) {
            Some(rec) => match pid_runs_profile(rec.browser_pid, &dir) {
                Proc::Runs => live.push(Instance { dir, record: rec }),
                Proc::Gone => {
                    let _ = safe_remove(&dir);
                }
                Proc::Unknown => {}
            },
            None => {
                let old = meta
                    .modified()
                    .ok()
                    .and_then(|m| m.elapsed().ok())
                    .is_some_and(|age| age > Duration::from_secs(600));
                // A late-starting browser holds the profile lock: stop it first.
                if old {
                    discard(&dir);
                }
            }
        }
    }
    live.sort_by_key(|i| i.record.created);
    live
}

pub fn find_live(label: &str) -> Option<Instance> {
    sweep_and_list()
        .into_iter()
        .find(|i| i.record.label == label)
}

/// Stop the browser (only if its pid still runs this profile) and delete the folder.
pub fn close(inst: &Instance) -> Result<()> {
    stop(inst.record.browser_pid, &inst.dir)?;
    remove_with_retry(&inst.dir)
}

/// SIGTERM, then SIGKILL, re-verifying before each signal that the pid still
/// runs this profile. Errors (and deletes nothing) if that can't be told.
fn stop(pid: i32, dir: &Path) -> Result<()> {
    let check = |pid| match pid_runs_profile(pid, dir) {
        Proc::Unknown => Err(anyhow!(
            "cannot tell whether pid {pid} still runs {}; left it alone",
            dir.display()
        )),
        p => Ok(p == Proc::Runs),
    };
    if check(pid)? {
        signal(pid, 15);
        for _ in 0..50 {
            if !check(pid)? {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        if check(pid)? {
            signal(pid, 9);
            std::thread::sleep(Duration::from_millis(300));
        }
    }
    Ok(())
}

fn remove_with_retry(dir: &Path) -> Result<()> {
    // Helper processes may hold files a moment longer; retry briefly.
    let mut last = None;
    for _ in 0..20 {
        if std::fs::symlink_metadata(dir).is_err() {
            return Ok(());
        }
        match safe_remove(dir) {
            Ok(()) => return Ok(()),
            Err(e) => last = Some(e),
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Err(last.unwrap_or_else(|| anyhow!("could not remove {}", dir.display())))
}

/// Close every instance driven by this state file (called by `ghax detach`),
/// including ones whose daemon already exited. One that another live daemon
/// drives now is left open.
pub fn close_for_state(cfg: &Config) -> Vec<String> {
    let mut closed = Vec::new();
    for inst in sweep_and_list() {
        if same_path(&inst.record.state_file, &cfg.state_file)
            || inst
                .record
                .shared_with
                .iter()
                .any(|s| same_path(s, &cfg.state_file))
        {
            if let Some(owner) = crate::browser_owner::other_owner(cfg, inst.record.cdp_port) {
                eprintln!(
                    "ghax: ephemeral '{0}' left open: {1} drives it now. 'ghax ephemeral close {0}' closes it.",
                    inst.record.label,
                    owner.describe()
                );
                // Hand it over, or no later detach would ever close it.
                // The current driver stays on record, so three sharers can
                // leave in any order.
                let mut rec = inst.record.clone();
                rec.shared_with.retain(|s| !same_path(s, &cfg.state_file));
                if same_path(&rec.state_file, &cfg.state_file) {
                    rec.shared_with.retain(|s| !same_path(s, &owner.state_file));
                    rec.state_file = owner.state_file;
                }
                let _ = write_record(&inst.dir, &rec);
                continue;
            }
            match close(&inst) {
                Ok(()) => closed.push(inst.record.label.clone()),
                Err(e) => eprintln!("ghax: ephemeral '{}': {e}", inst.record.label),
            }
        }
    }
    closed
}

#[cfg(unix)]
fn signal(pid: i32, sig: i32) {
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    // SAFETY: plain POSIX kill on a pid verified above to run our profile.
    unsafe {
        kill(pid, sig);
    }
}
#[cfg(not(unix))]
fn signal(_pid: i32, _sig: i32) {}

/// `ghax ephemeral list | close <label>`
pub fn cmd_ephemeral(rest: &[String]) -> Result<i32> {
    let json = rest.iter().any(|a| a == "--json");
    let pos: Vec<&String> = rest.iter().filter(|a| !a.starts_with("--")).collect();
    match pos.first().map(|s| s.as_str()) {
        None | Some("list") => {
            let live = sweep_and_list();
            if json {
                let v: Vec<_> = live
                    .iter()
                    .map(|i| {
                        serde_json::json!({
                            "label": i.record.label,
                            "dir": i.dir,
                            "browserPid": i.record.browser_pid,
                            "cdpPort": i.record.cdp_port,
                            "stateFile": i.record.state_file,
                        })
                    })
                    .collect();
                println!("{}", serde_json::Value::Array(v));
            } else if live.is_empty() {
                println!("no ephemeral browsers open");
            } else {
                for i in &live {
                    println!(
                        "{}  cdp :{}  pid {}  {}",
                        i.record.label,
                        i.record.cdp_port,
                        i.record.browser_pid,
                        i.dir.display()
                    );
                }
            }
            Ok(0)
        }
        Some("close") => {
            let Some(label) = pos.get(1) else {
                eprintln!("usage: ghax ephemeral close <label>");
                return Ok(2);
            };
            let matches: Vec<Instance> = sweep_and_list()
                .into_iter()
                .filter(|i| &i.record.label == *label)
                .collect();
            if matches.is_empty() {
                eprintln!("no ephemeral browser labelled '{label}'");
                return Ok(2);
            }
            for inst in &matches {
                close(inst)?;
                // Its daemon has nothing left to drive; stop it if that state
                // file still points at this browser.
                stop_daemon_for(inst);
                println!("closed {}", inst.record.label);
            }
            Ok(0)
        }
        Some(other) => {
            eprintln!("unknown 'ghax ephemeral {other}': use list | close <label>");
            Ok(2)
        }
    }
}

fn stop_daemon_for(inst: &Instance) {
    let cfg = Config {
        project_dir: PathBuf::new(),
        state_dir: inst
            .record
            .state_file
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_default(),
        state_file: inst.record.state_file.clone(),
    };
    if let Some(st) = state::read_state(&cfg)
        && crate::browser_owner::cdp_port_of(&st.browser_url) == Some(inst.record.cdp_port)
    {
        // Not `cmd_detach`: that closes every label left on this state file.
        let _ = crate::attach::detach_impl(&cfg, false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels() {
        assert!(valid_label("ACME01-review"));
        assert!(valid_label("a.b_c"));
        assert!(!valid_label(""));
        assert!(!valid_label(".hidden"));
        assert!(!valid_label("../x"));
        assert!(!valid_label("a/b"));
        assert!(!valid_label("a b"));
        assert!(!valid_label(&"x".repeat(65)));
    }

    #[test]
    fn bundle_ids() {
        assert!(check_bundle_id("com.microsoft.edgemac.Beta").is_ok());
        assert!(check_bundle_id("com.microsoft.edgemac").is_err());
        assert!(check_bundle_id("com.google.Chrome").is_err());
        assert!(check_bundle_id("").is_err());
    }

    #[test]
    fn paths_under_the_swept_root() {
        let base = std::env::temp_dir().join(format!("ghax-under-{}", rand_suffix()));
        let root = base.join("ephemeral");
        std::fs::create_dir_all(&root).unwrap();
        assert!(path_is_under(&root.join("new"), &root));
        assert!(path_is_under(&root, &root));
        assert!(!path_is_under(&base.join("kept"), &root));
        assert!(!path_is_under(&base.join("ephemeral-kept"), &root));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn arch_check_wants_a_native_slice() {
        let be = |w: &[u32]| w.iter().flat_map(|v| v.to_be_bytes()).collect::<Vec<u8>>();
        let universal = be(&[
            0xcafe_babe,
            2,
            CPU_X86_64,
            3,
            0x4000,
            9,
            14,
            CPU_ARM64,
            0,
            0x14000,
            9,
            14,
        ]);
        assert_eq!(macho_cpus(&universal), vec![CPU_X86_64, CPU_ARM64]);
        let mut thin = vec![0xcf, 0xfa, 0xed, 0xfe];
        thin.extend(CPU_X86_64.to_le_bytes());
        assert_eq!(macho_cpus(&thin), vec![CPU_X86_64]);
        assert!(macho_cpus(b"#!/bin/sh\n").is_empty());
        assert!(macho_cpus(&[0xca, 0xfe]).is_empty());

        let f = std::env::temp_dir().join(format!("ghax-arch-{}", rand_suffix()));
        std::fs::write(&f, &thin).unwrap();
        assert!(check_arch(&f, CPU_X86_64).is_ok());
        assert!(check_arch(&f, CPU_ARM64).is_err());
        let _ = std::fs::remove_file(&f);
    }

    #[cfg(unix)]
    #[test]
    fn root_must_not_be_a_symlink() {
        let base = std::env::temp_dir().join(format!("ghax-eph-test-{}", rand_suffix()));
        let real = base.join("real");
        std::fs::create_dir_all(&real).unwrap();
        let link = base.join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert!(check_root(&link).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn unlabelled_default_is_unique_per_process() {
        // SAFETY-free: only reads env; GHAX_AGENT may be set by the harness.
        if std::env::var("GHAX_AGENT").is_err() {
            let l = resolve_label(None).unwrap();
            assert!(l.starts_with("scratch-") && l != "scratch");
        }
        assert_eq!(resolve_label(Some("ACME01")).unwrap(), "ACME01");
        assert!(resolve_label(Some("../x")).is_err());
    }

    #[test]
    fn suffix_is_random_hex() {
        let a = rand_suffix();
        assert_eq!(a.len(), 12);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, rand_suffix());
    }
}

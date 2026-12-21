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

/// `--name`, else `GHAX_AGENT`, else `scratch`.
pub fn resolve_label(name: Option<&str>) -> Result<String> {
    let label = name
        .map(str::to_string)
        .or_else(|| std::env::var("GHAX_AGENT").ok().filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "scratch".to_string());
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
            "--ephemeral needs Microsoft Edge Beta at {EDGE_BETA_APP} (not installed)"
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
            "refusing --ephemeral: {EDGE_BETA_APP} is signed by team '{team}', expected {EXPECTED_TEAM}"
        ));
    }
    let ok = std::process::Command::new("/usr/bin/codesign")
        .args(["--verify", "--strict", EDGE_BETA_APP])
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if !ok {
        return Err(anyhow!(
            "refusing --ephemeral: {EDGE_BETA_APP} fails codesign --verify"
        ));
    }
    Ok(bin)
}

#[cfg(not(target_os = "macos"))]
pub fn verify_binary() -> Result<PathBuf> {
    Err(anyhow!("--ephemeral is macOS only for now (Edge Beta)"))
}

fn check_bundle_id(id: &str) -> Result<()> {
    if id == "com.microsoft.edgemac" {
        return Err(anyhow!(
            "refusing --ephemeral: {EDGE_BETA_APP} has the stable Edge bundle id"
        ));
    }
    if id != EXPECTED_BUNDLE_ID {
        return Err(anyhow!(
            "refusing --ephemeral: bundle id '{id}', expected {EXPECTED_BUNDLE_ID}"
        ));
    }
    Ok(())
}

/// New empty profile folder, 0700, under the ephemeral root.
pub fn create_dir(label: &str) -> Result<PathBuf> {
    let root = root()?;
    std::fs::create_dir_all(&root)?;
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
pub fn adopt(dir: &Path, state_file: &Path) {
    if let Some(mut rec) = read_record(dir)
        && rec.state_file != state_file
    {
        rec.state_file = state_file.to_path_buf();
        let _ = write_record(dir, &rec);
    }
}

fn read_record(dir: &Path) -> Option<Record> {
    serde_json::from_slice(&std::fs::read(dir.join(RECORD)).ok()?).ok()
}

/// True when `pid` is alive and its command line names exactly this profile.
fn pid_runs_profile(pid: i32, dir: &Path) -> bool {
    if pid <= 0 || !state::is_process_alive(pid) {
        return false;
    }
    let Ok(out) = std::process::Command::new("ps")
        .args(["-ww", "-o", "command=", "-p", &pid.to_string()])
        .output()
    else {
        return false;
    };
    let cmd = String::from_utf8_lossy(&out.stdout);
    match crate::browser_owner::parse_user_data_dir(&cmd) {
        Some(have) => {
            crate::browser_owner::normalize(&have) == crate::browser_owner::normalize(dir)
        }
        None => false,
    }
}

/// A folder is only ever deleted if it is a real directory directly under the
/// ephemeral root (never a symlink, never anything else).
fn safe_remove(dir: &Path) -> Result<()> {
    let root = root()?;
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
            Some(rec) if pid_runs_profile(rec.browser_pid, &dir) => {
                live.push(Instance { dir, record: rec })
            }
            Some(_) => {
                let _ = safe_remove(&dir);
            }
            None => {
                let old = meta
                    .modified()
                    .ok()
                    .and_then(|m| m.elapsed().ok())
                    .is_some_and(|age| age > Duration::from_secs(600));
                if old {
                    let _ = safe_remove(&dir);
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
    let pid = inst.record.browser_pid;
    if pid_runs_profile(pid, &inst.dir) {
        signal(pid, 15);
        for _ in 0..50 {
            if !pid_runs_profile(pid, &inst.dir) {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        if pid_runs_profile(pid, &inst.dir) {
            signal(pid, 9);
            std::thread::sleep(Duration::from_millis(300));
        }
    }
    // Helper processes may hold files a moment longer; retry briefly.
    let mut last = None;
    for _ in 0..20 {
        match safe_remove(&inst.dir) {
            Ok(()) => return Ok(()),
            Err(e) => last = Some(e),
        }
        if !inst.dir.exists() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Err(last.unwrap_or_else(|| anyhow!("could not remove {}", inst.dir.display())))
}

/// Close every instance driven by this state file (called by `ghax detach`).
pub fn close_for_state(cfg: &Config) -> Vec<String> {
    let want = crate::browser_owner::normalize(&cfg.state_file);
    let mut closed = Vec::new();
    for inst in sweep_and_list() {
        if crate::browser_owner::normalize(&inst.record.state_file) == want {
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
    if let Some(st) = state::read_state(&cfg) {
        let ours = st
            .browser_url
            .contains(&format!(":{}/", inst.record.cdp_port));
        if ours {
            let _ = crate::attach::cmd_detach(&cfg);
        }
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
    fn suffix_is_random_hex() {
        let a = rand_suffix();
        assert_eq!(a.len(), 12);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, rand_suffix());
    }
}

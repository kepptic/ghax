//! `ghax bridge control [--active | --tab-id <n> | --stop]` — (re)point the
//! MV3 bridge extension at a tab mid-session, without the popup.
//!
//! Only meaningful when the daemon is running in bridge mode
//! (`ghax attach --extension`). The daemon's `bridge.control` RPC handler
//! (src/daemon.ts) forwards the request to the extension over the control
//! channel and returns its `control-ack`. See extension/background.js for
//! the wire protocol.

use anyhow::Result;
use serde_json::{Value, json};

use crate::args::{self, Parsed};
use crate::dispatch::{EXIT_OK, EXIT_USAGE};
use crate::output;
use crate::rpc;
use crate::state::{self, Config};

const USAGE: &str = "Usage: ghax bridge <control|instances|profiles|use|reload|stats> [...]\n  \
control [--active | --tab-id <#n|id> | --stop]   point the bridge at a tab\n  \
instances                                    list connected browsers (bound + parked)\n  \
profiles [--ext-path <dir>] [--json]        profiles with the extension installed (no window needed)\n  \
use <instance-id|browser|label>              bind a different browser\n  \
reload [--timeout <ms>] [--force]            reload the bridge extension (no click in edge://extensions)\n  \
stats [--reset]                              relayed CDP calls per method since attach or last --reset";

/// Exit code for `bridge reload` refusing to proceed because another agent's
/// tab is at stake. Shares the numeric value of EXIT_NOT_ATTACHED (both are
/// "you need to do something before this can proceed"), not its identifier —
/// see the CLAUDE.md multi-agent rule this enforces.
const EXIT_RELOAD_NEEDS_FORCE: i32 = 2;

pub fn cmd_bridge(cfg: &Config, rest: &[String]) -> Result<i32> {
    let Some(sub) = rest.first() else {
        eprintln!("{USAGE}");
        return Ok(EXIT_USAGE);
    };
    match sub.as_str() {
        "control" => cmd_bridge_control(cfg, &args::parse(&rest[1..])),
        "instances" => cmd_bridge_instances(cfg, &args::parse(&rest[1..])),
        "profiles" => crate::profiles::cmd_bridge_profiles(&args::parse(&rest[1..])),
        "use" => cmd_bridge_use(cfg, &args::parse(&rest[1..])),
        "reload" => cmd_bridge_reload(cfg, &args::parse(&rest[1..])),
        "stats" => cmd_bridge_stats(cfg, &args::parse(&rest[1..])),
        other => {
            eprintln!("Unknown bridge subcommand: {other}\n\n{USAGE}");
            Ok(EXIT_USAGE)
        }
    }
}

/// Render the instance inventory. This is the command that makes a
/// two-browsers-fighting situation obvious instead of silent.
fn cmd_bridge_instances(cfg: &Config, parsed: &Parsed) -> Result<i32> {
    let port = state::require_daemon(cfg)?;
    let data = rpc::call(port, "bridge.instances", Value::Array(vec![]), json!({}))?;
    if parsed.json() {
        output::print(&data, true);
        return Ok(EXIT_OK);
    }

    let state = data
        .get("state")
        .and_then(|v| v.as_str())
        .unwrap_or("UNKNOWN");
    println!("session  {state}");
    let empty = vec![];
    let instances = data
        .get("instances")
        .and_then(|v| v.as_array())
        .unwrap_or(&empty);
    if instances.is_empty() {
        println!("(no extension has connected yet)");
        return Ok(EXIT_OK);
    }
    for inst in instances {
        let role = inst.get("role").and_then(|v| v.as_str()).unwrap_or("?");
        // `active` (daemon >= multi-bind) marks the one browser verbs act on;
        // older daemons only report role, where bound means active.
        let is_active = inst
            .get("active")
            .and_then(|v| v.as_bool())
            .unwrap_or(role == "bound");
        let marker = if is_active {
            "*"
        } else if role == "bound" {
            "+"
        } else {
            " "
        };
        let browser = inst
            .get("browser")
            .and_then(|v| v.as_str())
            .unwrap_or("browser");
        let id = inst
            .get("instanceId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let short: String = id.chars().take(6).collect();
        let label = inst.get("label").and_then(|v| v.as_str()).unwrap_or("");
        let connected = inst
            .get("connected")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let tab = inst
            .get("controlledTabId")
            .and_then(|v| v.as_i64())
            .map(|t| format!("tab {t}"))
            .unwrap_or_else(|| "no tab".into());
        let hellos = inst.get("helloCount").and_then(|v| v.as_i64()).unwrap_or(0);
        let replaced = inst
            .get("replacedCount")
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        // 'native' | 'scan'; absent from pre-v0.21 extensions.
        let via = inst
            .get("transport")
            .and_then(|v| v.as_str())
            .filter(|t| !t.is_empty())
            .map(|t| format!("  via {t}"))
            .unwrap_or_default();
        let label_part = if label.is_empty() {
            String::new()
        } else {
            format!(" \"{label}\"")
        };
        println!(
            "{marker} {role:<6} {browser}·{short}{label_part}  {tab}  {}{via}  hello×{hellos}{}",
            if connected { "connected" } else { "offline" },
            if replaced > 0 {
                format!(" replaced×{replaced}")
            } else {
                String::new()
            },
        );
    }
    if data.get("livelockSuspected").and_then(|v| v.as_bool()) == Some(true) {
        eprintln!();
        eprintln!("WARNING: bridge ownership has been flapping.");
        eprintln!("         A pre-identity ghax bridge extension is probably still installed in");
        eprintln!("         another profile. Reload the extension in edge://extensions in EVERY");
        eprintln!("         profile, or disable the ones you don't drive.");
    }
    Ok(EXIT_OK)
}

fn cmd_bridge_use(cfg: &Config, parsed: &Parsed) -> Result<i32> {
    let Some(selector) = parsed.positional.first() else {
        eprintln!("Usage: ghax bridge use <instance-id|browser|label>");
        return Ok(EXIT_USAGE);
    };
    let port = state::require_daemon(cfg)?;
    let data = rpc::call(
        port,
        "bridge.use",
        Value::Array(vec![Value::String(selector.clone())]),
        json!({}),
    )?;
    if parsed.json() {
        output::print(&data, true);
    } else {
        let browser = data
            .get("browser")
            .and_then(|v| v.as_str())
            .unwrap_or("browser");
        let id = data
            .get("instanceId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let short: String = id.chars().take(6).collect();
        println!("bound → {browser}·{short}");
    }
    Ok(EXIT_OK)
}

fn cmd_bridge_control(cfg: &Config, parsed: &Parsed) -> Result<i32> {
    let stop = matches!(parsed.flags.get("stop"), Some(Value::Bool(true)));
    // `#n`, a full `<alias>:<n>` id, or a bare chrome tab id. The daemon
    // resolves it exactly like `ghax tab` and refuses anything ambiguous.
    let tab_id: Option<String> = parsed
        .flags
        .get("tab-id")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    // Mode precedence: --stop, then --tab-id, then --active. With no target
    // flag we default to --active (the common "drive my current tab" case).
    let opts = if stop {
        json!({ "mode": "stop" })
    } else if let Some(id) = tab_id {
        json!({ "mode": "tab", "tabId": id })
    } else {
        json!({ "mode": "active" })
    };

    let port = state::require_daemon(cfg)?;
    let data = rpc::call(port, "bridge.control", Value::Array(vec![]), opts)?;
    output::print(&data, parsed.json());
    Ok(EXIT_OK)
}

/// `ghax bridge reload` — ask the connected extension to reload itself, so a
/// fresh `git pull` + `npm run build` takes effect with no click in
/// edge://extensions. See src/daemon.ts (`bridge.reload`) for the wait/ack
/// mechanics; this is the CLI-side multi-agent guard plus reporting.
fn cmd_bridge_reload(cfg: &Config, parsed: &Parsed) -> Result<i32> {
    let force = matches!(parsed.flags.get("force"), Some(Value::Bool(true)));
    let timeout_ms: u64 = parsed
        .flags
        .get("timeout")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse().ok())
        .unwrap_or(30_000);

    let port = state::require_daemon(cfg)?;

    // Own bridge port, so "controlledBy me" can be told from "controlledBy
    // some other agent's daemon" below. Also confirms bridge mode + a
    // connected extension up front, with the same error the daemon would
    // give anyway — surfaced before we've warned the user about anything.
    let instances = rpc::call(port, "bridge.instances", Value::Array(vec![]), json!({}))?;
    let own_port = instances.get("port").and_then(|v| v.as_u64());

    // Multi-agent guard (CLAUDE.md "Conduit" / ghax multi-agent rule): a
    // reload drops EVERY agent's chrome.debugger attachment on this browser —
    // the whole MV3 service worker dies, not just this daemon's connection to
    // it — so warn (and require --force) whenever another agent currently has
    // a tab claimed.
    // Only the bound browser's tabs: `tabs` lists every connected browser,
    // and reloading this one's extension leaves the others' agents alone.
    let tabs_opts = match instances.get("boundInstanceId").and_then(|v| v.as_str()) {
        Some(id) => json!({ "browser": id }),
        None => json!({}),
    };
    let tabs = rpc::call(port, "tabs", Value::Array(vec![]), tabs_opts)?;
    let other_agent_tabs = tabs
        .as_array()
        .map(|arr| count_other_agent_tabs(arr, own_port))
        .unwrap_or(0);
    if other_agent_tabs > 0 && !force {
        eprintln!(
            "warning: {other_agent_tabs} tab(s) are controlled by another ghax agent on this browser."
        );
        eprintln!(
            "         reloading the bridge extension drops EVERY agent's chrome.debugger attachment, not just yours."
        );
        eprintln!("         re-run with --force to proceed anyway.");
        return Ok(EXIT_RELOAD_NEEDS_FORCE);
    }

    let started = std::time::Instant::now();
    let data = rpc::call(
        port,
        "bridge.reload",
        Value::Array(vec![]),
        json!({ "timeoutMs": timeout_ms }),
    )?;
    let duration_ms = data
        .get("durationMs")
        .and_then(|v| v.as_u64())
        .unwrap_or_else(|| started.elapsed().as_millis() as u64);
    let before = data.get("before").cloned().unwrap_or(Value::Null);
    let after = data.get("after").cloned().unwrap_or(Value::Null);

    if parsed.json() {
        output::print(
            &json!({ "ok": true, "before": before, "after": after, "durationMs": duration_ms }),
            true,
        );
        return Ok(EXIT_OK);
    }

    println!(
        "bridge extension reloaded: {}",
        format_extension_identity(&after)
    );
    Ok(EXIT_OK)
}

/// `ghax bridge stats [--reset]`: relayed CDP calls per method, heaviest
/// first. `--reset` prints the counters as they were, then zeroes them.
fn cmd_bridge_stats(cfg: &Config, parsed: &Parsed) -> Result<i32> {
    let reset = matches!(parsed.flags.get("reset"), Some(Value::Bool(true)));
    let port = state::require_daemon(cfg)?;
    let opts = json!({ "reset": reset });
    let data = rpc::call(port, "bridge.stats", Value::Array(vec![]), opts)?;
    if parsed.json() {
        output::print(&data, true);
        return Ok(EXIT_OK);
    }
    let since = data.get("since").and_then(|v| v.as_u64()).unwrap_or(0);
    let rows = stats_rows(&data);
    let total_calls: u64 = rows.iter().map(|r| r.1).sum();
    let total_ms: f64 = rows.iter().map(|r| r.3).sum();
    let age_s = crate::time_util::now_ms().saturating_sub(since) / 1000;
    println!("{total_calls} relayed CDP calls, {total_ms:.0} ms, over the last {age_s}s");
    if !rows.is_empty() {
        println!(
            "{:<36} {:>7} {:>6} {:>10} {:>8} {:>8}",
            "method", "calls", "errors", "total ms", "avg ms", "max ms"
        );
        for (method, calls, errors, total, max) in &rows {
            let avg = if *calls > 0 {
                total / *calls as f64
            } else {
                0.0
            };
            println!("{method:<36} {calls:>7} {errors:>6} {total:>10.1} {avg:>8.1} {max:>8.1}");
        }
    }
    if reset {
        println!("(counters reset)");
    }
    Ok(EXIT_OK)
}

/// (method, calls, errors, totalMs, maxMs), heaviest total first.
fn stats_rows(data: &Value) -> Vec<(String, u64, u64, f64, f64)> {
    let u = |v: &Value, k: &str| v.get(k).and_then(|x| x.as_u64()).unwrap_or(0);
    let f = |v: &Value, k: &str| v.get(k).and_then(|x| x.as_f64()).unwrap_or(0.0);
    let mut rows: Vec<(String, u64, u64, f64, f64)> = data
        .get("methods")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.iter()
                .map(|(k, v)| {
                    (
                        k.clone(),
                        u(v, "calls"),
                        u(v, "errors"),
                        f(v, "totalMs"),
                        f(v, "maxMs"),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    rows.sort_by(|a, b| b.3.total_cmp(&a.3));
    rows
}

fn format_extension_identity(info: &Value) -> String {
    let agent = info
        .get("agent")
        .and_then(|v| v.as_str())
        .unwrap_or("ghax-ext");
    let version = info.get("version").and_then(|v| v.as_str()).unwrap_or("?");
    let sha = info.get("gitSha").and_then(|v| v.as_str());
    let date = info.get("buildDate").and_then(|v| v.as_str());
    let provenance = match (sha, date) {
        (Some(s), Some(d)) => format!(" ({s} {d})"),
        _ => String::new(),
    };
    format!("{agent} v{version}{provenance}")
}

/// Count tabs `controlledBy` some agent other than this daemon. `controlledBy`
/// is `{port,pid,name,cwd,self}` (or a bare port from older daemons); `self`
/// wins when present, else the port is compared with `own_port`. A tab with
/// `controlledBy: null` is free; one with no field at all (non-bridge `tabs`
/// output) never counts. Pulled out as a pure function so the
/// multi-agent guard above — which the TS bridge simulators can't reach,
/// since it's Rust-CLI-only logic — has a `cargo test`.
fn count_other_agent_tabs(tabs: &[Value], own_port: Option<u64>) -> usize {
    tabs.iter()
        .filter(|t| {
            let owner = t.get("controlledBy");
            if let Some(is_self) = owner.and_then(|o| o.get("self")).and_then(|v| v.as_bool()) {
                return !is_self;
            }
            let controlled_by = owner.and_then(|o| o.get("port").unwrap_or(o).as_u64());
            match (controlled_by, own_port) {
                (Some(cb), Some(op)) => cb != op,
                (Some(_), None) => true,
                (None, _) => false,
            }
        })
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stats_rows_sort_heaviest_first() {
        let data = json!({ "since": 0, "methods": {
            "DOM.resolveNode": { "calls": 10, "errors": 0, "totalMs": 5.0, "maxMs": 1.0 },
            "Runtime.evaluate": { "calls": 2, "errors": 1, "totalMs": 40.0, "maxMs": 30.0 }
        }});
        let rows = stats_rows(&data);
        assert_eq!(rows[0].0, "Runtime.evaluate");
        assert_eq!(rows[1].1, 10);
    }

    #[test]
    fn no_tabs_no_conflict() {
        assert_eq!(count_other_agent_tabs(&[], Some(9223)), 0);
    }

    #[test]
    fn own_tabs_and_free_tabs_do_not_count() {
        let tabs = vec![
            json!({ "id": "1", "controlledBy": 9223 }),
            json!({ "id": "2", "controlledBy": Value::Null }),
            json!({ "id": "3" }),
        ];
        assert_eq!(count_other_agent_tabs(&tabs, Some(9223)), 0);
    }

    #[test]
    fn another_agents_tab_counts() {
        let tabs = vec![
            json!({ "id": "1", "controlledBy": 9223 }),
            json!({ "id": "2", "controlledBy": 9224 }),
            json!({ "id": "3", "controlledBy": 9225 }),
        ];
        assert_eq!(count_other_agent_tabs(&tabs, Some(9223)), 2);
    }

    #[test]
    fn owner_objects_use_self() {
        let tabs = vec![
            json!({ "id": "1", "controlledBy": { "port": 9223, "pid": 1, "name": null, "cwd": "/a", "self": true } }),
            json!({ "id": "2", "controlledBy": { "port": 9224, "pid": 2, "name": "b", "cwd": "/b", "self": false } }),
            json!({ "id": "3", "controlledBy": Value::Null }),
        ];
        assert_eq!(count_other_agent_tabs(&tabs, Some(9223)), 1);
    }

    #[test]
    fn unknown_own_port_treats_any_claimed_tab_as_someone_elses() {
        let tabs = vec![json!({ "id": "1", "controlledBy": 9223 })];
        assert_eq!(count_other_agent_tabs(&tabs, None), 1);
    }

    #[test]
    fn format_extension_identity_includes_provenance_when_present() {
        let info = json!({ "agent": "ghax-ext", "version": "0.8.0", "gitSha": "abc1234", "buildDate": "2026-09-22" });
        assert_eq!(
            format_extension_identity(&info),
            "ghax-ext v0.8.0 (abc1234 2026-09-22)"
        );
    }

    #[test]
    fn format_extension_identity_omits_parens_when_provenance_missing() {
        let info = json!({ "agent": "ghax-ext", "version": "0.8.0" });
        assert_eq!(format_extension_identity(&info), "ghax-ext v0.8.0");
    }
}

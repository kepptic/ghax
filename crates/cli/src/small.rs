//! Phase 2B medium verbs.
//!
//! Each function is a self-contained port of the corresponding TS command in
//! `src/cli.ts`. They are `pub` so `dispatch.rs` can call them directly once
//! the Phase 2B wiring is added there.
//!
//! Verbs implemented here:
//!   status       → cmdStatus
//!   pair status  → cmd_pair_status
//!   diff-state   → cmd_diff_state
//!   chain        → cmd_chain
//!   replay       → cmd_replay
//!   gif          → cmd_gif

use crate::args::{self, Parsed};
use crate::dispatch::{EXIT_CDP_ERROR, EXIT_NOT_ATTACHED, EXIT_OK, EXIT_USAGE};
use crate::expect::{Report, failed_expect, failed_expect_entry};
use crate::output;
use crate::rpc::{self, RpcError};
use crate::state::{self, Config, read_state};
use anyhow::Result;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::io::Read as _;

// ─── status ──────────────────────────────────────────────────────────────────

/// `ghax status` — mirrors `cmdStatus` in cli.ts.
///
/// If not attached (no state or daemon unreachable) prints "not attached" and
/// returns EXIT_NOT_ATTACHED.  Otherwise does RPC `status` and pretty-prints
/// tabs / targets / extensions / uptime, or `--json` for the raw object.
pub fn cmd_status(cfg: &Config, rest: &[String]) -> Result<i32> {
    let parsed = args::parse(rest);
    let Some(daemon_state) = read_state(cfg) else {
        println!("not attached");
        print_daemon_log_hint(cfg);
        return Ok(EXIT_NOT_ATTACHED);
    };
    // Health-check the daemon; treat failure as "not attached".
    let port = match state::require_daemon(cfg) {
        Ok(p) => p,
        Err(_) => {
            println!("not attached");
            print_daemon_log_hint(cfg);
            return Ok(EXIT_NOT_ATTACHED);
        }
    };

    let data = rpc::call(port, "status", json!([]), json!({}))?;

    if parsed.json() {
        // Merge daemon state fields + RPC data — mirrors `{ ...state, ...data }`.
        let mut merged = serde_json::json!({
            "pid":         daemon_state.pid,
            "port":        daemon_state.port,
            "browserUrl":  daemon_state.browser_url,
            "browserKind": daemon_state.browser_kind,
            "attachedAt":  daemon_state.attached_at,
            "cwd":         daemon_state.cwd,
            "daemonLog":   daemon_log_path(cfg).display().to_string(),
        });
        if let (Some(m), Some(data_obj)) = (merged.as_object_mut(), data.as_object()) {
            for (k, v) in data_obj {
                m.insert(k.clone(), v.clone());
            }
        }
        println!(
            "{}",
            serde_json::to_string_pretty(&merged).unwrap_or_else(|_| "{}".into())
        );
    } else {
        let uptime_ms = data.get("uptimeMs").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let up_min = (uptime_ms / 60000.0).floor() as u64;
        // Mirror TS: strip everything from '/devtools/' onward.
        let browser_url_short = daemon_state
            .browser_url
            .split("/devtools/")
            .next()
            .unwrap_or(&daemon_state.browser_url);
        println!(
            "attached    {} ({})",
            daemon_state.browser_kind, browser_url_short
        );
        println!(
            "daemon      pid {}, port {}, up {}m",
            daemon_state.pid, daemon_state.port, up_min
        );
        println!(
            "tabs        {}",
            data.get("tabCount").and_then(|v| v.as_u64()).unwrap_or(0)
        );
        // Surface the active tab so operators can sanity-check which page
        // they're about to drive before issuing clicks / fills. Silently
        // skipped if the daemon didn't send one (older daemon on new CLI).
        if let Some(title) = data.get("activeTabTitle").and_then(|v| v.as_str()) {
            let url = data
                .get("activeTabUrl")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let id = data
                .get("activeTabId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !id.is_empty() {
                let title_trim = title.chars().take(60).collect::<String>();
                let label = if title_trim.is_empty() {
                    url.to_string()
                } else {
                    title_trim
                };
                println!("active      {} — {}", id, label);
            }
        }
        println!(
            "targets     {}",
            data.get("targetCount")
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
        );
        println!(
            "extensions  {}",
            data.get("extensionCount")
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
        );
        println!("cwd         {}", daemon_state.cwd);
        println!("log         {}", daemon_log_path(cfg).display());
    }
    Ok(EXIT_OK)
}

/// Path to the daemon's stderr/lifecycle log — `<state_dir>/<state file
/// stem>-daemon.log` (`ghax-daemon.log` for the default `ghax.json`, so each
/// `GHAX_STATE_FILE` gets its own log). Mirrors `daemonLogPath` in
/// `src/config.ts`. The daemon appends its own
/// lifecycle events here (`daemon starting`, `listening on …`, and crucially
/// `shutdown: <reason>`), so when an attach silently doesn't persist, this
/// log names the killer (e.g. `shutdown: SIGTERM`).
fn daemon_log_path(cfg: &state::Config) -> std::path::PathBuf {
    daemon_log_for(&cfg.state_file)
}

fn daemon_log_for(state_file: &std::path::Path) -> std::path::PathBuf {
    let is_json = state_file
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("json"));
    let part = if is_json {
        state_file.file_stem()
    } else {
        state_file.file_name()
    };
    let stem = part
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "ghax".to_string());
    state_file
        .parent()
        .unwrap_or_else(|| std::path::Path::new("."))
        .join(format!("{stem}-daemon.log"))
}

/// When `ghax status` finds no live daemon, point the operator at the daemon
/// log and echo its last line if it recorded a shutdown reason — turning the
/// otherwise-mute "not attached" into a self-diagnosing message.
fn print_daemon_log_hint(cfg: &state::Config) {
    let log = daemon_log_path(cfg);
    let Ok(contents) = std::fs::read_to_string(&log) else {
        return;
    };
    let last = contents.lines().rev().find(|l| !l.trim().is_empty());
    if let Some(line) = last {
        // The last logged line is almost always why the daemon is gone —
        // `shutdown: SIGTERM` (harness/group signal), `shutdown: idle`,
        // or `browser disconnected — shutting down daemon`.
        println!("  last daemon event: {}", line.trim());
        println!("  daemon log: {}", log.display());
    }
}

// ─── pair status ─────────────────────────────────────────────────────────────

/// `ghax pair status` — mirrors the `status`/`info` branch of `cmdPair`.
///
/// Only the `status` subcommand is shipped; the broader `pair` suite is
/// deferred as noted in CLAUDE.md.
pub fn cmd_pair(cfg: &Config, rest: &[String]) -> Result<i32> {
    let parsed = args::parse(rest);
    let sub = parsed
        .positional
        .first()
        .map(|s| s.as_str())
        .unwrap_or("status");
    match sub {
        "status" | "info" => {
            let Some(daemon_state) = read_state(cfg) else {
                println!("not attached — run `ghax attach` first");
                return Ok(EXIT_NOT_ATTACHED);
            };
            // Mirror TS output verbatim.
            let user = std::env::var("USER").unwrap_or_else(|_| "$(whoami)".to_string());
            println!("ghax pair — v0 (SSH-tunnel mode)");
            println!();
            println!(
                "Local daemon: 127.0.0.1:{} (pid {})",
                daemon_state.port, daemon_state.pid
            );
            println!("Browser:      {}", daemon_state.browser_kind);
            println!();
            println!("To share with a remote agent:");
            println!();
            println!("  # On the machine where the remote agent runs, tunnel in:");
            println!(
                "  ssh -N -L {p}:127.0.0.1:{p} {u}@<this-host>",
                p = daemon_state.port,
                u = user
            );
            println!();
            println!("  # Then on that remote agent's machine, point its ghax CLI at");
            println!("  # the tunneled port — standard localhost RPC, no auth changes.");
            println!();
            println!("A proper multi-tenant token-auth mode is deferred to v0.5.");
            println!("Raised because:");
            println!("  - RPC surface is large; any bug is now remotely exploitable.");
            println!("  - We need URL allowlists per token.");
            println!("  - Need to decide bind semantics (0.0.0.0 vs Tailscale ts0).");
            Ok(EXIT_OK)
        }
        other => {
            eprintln!("ghax pair: unknown sub-command {other}");
            eprintln!("       ghax pair status | info");
            Ok(EXIT_USAGE)
        }
    }
}

// ─── diff-state ──────────────────────────────────────────────────────────────

/// A diff entry produced by the recursive JSON walk.
struct DiffEntry {
    path: String,
    kind: DiffKind,
    before: Option<Value>,
    after: Option<Value>,
}

enum DiffKind {
    Added,
    Removed,
    Changed,
}

/// `ghax diff-state <before.json> <after.json>` — mirrors `cmdDiffState`.
///
/// Performs the JSON-Pointer-path recursive diff in Rust (no daemon RPC needed;
/// the TS implementation also did this entirely client-side).
pub fn cmd_diff_state(rest: &[String]) -> Result<i32> {
    let parsed = args::parse(rest);
    let before_path = match parsed.positional.first() {
        Some(p) => p.clone(),
        None => {
            eprintln!("Usage: ghax diff-state <before.json> <after.json> [--json]");
            return Ok(EXIT_USAGE);
        }
    };
    let after_path = match parsed.positional.get(1) {
        Some(p) => p.clone(),
        None => {
            eprintln!("Usage: ghax diff-state <before.json> <after.json> [--json]");
            return Ok(EXIT_USAGE);
        }
    };

    let before: Value = match std::fs::read_to_string(&before_path)
        .map_err(|e| e.to_string())
        .and_then(|s| serde_json::from_str(&s).map_err(|e| e.to_string()))
    {
        Ok(v) => v,
        Err(e) => {
            eprintln!("ghax diff-state: cannot read {before_path}: {e}");
            return Ok(EXIT_USAGE);
        }
    };
    let after: Value = match std::fs::read_to_string(&after_path)
        .map_err(|e| e.to_string())
        .and_then(|s| serde_json::from_str(&s).map_err(|e| e.to_string()))
    {
        Ok(v) => v,
        Err(e) => {
            eprintln!("ghax diff-state: cannot read {after_path}: {e}");
            return Ok(EXIT_USAGE);
        }
    };

    let mut diffs: Vec<DiffEntry> = Vec::new();
    diff_values("", &before, &after, &mut diffs);

    if parsed.json() {
        let added = diffs
            .iter()
            .filter(|d| matches!(d.kind, DiffKind::Added))
            .count();
        let removed = diffs
            .iter()
            .filter(|d| matches!(d.kind, DiffKind::Removed))
            .count();
        let changed = diffs
            .iter()
            .filter(|d| matches!(d.kind, DiffKind::Changed))
            .count();
        let arr: Vec<Value> = diffs
            .iter()
            .map(|d| match d.kind {
                DiffKind::Added => json!({
                    "path": d.path,
                    "kind": "added",
                    "after": d.after,
                }),
                DiffKind::Removed => json!({
                    "path": d.path,
                    "kind": "removed",
                    "before": d.before,
                }),
                DiffKind::Changed => json!({
                    "path": d.path,
                    "kind": "changed",
                    "before": d.before,
                    "after": d.after,
                }),
            })
            .collect();
        let out = json!({
            "diffs": arr,
            "added": added,
            "removed": removed,
            "changed": changed,
        });
        println!(
            "{}",
            serde_json::to_string_pretty(&out).unwrap_or_else(|_| "{}".into())
        );
    } else if diffs.is_empty() {
        println!("(no differences)");
    } else {
        for d in &diffs {
            let p = if d.path.is_empty() { "/" } else { &d.path };
            match d.kind {
                DiffKind::Added => {
                    println!(
                        "+ {} = {}",
                        p,
                        serde_json::to_string(d.after.as_ref().unwrap_or(&Value::Null))
                            .unwrap_or_default()
                    );
                }
                DiffKind::Removed => {
                    println!(
                        "- {} = {}",
                        p,
                        serde_json::to_string(d.before.as_ref().unwrap_or(&Value::Null))
                            .unwrap_or_default()
                    );
                }
                DiffKind::Changed => {
                    println!(
                        "~ {}: {} → {}",
                        p,
                        serde_json::to_string(d.before.as_ref().unwrap_or(&Value::Null))
                            .unwrap_or_default(),
                        serde_json::to_string(d.after.as_ref().unwrap_or(&Value::Null))
                            .unwrap_or_default()
                    );
                }
            }
        }
    }
    Ok(EXIT_OK)
}

/// Recursive JSON-Pointer-path diff, ported from `diffValues` in cli.ts.
fn diff_values(path: &str, a: &Value, b: &Value, out: &mut Vec<DiffEntry>) {
    if a == b {
        return;
    }
    match (a, b) {
        (Value::Object(ao), Value::Object(bo)) => {
            // Preserve insertion-order iteration where possible; use BTreeSet
            // only for the union-of-keys to guarantee deterministic ordering.
            let keys: BTreeSet<&str> = ao
                .keys()
                .map(|s| s.as_str())
                .chain(bo.keys().map(|s| s.as_str()))
                .collect();
            for k in keys {
                // JSON Pointer escaping: ~ → ~0, / → ~1.
                let escaped = k.replace('~', "~0").replace('/', "~1");
                let sub = format!("{path}/{escaped}");
                match (ao.get(k), bo.get(k)) {
                    (None, Some(bv)) => out.push(DiffEntry {
                        path: sub,
                        kind: DiffKind::Added,
                        before: None,
                        after: Some(bv.clone()),
                    }),
                    (Some(av), None) => out.push(DiffEntry {
                        path: sub,
                        kind: DiffKind::Removed,
                        before: Some(av.clone()),
                        after: None,
                    }),
                    (Some(av), Some(bv)) => diff_values(&sub, av, bv, out),
                    (None, None) => {}
                }
            }
        }
        (Value::Array(aa), Value::Array(ba)) => {
            let max = aa.len().max(ba.len());
            for i in 0..max {
                let sub = format!("{path}/{i}");
                match (aa.get(i), ba.get(i)) {
                    (None, Some(bv)) => out.push(DiffEntry {
                        path: sub,
                        kind: DiffKind::Added,
                        before: None,
                        after: Some(bv.clone()),
                    }),
                    (Some(av), None) => out.push(DiffEntry {
                        path: sub,
                        kind: DiffKind::Removed,
                        before: Some(av.clone()),
                        after: None,
                    }),
                    (Some(av), Some(bv)) => diff_values(&sub, av, bv, out),
                    (None, None) => {}
                }
            }
        }
        // Different types or different scalar values.
        _ => out.push(DiffEntry {
            path: path.to_string(),
            kind: DiffKind::Changed,
            before: Some(a.clone()),
            after: Some(b.clone()),
        }),
    }
}

// ─── chain ───────────────────────────────────────────────────────────────────

/// `ghax chain` — reads a JSON array of `{cmd, args?, opts?}` from stdin and
/// executes each step against the daemon in sequence. Mirrors `cmdChain`.
///
/// `chain` always prints results as JSON (the TS implementation hard-codes
/// `printResult(results, true)`). Returns EXIT_CDP_ERROR if any step failed.
/// `--no-<name>`, `--<name>=false` or `--<camel>=false`.
fn switched_off(parsed: &Parsed, name: &str, camel: &str) -> bool {
    let is = |key: &str, want: &str| match parsed.flags.get(key) {
        Some(Value::Bool(b)) => b.to_string() == want,
        Some(Value::String(s)) => s == want,
        _ => false,
    };
    is(&format!("no-{name}"), "true") || is(name, "false") || is(camel, "false")
}

pub fn cmd_chain(cfg: &Config, rest: &[String]) -> Result<i32> {
    let parsed = args::parse(rest);
    let stop_on_error = !switched_off(&parsed, "stop-on-error", "stopOnError");

    // Read stdin. If stdin is a TTY (not piped), surface a usage hint and exit.
    let body = {
        let mut s = String::new();
        if let Err(e) = std::io::stdin().read_to_string(&mut s) {
            eprintln!("ghax chain: cannot read stdin: {e}");
            return Ok(EXIT_USAGE);
        }
        s
    };
    if body.trim().is_empty() {
        eprintln!("Usage: ghax chain < steps.json");
        return Ok(EXIT_USAGE);
    }

    let steps: Vec<Value> = match serde_json::from_str::<Value>(&body) {
        Ok(Value::Array(arr)) => arr,
        Ok(other) => vec![other],
        Err(e) => {
            eprintln!("ghax chain: invalid JSON — {e}");
            return Ok(EXIT_USAGE);
        }
    };

    let port = match state::require_daemon(cfg) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("ghax: {e}");
            return Ok(EXIT_NOT_ATTACHED);
        }
    };

    let mut results: Vec<Value> = Vec::new();
    let mut any_failed = false;
    let mut expect_exit: Option<i32> = None;
    let mut first_typed_exit: Option<i32> = None;
    let mut report = match Report::from_flags(&parsed) {
        Ok(r) => r,
        Err(c) => return Ok(c),
    };

    for step in &steps {
        let cmd = match step.get("cmd").and_then(|v| v.as_str()) {
            Some(c) => c.to_string(),
            None => {
                results
                    .push(json!({ "cmd": "<missing>", "ok": false, "error": "step missing cmd" }));
                any_failed = true;
                if stop_on_error {
                    break;
                }
                continue;
            }
        };
        let args = step.get("args").cloned().unwrap_or(Value::Array(vec![]));
        let opts = step.get("opts").cloned().unwrap_or(json!({}));
        let t = std::time::Instant::now();
        match rpc::call(port, &cmd, args, opts) {
            Ok(data) => {
                if let Some(f) = failed_expect(&cmd, &data) {
                    // A failed check ends the plan whatever stopOnError says:
                    // the steps after it assume it held.
                    report.push(
                        &cmd,
                        false,
                        t.elapsed().as_millis(),
                        Some(&data),
                        Some(&f.message),
                    );
                    results.push(failed_expect_entry(&cmd, results.len(), &f));
                    expect_exit = Some(f.exit());
                    any_failed = true;
                    break;
                }
                // A batch RPC succeeds even when a step inside failed. One
                // that may have landed ends the chain, like a top-level one.
                if cmd == "batch" && batch_has_unsafe_failure(&data) {
                    report.push(
                        &cmd,
                        false,
                        t.elapsed().as_millis(),
                        Some(&data),
                        Some("a batch step failed after it may have been delivered"),
                    );
                    results
                        .push(json!({ "cmd": cmd, "ok": false, "data": data, "retry": "unsafe" }));
                    any_failed = true;
                    break;
                }
                report.push(&cmd, true, t.elapsed().as_millis(), Some(&data), None);
                results.push(json!({ "cmd": cmd, "ok": true, "data": data }));
            }
            Err(err) => {
                let (msg, entry) = if let Some(rpc_err) = err.downcast_ref::<RpcError>() {
                    let mut e = rpc_err.to_json();
                    if let Value::Object(m) = &mut e {
                        m.remove("ok");
                        m.insert("cmd".into(), json!(cmd));
                        m.insert("ok".into(), json!(false));
                    }
                    (rpc_err.message.clone(), e)
                } else {
                    let m = err.to_string();
                    let e = json!({ "cmd": cmd, "ok": false, "error": m, "retry": "unknown" });
                    (m, e)
                };
                if first_typed_exit.is_none() {
                    first_typed_exit = typed_exit(&entry);
                }
                let unsafe_retry = entry.get("retry").and_then(|v| v.as_str()) == Some("unsafe");
                report.push(&cmd, false, t.elapsed().as_millis(), None, Some(&msg));
                results.push(entry);
                any_failed = true;
                // A step that may have landed ends the chain whatever
                // --no-stop-on-error says (same rule as daemon-side batch).
                if stop_on_error || unsafe_retry {
                    break;
                }
            }
        }
    }

    // chain always outputs JSON (mirrors TS: `printResult(results, Boolean(parsed.flags.json) || true)`)
    output::print(&Value::Array(results), true);
    let code = if let Some(c) = expect_exit {
        c
    } else if any_failed {
        first_typed_exit.unwrap_or(EXIT_CDP_ERROR)
    } else {
        EXIT_OK
    };
    report.write(code);
    Ok(code)
}

/// The typed exit code (6 STALE_REF, 7 AMBIGUOUS_TARGET) a failed step carries.
fn typed_exit(entry: &Value) -> Option<i32> {
    entry
        .get("exitCode")
        .and_then(|v| v.as_i64())
        .filter(|c| matches!(c, 6 | 7))
        .map(|c| c as i32)
}

/// True when a batch RPC's per-step results hold a failed step whose retry
/// disposition is `unsafe` (it may have reached the page).
fn batch_has_unsafe_failure(data: &Value) -> bool {
    data.as_array().is_some_and(|steps| {
        steps.iter().any(|r| {
            r.get("ok").and_then(|v| v.as_bool()) != Some(true)
                && r.get("retry").and_then(|v| v.as_str()) == Some("unsafe")
        })
    })
}

// ─── batch ───────────────────────────────────────────────────────────────────

/// `ghax batch '<json-array>'` — one-round-trip sequence executor.
///
/// Unlike `chain` (which reads stdin and does N round-trips), `batch` parses
/// the positional JSON argument client-side, ships the whole plan in one RPC,
/// and re-snapshots between steps that reference `@e<n>` refs. That fixes
/// the mid-sequence ref-shift on framework-heavy forms where the ARIA tree
/// reindexes mid-plan.
pub fn cmd_batch(cfg: &Config, rest: &[String]) -> Result<i32> {
    let parsed = args::parse(rest);
    let Some(json_src) = parsed.positional.first() else {
        eprintln!("Usage: ghax batch '[{{\"cmd\":\"click\",\"args\":[\"@e7\"]}}, …]'");
        return Ok(EXIT_USAGE);
    };
    let steps: Value = match serde_json::from_str(json_src) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("ghax batch: invalid JSON — {e}");
            return Ok(EXIT_USAGE);
        }
    };
    if !matches!(&steps, Value::Array(_)) {
        eprintln!("ghax batch: expected a top-level JSON array of {{cmd, args?, opts?}} steps");
        return Ok(EXIT_USAGE);
    }

    let port = match state::require_daemon(cfg) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("ghax: {e}");
            return Ok(EXIT_NOT_ATTACHED);
        }
    };

    // The daemon handler reads `args[0]` as the step array. `--report` is the
    // CLI's; the daemon never sees it.
    let mut report = match Report::from_flags(&parsed) {
        Ok(r) => r,
        Err(c) => return Ok(c),
    };
    let mut opts = parsed.opts_without_json();
    if let Value::Object(m) = &mut opts {
        m.remove("report");
        // The daemon reads the camelCase names only.
        for (name, camel) in [
            ("stop-on-error", "stopOnError"),
            ("auto-snapshot", "autoSnapshot"),
        ] {
            let off = switched_off(&parsed, name, camel);
            m.remove(name);
            m.remove(&format!("no-{name}"));
            if off {
                m.insert(camel.to_string(), Value::Bool(false));
            }
        }
    }
    let args_payload = Value::Array(vec![steps]);
    let data = rpc::call(port, "batch", args_payload, opts)?;
    // `batch` results are always JSON — printing them any other way
    // would defeat the machine-readability that motivates the verb.
    output::print(&data, true);
    report.push_batch(&data);

    // Exit non-zero if any step failed, mirroring `chain`. A failed expect is
    // its own code: the page did what it was told, it just was not right.
    let any_failed = data
        .as_array()
        .map(|arr| {
            arr.iter()
                .any(|r| r.get("ok").and_then(|v| v.as_bool()) != Some(true))
        })
        .unwrap_or(false);
    // A typed step failure (STALE_REF 6, AMBIGUOUS_TARGET 7) keeps its code.
    let step_exit = data.as_array().and_then(|arr| {
        arr.iter()
            .filter(|r| r.get("ok").and_then(|v| v.as_bool()) != Some(true))
            .find_map(|r| r.get("exitCode").and_then(|v| v.as_i64()))
            .filter(|c| *c == 6 || *c == 7)
    });
    let code = if let Some(f) = failed_expect("batch", &data) {
        f.exit()
    } else if let Some(c) = step_exit.filter(|_| any_failed) {
        c as i32
    } else if any_failed {
        EXIT_CDP_ERROR
    } else {
        EXIT_OK
    };
    report.write(code);
    Ok(code)
}

// ─── replay ──────────────────────────────────────────────────────────────────

/// `ghax replay <file>` — mirrors `cmdReplay`.
///
/// Reads a recording file (JSON with a top-level `steps` array or a bare
/// array), executes each step in order, and prints `✓`/`✗` per step.
/// Aborts on the first failure.
pub fn cmd_replay(cfg: &Config, rest: &[String]) -> Result<i32> {
    let parsed = args::parse(rest);
    let file = match parsed.positional.first() {
        Some(f) => f.clone(),
        None => {
            eprintln!("Usage: ghax replay <file>");
            return Ok(EXIT_USAGE);
        }
    };

    let body = match std::fs::read_to_string(&file) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("ghax replay: cannot read {file}: {e}");
            return Ok(EXIT_USAGE);
        }
    };
    let steps = match parse_steps(&body) {
        Ok(s) => s,
        Err(msg) => {
            eprintln!("ghax replay: {msg}");
            return Ok(EXIT_USAGE);
        }
    };

    let port = match state::require_daemon(cfg) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("ghax: {e}");
            return Ok(EXIT_NOT_ATTACHED);
        }
    };

    let report = match Report::from_flags(&parsed) {
        Ok(r) => r,
        Err(c) => return Ok(c),
    };
    Ok(run_steps(port, &steps, report))
}

/// The steps of a recording: `{steps: [...]}` or a bare array. Shared by
/// `replay` and `shortcut save`; the Err text is what follows `ghax <verb>: `.
pub fn parse_steps(body: &str) -> std::result::Result<Vec<Value>, String> {
    match serde_json::from_str::<Value>(body) {
        Ok(Value::Object(ref obj)) if obj.contains_key("steps") => {
            match obj.get("steps").cloned().unwrap_or(Value::Array(vec![])) {
                Value::Array(arr) => Ok(arr),
                _ => Err("`steps` field is not an array".to_string()),
            }
        }
        Ok(Value::Array(arr)) => Ok(arr),
        Ok(_) => Err("invalid recording — expected array or {steps: [...]}".to_string()),
        Err(e) => Err(format!("invalid recording — {e}")),
    }
}

/// Run `steps` one RPC at a time, printing `✓`/`✗` per step. Stops at the
/// first failure (`EXIT_CDP_ERROR`, or the failed expect's own code) and
/// writes the report either way. Shared by `replay` and `shortcut run` so
/// both have identical semantics.
pub fn run_steps(port: u16, steps: &[Value], mut report: Report) -> i32 {
    for step in steps {
        let cmd = match step.get("cmd").and_then(|v| v.as_str()) {
            Some(c) => c.to_string(),
            None => {
                eprintln!("✗ <missing cmd> — step missing cmd field");
                report.write(EXIT_CDP_ERROR);
                return EXIT_CDP_ERROR;
            }
        };
        let args = step.get("args").cloned().unwrap_or(Value::Array(vec![]));
        let opts = step.get("opts").cloned().unwrap_or(json!({}));
        let args_display = if let Value::Array(ref arr) = args {
            if arr.is_empty() {
                String::new()
            } else {
                format!(" {}", serde_json::to_string(&args).unwrap_or_default())
            }
        } else {
            String::new()
        };
        let t = std::time::Instant::now();
        match rpc::call(port, &cmd, args, opts) {
            Ok(data) => {
                // Covers a recorded `expect` step and a `batch` step holding one.
                if let Some(f) = failed_expect(&cmd, &data) {
                    eprintln!("✗ {cmd} — {}", f.message);
                    report.push(
                        &cmd,
                        false,
                        t.elapsed().as_millis(),
                        Some(&data),
                        Some(&f.message),
                    );
                    report.write(f.exit());
                    return f.exit();
                }
                println!("✓ {cmd}{args_display}");
                report.push(&cmd, true, t.elapsed().as_millis(), Some(&data), None);
            }
            Err(err) => {
                let msg = if let Some(rpc_err) = err.downcast_ref::<RpcError>() {
                    rpc_err.message.clone()
                } else {
                    err.to_string()
                };
                eprintln!("✗ {cmd} — {msg}");
                report.push(&cmd, false, t.elapsed().as_millis(), None, Some(&msg));
                report.write(EXIT_CDP_ERROR);
                return EXIT_CDP_ERROR;
            }
        }
    }
    report.write(EXIT_OK);
    EXIT_OK
}

// ─── gif ─────────────────────────────────────────────────────────────────────

/// `ghax gif <recording-file> [out.gif] [--delay ms] [--scale px]`
///
/// Mirrors `cmdGif`. Replays the recording step-by-step capturing a screenshot
/// after each step, then shells out to ffmpeg (2-pass palette) to produce the
/// output GIF.
///
/// Default delay: 1000ms, default scale: 800px.
/// Exit code 4 if ffmpeg is not on PATH.
pub fn cmd_gif(cfg: &Config, rest: &[String]) -> Result<i32> {
    let parsed = args::parse(rest);
    let rec_file = match parsed.positional.first() {
        Some(f) => f.clone(),
        None => {
            eprintln!("Usage: ghax gif <recording-file> [out.gif] [--delay ms] [--scale px]");
            return Ok(EXIT_USAGE);
        }
    };
    let out_gif = parsed
        .positional
        .get(1)
        .cloned()
        .unwrap_or_else(|| format!("/tmp/ghax-{}.gif", unix_ms()));
    let delay_ms: u64 = parsed
        .flags
        .get("delay")
        .and_then(|v| {
            v.as_str()
                .and_then(|s| s.parse().ok())
                .or_else(|| v.as_u64())
        })
        .unwrap_or(1000);
    let scale: u64 = parsed
        .flags
        .get("scale")
        .and_then(|v| {
            v.as_str()
                .and_then(|s| s.parse().ok())
                .or_else(|| v.as_u64())
        })
        .unwrap_or(800);
    let keep_frames = ["keep-frames", "keepFrames"]
        .iter()
        .any(|f| matches!(parsed.flags.get(*f), Some(Value::Bool(true))));

    // Fast-fail if ffmpeg is missing.
    if !ffmpeg_available() {
        eprintln!(
            "ghax gif: ffmpeg not found on PATH. \
             Install via `brew install ffmpeg` (macOS) or `apt install ffmpeg` (Linux)."
        );
        return Ok(EXIT_CDP_ERROR);
    }

    // Parse recording.
    let body = match std::fs::read_to_string(&rec_file) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("ghax gif: cannot read {rec_file}: {e}");
            return Ok(EXIT_USAGE);
        }
    };
    let steps: Vec<Value> = match serde_json::from_str::<Value>(&body) {
        Ok(Value::Object(ref obj)) if obj.contains_key("steps") => {
            match obj.get("steps").cloned().unwrap_or(Value::Array(vec![])) {
                Value::Array(arr) => arr,
                _ => {
                    eprintln!("ghax gif: invalid recording — `steps` is not an array");
                    return Ok(EXIT_USAGE);
                }
            }
        }
        Ok(Value::Array(arr)) => arr,
        Ok(_) => {
            eprintln!("ghax gif: invalid recording — expected array or {{steps: [...]}}");
            return Ok(EXIT_USAGE);
        }
        Err(e) => {
            eprintln!("ghax gif: invalid recording — {e}");
            return Ok(EXIT_USAGE);
        }
    };
    if steps.is_empty() {
        eprintln!("ghax gif: recording has no steps");
        return Ok(EXIT_USAGE);
    }

    // Create a tmp directory for frames.
    let tmp_dir = format!("/tmp/ghax-gif-{}", unix_ms());
    std::fs::create_dir_all(&tmp_dir)?;

    println!("rendering {} steps → {}", steps.len(), out_gif);

    let port = match state::require_daemon(cfg) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("ghax: {e}");
            let _ = std::fs::remove_dir_all(&tmp_dir);
            return Ok(EXIT_NOT_ATTACHED);
        }
    };

    let mut frame: usize = 0;

    let frame_path = |n: usize| format!("{}/frame-{:04}.png", tmp_dir, n);

    // Capture initial state before any steps run.
    rpc::call(
        port,
        "screenshot",
        json!([]),
        json!({ "path": frame_path(frame), "fullPage": false }),
    )?;
    frame += 1;

    for (i, step) in steps.iter().enumerate() {
        let cmd = match step.get("cmd").and_then(|v| v.as_str()) {
            Some(c) => c.to_string(),
            None => {
                eprintln!("step {} has no cmd field", i + 1);
                let _ = std::fs::remove_dir_all(&tmp_dir);
                return Ok(EXIT_CDP_ERROR);
            }
        };
        let args = step.get("args").cloned().unwrap_or(Value::Array(vec![]));
        let opts = step.get("opts").cloned().unwrap_or(json!({}));
        if let Err(err) = rpc::call(port, &cmd, args, opts) {
            let msg = if let Some(rpc_err) = err.downcast_ref::<RpcError>() {
                rpc_err.message.clone()
            } else {
                err.to_string()
            };
            eprintln!("step {} ({}) failed: {}", i + 1, cmd, msg);
            let _ = std::fs::remove_dir_all(&tmp_dir);
            return Ok(EXIT_CDP_ERROR);
        }
        // Let layout settle — mirrors the TS 250ms wait.
        std::thread::sleep(std::time::Duration::from_millis(250));
        rpc::call(
            port,
            "screenshot",
            json!([]),
            json!({ "path": frame_path(frame), "fullPage": false }),
        )?;
        frame += 1;
    }

    // ghax attaches to the user's real, live browser window — its viewport
    // can change size mid-recording (window resize, a devtools panel, a
    // second agent sharing the same profile). ffmpeg 6/7 tolerated a frame
    // size change partway through an image2 sequence (just a warning); on
    // ffmpeg 8 the threaded filter scheduler crashes with "Internal bug,
    // should not have happened" the moment paletteuse's framesync hits a
    // reconfigured input. Normalize every frame to the first frame's canvas
    // before ffmpeg ever sees them so the mismatch can't reach the filter
    // graph at all — this is correct on every ffmpeg version, not just a
    // workaround for the 8.x regression.
    let frame_paths: Vec<String> = (0..frame).map(frame_path).collect();
    normalize_frame_dims(&frame_paths);

    // ffmpeg 2-pass palette GIF.
    let palette = format!("{tmp_dir}/palette.png");
    let frame_pattern = format!("{tmp_dir}/frame-%04d.png");
    let framerate = (1000_u64 / delay_ms.max(1)).max(1).to_string();
    let scale_str = format!("scale={scale}:-1:flags=lanczos");

    // Pass 1: generate palette.
    let palette_output = std::process::Command::new("ffmpeg")
        .args([
            "-y",
            "-framerate",
            &framerate,
            "-i",
            &frame_pattern,
            "-vf",
            &format!("{scale_str},palettegen"),
            &palette,
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .output();

    match palette_output {
        Ok(o) if o.status.success() => {}
        Ok(o) => {
            eprintln!(
                "ffmpeg palettegen failed (exit {}):\n{}",
                o.status.code().unwrap_or(-1),
                stderr_tail(&o.stderr),
            );
            if !keep_frames {
                let _ = std::fs::remove_dir_all(&tmp_dir);
            }
            return Ok(EXIT_CDP_ERROR);
        }
        Err(e) => {
            eprintln!("ffmpeg palettegen error: {e}");
            if !keep_frames {
                let _ = std::fs::remove_dir_all(&tmp_dir);
            }
            return Ok(EXIT_CDP_ERROR);
        }
    }

    // Pass 2: render GIF using palette.
    let lavfi = format!("{scale_str} [x]; [x][1:v] paletteuse");
    let render_output = std::process::Command::new("ffmpeg")
        .args([
            "-y",
            "-framerate",
            &framerate,
            "-i",
            &frame_pattern,
            "-i",
            &palette,
            "-lavfi",
            &lavfi,
            "-loop",
            "0",
            &out_gif,
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .output();

    match render_output {
        Ok(o) if o.status.success() => {}
        Ok(o) => {
            eprintln!(
                "ffmpeg render failed (exit {}):\n{}",
                o.status.code().unwrap_or(-1),
                stderr_tail(&o.stderr),
            );
            if !keep_frames {
                let _ = std::fs::remove_dir_all(&tmp_dir);
            }
            return Ok(EXIT_CDP_ERROR);
        }
        Err(e) => {
            eprintln!("ffmpeg render error: {e}");
            if !keep_frames {
                let _ = std::fs::remove_dir_all(&tmp_dir);
            }
            return Ok(EXIT_CDP_ERROR);
        }
    }

    // Cleanup temp frames unless --keep-frames.
    if !keep_frames {
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    let size_kb = std::fs::metadata(&out_gif)
        .map(|m| m.len() / 1024)
        .unwrap_or(0);
    println!("✓ {} ({}KB, {} frames)", out_gif, size_kb, frame);
    Ok(EXIT_OK)
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/// Returns current Unix time in milliseconds. Used for unique temp file names.
fn unix_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// Probe for ffmpeg on PATH by running `ffmpeg -version`.
fn ffmpeg_available() -> bool {
    std::process::Command::new("ffmpeg")
        .arg("-version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Last few lines of an ffmpeg stderr capture, for surfacing in our own
/// error output. ffmpeg's real failure reason (filter errors, codec issues,
/// "Internal bug" scheduler crashes) is always on stderr, several dozen
/// lines in — the exit code alone tells the user nothing actionable.
fn stderr_tail(bytes: &[u8]) -> String {
    const MAX_LINES: usize = 12;
    let text = String::from_utf8_lossy(bytes);
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    let start = lines.len().saturating_sub(MAX_LINES);
    lines[start..].join("\n")
}

/// Probe for ffprobe on PATH. Bundled with ffmpeg on Homebrew and the Debian/
/// Ubuntu `ffmpeg` package, but not guaranteed everywhere — frame-size
/// normalization is best-effort and silently skipped without it.
fn ffprobe_available() -> bool {
    std::process::Command::new("ffprobe")
        .arg("-version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Reads a PNG's pixel dimensions via `ffprobe`. Returns `None` on any
/// failure (missing binary, unreadable file, unexpected output) — callers
/// treat that as "skip normalization for this frame" rather than a hard error.
fn probe_png_dims(path: &str) -> Option<(u32, u32)> {
    let out = std::process::Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height",
            "-of",
            "csv=s=x:p=0",
            path,
        ])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let (w, h) = text.trim().split_once('x')?;
    Some((w.parse().ok()?, h.parse().ok()?))
}

/// Pads/letterboxes every frame after the first to match the first frame's
/// canvas size, in place. A GIF recording captures the *active* browser
/// viewport after each step — on the user's real, shared browser session
/// that viewport can change size mid-recording. ffmpeg's image2 demuxer
/// tolerates a size change between frames but ffmpeg 8's filter scheduler
/// does not (see the call site for the crash it triggers), so we remove the
/// mismatch before ffmpeg ever decodes the sequence.
///
/// Best-effort: if `ffprobe` isn't on PATH, or a probe/resize fails for any
/// individual frame, that frame is left untouched and ffmpeg is left to
/// sort it out (same behavior as before this fix existed).
fn normalize_frame_dims(frame_paths: &[String]) {
    if !ffprobe_available() {
        return;
    }
    let Some((target_w, target_h)) = frame_paths.first().and_then(|p| probe_png_dims(p)) else {
        return;
    };
    for path in &frame_paths[1..] {
        let Some(dims) = probe_png_dims(path) else {
            continue;
        };
        if dims == (target_w, target_h) {
            continue;
        }
        let tmp = format!("{path}.norm.png");
        let status = std::process::Command::new("ffmpeg")
            .args([
                "-y",
                "-i",
                path,
                "-update",
                "1",
                "-vf",
                &format!(
                    "scale={target_w}:{target_h}:force_original_aspect_ratio=decrease,\
                     pad={target_w}:{target_h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1"
                ),
                &tmp,
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        if matches!(status, Ok(s) if s.success()) {
            let _ = std::fs::rename(&tmp, path);
        } else {
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

#[cfg(test)]
mod chain_batch_tests {
    use super::*;

    #[test]
    fn unsafe_failed_step_inside_batch_is_detected() {
        let data = json!([
            { "cmd": "goto", "ok": true },
            { "cmd": "click", "ok": false, "retry": "unsafe" }
        ]);
        assert!(batch_has_unsafe_failure(&data));
    }

    #[test]
    fn typed_exit_keeps_only_stale_and_ambiguous() {
        assert_eq!(typed_exit(&json!({ "exitCode": 6 })), Some(6));
        assert_eq!(typed_exit(&json!({ "exitCode": 7 })), Some(7));
        assert_eq!(typed_exit(&json!({ "exitCode": 4 })), None);
        assert_eq!(typed_exit(&json!({ "error": "x" })), None);
    }

    #[test]
    fn safe_or_ok_steps_are_not_unsafe() {
        let data = json!([
            { "cmd": "click", "ok": false, "retry": "safe" },
            { "cmd": "click", "ok": true, "retry": "unsafe" }
        ]);
        assert!(!batch_has_unsafe_failure(&data));
        assert!(!batch_has_unsafe_failure(&json!({})));
    }

    #[test]
    fn one_daemon_log_per_state_file() {
        use std::path::Path;
        assert_eq!(
            daemon_log_for(Path::new("/repo/.ghax/ghax.json")),
            Path::new("/repo/.ghax/ghax-daemon.log")
        );
        assert_eq!(
            daemon_log_for(Path::new("/tmp/ghax-a.json")),
            Path::new("/tmp/ghax-a-daemon.log")
        );
        assert_eq!(
            daemon_log_for(Path::new("/tmp/agent")),
            Path::new("/tmp/agent-daemon.log")
        );
    }
}

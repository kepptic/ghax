//! `ghax qa` — multi-URL quality-assurance runner.
//!
//! Mirrors `cmdQa()` in `src/cli.ts` exactly. For each URL the command:
//!   1. Navigates via the `goto` RPC.
//!   2. Waits 500 ms for SPA hydration.
//!   3. Takes a snapshot and counts refs.
//!   4. Optionally screenshots the page.
//!   5. Pulls the console + network buffers, filtering to entries since
//!      page-load started.
//!   6. With `--accessibility [--tags ...]`, runs the `accessibility` RPC
//!      (axe-core) on the loaded page and keeps a per-impact summary.
//!   7. Aggregates into a `QaReport` JSON that matches the TS shape
//!      byte-for-byte (so downstream tools that parse the report don't break).
//!
//! URL sources (in order, same as TS):
//!   1. `--urls a,b,c`     (comma-joined)
//!   2. `--url <u>`        (repeatable — recovered from `parsed.raw`)
//!   3. Positional args that look like URLs
//!   4. `--crawl <root>`   (sitemap.xml if present, else BFS link crawl)

use crate::args::Parsed;
use crate::dispatch::{EXIT_ASSERT, EXIT_CDP_ERROR, EXIT_OK, EXIT_USAGE};
use crate::rpc;
use crate::state::{self, Config};
use anyhow::Result;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::process::Command;
use std::time::Duration;

use crate::qa_common::{
    ConsoleErrorEntry, FailedRequestEntry, console_errors_since, failed_requests_since,
};

// ── JSON report types ──────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct QaPageReport {
    url: String,
    final_url: String,
    title: String,
    load_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    screenshot_path: Option<String>,
    ref_count: u64,
    console_errors: Vec<ConsoleErrorEntry>,
    failed_requests: Vec<FailedRequestEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    accessibility: Option<QaAccessibility>,
}

/// Per-page summary of an `accessibility` audit (only with `--accessibility`).
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct QaAccessibility {
    /// Violated rules per impact: critical, serious, moderate, minor, unknown.
    violations: serde_json::Map<String, Value>,
    /// Up to 5 violated rule ids, most severe first.
    top_rules: Vec<String>,
    incomplete: u64,
    /// True when a serious or critical rule was violated.
    failed: bool,
    /// Frames the audit could not reach (cross-origin or detached), with reasons.
    skipped_frames: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

const IMPACTS: [&str; 5] = ["critical", "serious", "moderate", "minor", "unknown"];

fn zero_violations() -> serde_json::Map<String, Value> {
    IMPACTS
        .iter()
        .map(|k| ((*k).to_string(), Value::from(0u64)))
        .collect()
}

fn summarize_accessibility(data: &Value) -> QaAccessibility {
    let mut counts = [0u64; 5];
    let mut rules: Vec<(usize, String)> = Vec::new();
    for v in data
        .get("violations")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let impact = v.get("impact").and_then(Value::as_str).unwrap_or("unknown");
        let rank = IMPACTS.iter().position(|i| *i == impact).unwrap_or(4);
        counts[rank] += 1;
        if let Some(id) = v.get("id").and_then(Value::as_str) {
            rules.push((rank, id.to_string()));
        }
    }
    rules.sort_by_key(|(rank, _)| *rank);
    QaAccessibility {
        violations: IMPACTS
            .iter()
            .zip(counts)
            .map(|(k, n)| ((*k).to_string(), Value::from(n)))
            .collect(),
        top_rules: rules.into_iter().take(5).map(|(_, id)| id).collect(),
        incomplete: data
            .pointer("/counts/incomplete")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        failed: data.get("failed").and_then(Value::as_bool).unwrap_or(false),
        skipped_frames: data
            .get("skippedFrames")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        error: None,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct QaReport {
    started_at: String,
    duration_ms: u64,
    urls_attempted: usize,
    urls_ok: usize,
    pages: Vec<QaPageReport>,
}

// ── Helpers ────────────────────────────────────────────────────────────────

/// Extract all values for a repeatable `--flag` from `raw` argv, matching
/// TS: `argv[i] === '--url' && argv[i+1]` plus `--url=<value>`.
pub(crate) fn collect_repeated_flag<'a>(raw: &'a [String], flag: &str) -> Vec<&'a str> {
    let long = format!("--{flag}");
    let prefix = format!("--{flag}=");
    let mut out = Vec::new();
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == long {
            if let Some(val) = raw.get(i + 1)
                && !val.starts_with('-')
            {
                out.push(val.as_str());
                i += 2;
                continue;
            }
        } else if let Some(val) = raw[i].strip_prefix(&prefix) {
            out.push(val);
        }
        i += 1;
    }
    out
}

use crate::time_util::{iso_now, now_ms};

/// Sanitise a URL for use as a PNG filename (matches TS impl).
fn safe_filename(url: &str) -> String {
    let stripped = url
        .trim_start_matches("https://")
        .trim_start_matches("http://");
    let sanitised: String = stripped
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    sanitised.chars().take(80).collect()
}

/// Fetch and parse `<loc>...</loc>` entries from a sitemap.xml.
fn fetch_sitemap(url: &str) -> Result<Vec<String>> {
    let client = crate::http::client_builder()
        .timeout(Duration::from_secs(5))
        .build()?;
    let Ok(resp) = client.get(url).send() else {
        return Ok(vec![]);
    };
    if !resp.status().is_success() {
        return Ok(vec![]);
    }
    let Ok(body) = resp.text() else {
        return Ok(vec![]);
    };
    // Regex-free extraction of <loc>...</loc> values (matches TS `body.matchAll`).
    let mut out = Vec::new();
    let mut rest = body.as_str();
    while let Some(start) = rest.find("<loc>") {
        rest = &rest[start + 5..];
        if let Some(end) = rest.find("</loc>") {
            let loc = rest[..end].trim();
            if !loc.is_empty() {
                out.push(loc.to_string());
            }
            rest = &rest[end + 6..];
        } else {
            break;
        }
    }
    Ok(out)
}

/// BFS link crawl from `root`, staying within `origin`. Fallback when no sitemap.
fn scrape_links(url: &str, origin: &str) -> Result<Vec<String>> {
    let client = crate::http::client_builder()
        .timeout(Duration::from_secs(8))
        .user_agent("ghax-qa-crawler/0.4")
        .build()?;
    let Ok(resp) = client.get(url).send() else {
        return Ok(vec![]);
    };
    if !resp.status().is_success() {
        return Ok(vec![]);
    }
    let Ok(html) = resp.text() else {
        return Ok(vec![]);
    };
    // Extract href= attributes from <a> tags.
    let mut hrefs: HashSet<String> = HashSet::new();
    let mut rest = html.as_str();
    while let Some(a_pos) = find_ci(rest, "<a ") {
        rest = &rest[a_pos + 3..];
        let tag_end = rest.find('>').unwrap_or(rest.len());
        let tag = &rest[..tag_end];
        if let Some(href) = extract_href(tag)
            && !href.starts_with('#')
        {
            // Resolve relative href against base URL.
            if let Some(abs) = resolve_url(url, &href) {
                // Only keep same-origin, strip fragments.
                let no_frag = abs.split('#').next().unwrap_or(&abs).to_string();
                if no_frag.starts_with(origin) {
                    hrefs.insert(no_frag);
                }
            }
        }
        rest = &rest[tag_end..];
    }
    Ok(hrefs.into_iter().collect())
}

fn find_ci(s: &str, needle: &str) -> Option<usize> {
    let s_lower = s.to_lowercase();
    let n_lower = needle.to_lowercase();
    s_lower.find(&n_lower)
}

fn extract_href(tag: &str) -> Option<String> {
    // Find href="..." or href='...'
    let lower = tag.to_lowercase();
    let pos = lower.find("href=")?;
    let after = &tag[pos + 5..];
    let (quote, after) = if let Some(rest) = after.strip_prefix('"') {
        ('"', rest)
    } else {
        ('\'', after.strip_prefix('\'')?)
    };
    let end = after.find(quote).unwrap_or(after.len());
    let href = after[..end].trim().to_string();
    if href.is_empty() { None } else { Some(href) }
}

fn resolve_url(base: &str, href: &str) -> Option<String> {
    url::Url::parse(base)
        .ok()?
        .join(href)
        .ok()
        .map(|u| u.to_string())
}

/// Crawl URLs under `root`: sitemap first, BFS fallback.
fn crawl_urls(root: &str, depth: usize, limit: usize) -> Result<Vec<String>> {
    // Derive origin (scheme + host) from root.
    let origin = {
        let Some((before, after)) = root.split_once("://") else {
            return Ok(vec![]);
        };
        let host = after.split('/').next().unwrap_or(after);
        format!("{before}://{host}")
    };

    let sitemap_url = format!("{origin}/sitemap.xml");
    let sitemap = fetch_sitemap(&sitemap_url)?;
    if !sitemap.is_empty() {
        let mut found: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        for u in sitemap {
            // Keep only same-origin URLs.
            if u.starts_with(&origin) && seen.insert(u.clone()) {
                found.push(u);
            }
            if found.len() >= limit {
                break;
            }
        }
        return Ok(found);
    }

    // BFS fallback.
    struct QueueItem {
        url: String,
        d: usize,
    }
    let mut queue: std::collections::VecDeque<QueueItem> = std::collections::VecDeque::new();
    queue.push_back(QueueItem {
        url: root.to_string(),
        d: 0,
    });
    let mut visited: HashSet<String> = HashSet::new();
    let mut found: Vec<String> = Vec::new();

    while let Some(item) = queue.pop_front() {
        if found.len() >= limit {
            break;
        }
        if visited.contains(&item.url) {
            continue;
        }
        visited.insert(item.url.clone());
        found.push(item.url.clone());

        if item.d < depth {
            let links = scrape_links(&item.url, &origin)?;
            for link in links {
                if !visited.contains(&link) {
                    queue.push_back(QueueItem {
                        url: link,
                        d: item.d + 1,
                    });
                }
                if found.len() + queue.len() >= limit {
                    break;
                }
            }
        }
    }
    Ok(found.into_iter().take(limit).collect())
}

// ── Main entry point ───────────────────────────────────────────────────────

pub fn cmd_qa(cfg: &Config, parsed: &Parsed) -> Result<i32> {
    // ── Collect URLs ──
    let mut urls: Vec<String> = Vec::new();

    // 1. --urls a,b,c
    if let Some(Value::String(s)) = parsed.flags.get("urls") {
        for part in s.split(',') {
            let trimmed = part.trim();
            if !trimmed.is_empty() {
                urls.push(trimmed.to_string());
            }
        }
    }

    // 2. Repeatable --url (recovered from raw argv).
    for val in collect_repeated_flag(&parsed.raw, "url") {
        urls.push(val.to_string());
    }

    // 3. Positional args that look like URLs.
    for p in &parsed.positional {
        if p.starts_with("http://") || p.starts_with("https://") {
            urls.push(p.clone());
        }
    }

    // 4. --crawl <root>
    let crawl_root = parsed
        .flags
        .get("crawl")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let crawl_depth = parsed
        .flags
        .get("depth")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(1);
    let crawl_limit = parsed
        .flags
        .get("limit")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(20);

    if let Some(ref root) = crawl_root {
        let crawled = crawl_urls(root, crawl_depth, crawl_limit)?;
        println!("crawl discovered {} URLs under {}", crawled.len(), root);
        urls.extend(crawled);
    }

    if urls.is_empty() {
        eprintln!(
            "Usage: ghax qa --url <u> [--url <u> ...] [--out <report.json>] [--screenshots <dir>]"
        );
        eprintln!("       ghax qa --urls a.com,b.com");
        eprintln!("       ghax qa --crawl https://example.com [--depth 1] [--limit 20]");
        return Ok(EXIT_USAGE);
    }

    // Dedupe while preserving order (mirrors TS Set + push pattern).
    let mut seen: HashSet<String> = HashSet::new();
    let urls: Vec<String> = urls
        .into_iter()
        .filter(|u| seen.insert(u.clone()))
        .collect();

    // ── Options ──
    let out_path = parsed
        .flags
        .get("out")
        .and_then(|v| v.as_str())
        .unwrap_or("/tmp/ghax-qa-report.json")
        .to_string();
    let no_screenshots = matches!(parsed.flags.get("no-screenshots"), Some(Value::Bool(true)));
    let shots_dir: Option<String> = if no_screenshots {
        None
    } else {
        Some(
            parsed
                .flags
                .get("screenshots")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| format!("/tmp/ghax-qa-shots-{}", now_ms())),
        )
    };
    let annotate = matches!(parsed.flags.get("annotate"), Some(Value::Bool(true)));
    let gif_out = parsed
        .flags
        .get("gif")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let accessibility = matches!(parsed.flags.get("accessibility"), Some(Value::Bool(true)));
    let a11y_tags = parsed.flags.get("tags").cloned();
    if a11y_tags.is_some() && !accessibility {
        eprintln!("qa: --tags only applies with --accessibility");
        return Ok(EXIT_USAGE);
    }
    let a11y_opts = match &a11y_tags {
        Some(t) => json!({ "tags": t }),
        None => json!({}),
    };

    if let Some(ref dir) = shots_dir {
        std::fs::create_dir_all(dir).ok();
    }

    // ── Daemon ──
    let port = state::require_daemon(cfg)?;

    let started_ms = now_ms();
    let started_at = iso_now();
    let mut report = QaReport {
        started_at,
        duration_ms: 0,
        urls_attempted: urls.len(),
        urls_ok: 0,
        pages: Vec::new(),
    };

    for url in &urls {
        eprintln!("→ {url}");
        let page_start = now_ms();

        // ── Navigate ──
        let nav_result = rpc::call(port, "goto", json!([url]), json!({}));
        let page_entry = match nav_result {
            Err(e) => {
                eprintln!("  ✗ {}", e);
                QaPageReport {
                    url: url.clone(),
                    final_url: url.clone(),
                    title: String::new(),
                    load_ms: now_ms() - page_start,
                    screenshot_path: None,
                    ref_count: 0,
                    console_errors: vec![ConsoleErrorEntry {
                        text: format!("[qa] {e}"),
                        url: None,
                    }],
                    failed_requests: vec![],
                    accessibility: None,
                }
            }
            Ok(nav) => {
                // Wait 500 ms for SPA hydration (matches TS).
                std::thread::sleep(Duration::from_millis(500));

                let final_url = nav
                    .get("url")
                    .and_then(|v| v.as_str())
                    .unwrap_or(url.as_str())
                    .to_string();
                let title = nav
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();

                // ── Snapshot ──
                let snap_opts = if annotate {
                    json!({ "interactive": true, "annotate": true })
                } else {
                    json!({ "interactive": true })
                };
                let snap_res =
                    rpc::call(port, "snapshot", json!([]), snap_opts).unwrap_or(Value::Null);
                // `totalRefs` since the snapshot cap: `count` is only what was printed.
                let ref_count = snap_res
                    .get("totalRefs")
                    .or_else(|| snap_res.get("count"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let annotated_path = snap_res
                    .get("annotatedPath")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);

                // ── Screenshot ──
                let mut screenshot_path: Option<String> = None;
                if let Some(ref dir) = shots_dir {
                    let safe = safe_filename(url);
                    let path = if annotate {
                        annotated_path
                            .clone()
                            .unwrap_or_else(|| format!("{dir}/{safe}.png"))
                    } else {
                        format!("{dir}/{safe}.png")
                    };
                    if !annotate {
                        let _ = rpc::call(
                            port,
                            "screenshot",
                            json!([]),
                            json!({ "path": path, "fullPage": true }),
                        );
                    }
                    screenshot_path = Some(path);
                }

                // ── Accessibility (opt-in) ──
                let a11y = if accessibility {
                    match rpc::call(port, "accessibility", json!([]), a11y_opts.clone()) {
                        Ok(data) => Some(summarize_accessibility(&data)),
                        Err(e) => {
                            // A usage error (bad --tags) is the same on every page: stop.
                            if let Some(re) = e.downcast_ref::<rpc::RpcError>()
                                && re.exit_code == Some(2)
                            {
                                eprintln!("qa: {re}");
                                return Ok(2);
                            }
                            Some(QaAccessibility {
                                violations: zero_violations(),
                                error: Some(e.to_string()),
                                ..Default::default()
                            })
                        }
                    }
                } else {
                    None
                };

                let console_errors = console_errors_since(port, page_start, 200);
                let failed_requests = failed_requests_since(port, page_start, 500);

                let err_tag = if console_errors.is_empty() {
                    String::new()
                } else {
                    format!(", {} console errors", console_errors.len())
                };
                let net_tag = if failed_requests.is_empty() {
                    String::new()
                } else {
                    format!(", {} failed requests", failed_requests.len())
                };
                let a11y_tag = match &a11y {
                    Some(a) if a.error.is_some() => ", accessibility audit failed".to_string(),
                    Some(a) => format!(
                        ", accessibility: {} critical, {} serious{}",
                        a.violations["critical"],
                        a.violations["serious"],
                        if a.skipped_frames.is_empty() {
                            String::new()
                        } else {
                            format!(", {} frames not audited", a.skipped_frames.len())
                        }
                    ),
                    None => String::new(),
                };
                let a11y_errored = a11y.as_ref().is_some_and(|a| a.error.is_some());
                eprintln!(
                    "  {} {ref_count} refs{err_tag}{net_tag}{a11y_tag}",
                    if a11y_errored { "✗" } else { "✓" }
                );

                QaPageReport {
                    url: url.clone(),
                    final_url,
                    title,
                    load_ms: now_ms() - page_start,
                    screenshot_path,
                    ref_count,
                    console_errors,
                    failed_requests,
                    accessibility: a11y,
                }
            }
        };

        // Mirror TS: `report.urlsOk++` inside the try block (only on nav success).
        // The error branch inserts a `[qa] <message>` console error — use that
        // as the sentinel, matching exactly what the TS `catch` block does.
        let had_nav_error = page_entry
            .console_errors
            .iter()
            .any(|e| e.text.starts_with("[qa] "));
        let a11y_audit_failed = page_entry
            .accessibility
            .as_ref()
            .is_some_and(|a| a.error.is_some());
        if !had_nav_error && !a11y_audit_failed {
            report.urls_ok += 1;
        }
        report.pages.push(page_entry);
    }

    report.duration_ms = now_ms() - started_ms;

    // ── Write report ──
    let json_str = serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".to_string());
    std::fs::write(&out_path, &json_str)?;
    eprintln!("\nReport → {out_path}");
    eprintln!(
        "  {}/{} pages ok, {}ms total",
        report.urls_ok, report.urls_attempted, report.duration_ms
    );
    let total_console = report
        .pages
        .iter()
        .map(|p| p.console_errors.len())
        .sum::<usize>();
    let total_net = report
        .pages
        .iter()
        .map(|p| p.failed_requests.len())
        .sum::<usize>();
    if total_console > 0 {
        eprintln!("  {total_console} console errors across all pages");
    }
    if total_net > 0 {
        eprintln!("  {total_net} failed requests across all pages");
    }

    // ── Optional GIF ──
    if let (Some(gif_path), Some(dir)) = (&gif_out, &shots_dir) {
        let ffmpeg_ok = Command::new("ffmpeg")
            .arg("-version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !ffmpeg_ok {
            eprintln!("  (skipping --gif: ffmpeg not on PATH)");
        } else {
            let pattern = format!("{dir}/*.png");
            let result = Command::new("ffmpeg")
                .args([
                    "-y",
                    "-framerate",
                    "1",
                    "-pattern_type",
                    "glob",
                    "-i",
                    &pattern,
                    "-vf",
                    "scale=1024:-1:flags=lanczos",
                    "-loop",
                    "0",
                    gif_path.as_str(),
                ])
                .output();
            match result {
                Ok(out) if out.status.success() => eprintln!("  GIF → {gif_path}"),
                Ok(out) => {
                    let stderr = String::from_utf8_lossy(&out.stderr);
                    let tail: String = stderr
                        .lines()
                        .rev()
                        .take(3)
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev()
                        .collect::<Vec<_>>()
                        .join(" | ");
                    eprintln!("  ffmpeg failed: {tail}");
                }
                Err(e) => eprintln!("  ffmpeg error: {e}"),
            }
        }
    }

    let a11y_failed = report
        .pages
        .iter()
        .filter_map(|p| p.accessibility.as_ref())
        .filter(|a| a.failed)
        .count();
    let a11y_errored = report
        .pages
        .iter()
        .filter_map(|p| p.accessibility.as_ref())
        .any(|a| a.error.is_some());
    if a11y_failed > 0 {
        eprintln!("  {a11y_failed} pages with serious/critical accessibility violations");
    }
    if a11y_errored {
        eprintln!("  accessibility audit errored on some pages (see report)");
    }

    // Navigation or audit errors win (4); then accessibility failures (1).
    Ok(if report.urls_ok != report.urls_attempted || a11y_errored {
        EXIT_CDP_ERROR
    } else if a11y_failed > 0 {
        EXIT_ASSERT
    } else {
        EXIT_OK
    })
}

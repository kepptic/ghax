//! `ghax fetch <url> --query <q> [--query <q>...] [--top N] [--full]`.
//!
//! `args::parse` keeps only the last value of a repeated flag, so the
//! queries are re-read from argv here and sent as `queries`. The daemon does
//! the loading, ranking and rendering; this prints `rendered` or the JSON.

use anyhow::Result;
use serde_json::Value;

use crate::args::Parsed;
use crate::dispatch::EXIT_OK;
use crate::state::{self, Config};
use crate::{output, rpc};

/// Every `--query <v>` / `--query=<v>` before a `--` terminator.
pub fn collect_queries(raw: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < raw.len() {
        let a = &raw[i];
        if a == "--" {
            break;
        }
        if let Some(v) = a.strip_prefix("--query=") {
            out.push(v.to_string());
        } else if a == "--query"
            && let Some(next) = raw.get(i + 1)
            && !next.starts_with('-')
        {
            out.push(next.clone());
            i += 1;
        }
        i += 1;
    }
    out
}

pub fn cmd_fetch(cfg: &Config, parsed: &Parsed) -> Result<i32> {
    let port = state::require_daemon(cfg)?;
    let mut opts = parsed.opts_without_json();
    if let Value::Object(m) = &mut opts {
        m.remove("query");
        m.insert(
            "queries".into(),
            Value::Array(
                collect_queries(&parsed.raw)
                    .into_iter()
                    .map(Value::String)
                    .collect(),
            ),
        );
    }
    let data = rpc::call(port, "fetch", parsed.positional_value(), opts)?;
    if parsed.json() {
        output::print(&data, true);
    } else {
        let rendered = data.get("rendered").cloned().unwrap_or(Value::Null);
        output::print(&rendered, false);
    }
    Ok(EXIT_OK)
}

#[cfg(test)]
mod tests {
    use super::collect_queries;

    fn v(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn repeated_and_equals_forms() {
        let raw = v(&[
            "https://x",
            "--query",
            "install mac",
            "--query=proxy",
            "--top",
            "2",
        ]);
        assert_eq!(collect_queries(&raw), v(&["install mac", "proxy"]));
    }

    #[test]
    fn stops_at_terminator_and_skips_flag_values() {
        let raw = v(&["--query", "--full", "--", "--query", "x"]);
        assert!(collect_queries(&raw).is_empty());
    }
}

//! Which flags each verb takes. `args::parse` accepts anything, so a mistyped
//! or made-up flag used to be dropped and the verb ran without it. `check`
//! runs before a state file is resolved: a bad command line does nothing.
//!
//! Adding a flag to a verb means adding it here (kebab-case; `normalize`
//! rewrites the camelCase spelling to it before any verb parses its flags) and to `help.rs`. A test below fails when a flag
//! shown in the help text is missing here.

/// Taken by every verb.
const GLOBAL: &[&str] = &["json", "trace", "help"];

const ATTACH: &[&str] = &[
    "port",
    "browser",
    "launch",
    "extension",
    "control-active",
    "pair",
    "timeout",
    "bridge-port",
    "headless",
    "load-extension",
    "data-dir",
    "capture-bodies",
    "downloads-dir",
    "verbose",
    "name",
    "takeover",
    "ephemeral",
];

/// `None` for a verb that doesn't exist (dispatch reports that).
fn known(verb: &str) -> Option<&'static [&'static str]> {
    Some(match verb {
        "attach" | "restart" => ATTACH,
        "bridge" => &[
            "active", "tab-id", "stop", "ext-path", "timeout", "force", "reset",
        ],
        "tabs" => &["browser", "fields", "filter"],
        "tab" => &["focus", "quiet"],
        "new-tab" | "window" => &["window"],
        "close-tab" | "hover" | "fill" | "upload" => &["force"],
        "fetch" => &["query", "full", "top", "timeout"],
        "goto" => &["stable", "quiet", "timeout", "min-nodes"],
        "eval" => &["timeout", "no-wait", "max-bytes"],
        "try" => &["css", "selector", "measure", "shot"],
        "text" => &["selector", "skip", "length", "stable", "no-retry"],
        "screenshot" => &["path", "full-page", "path-only", "region", "scale"],
        "snapshot" => &[
            "interactive",
            "compact",
            "depth",
            "selector",
            "cursor-interactive",
            "annotate",
            "output",
            "max-refs",
            "max-chars",
            "no-cap",
            "grep",
            "context",
            "stable",
            "no-retry",
            "no-dialog-scope",
        ],
        "click" => &[
            "force",
            "button",
            "count",
            "observe",
            "no-observe",
            "observe-ms",
        ],
        "drag" => &["steps", "hold", "mode", "force"],
        "find-el" => &[
            "top",
            "min-score",
            "interactive-only",
            "rerank-cmd",
            "rerank-timeout",
        ],
        "select" => &["index", "by-value"],
        "wait" => &[
            "networkidle",
            "load",
            "stable",
            "quiet",
            "timeout",
            "min-nodes",
        ],
        "responsive" => &["full-page", "prefix"],
        "xpath" => &["limit"],
        "console" => &[
            "errors",
            "last",
            "since",
            "dedup",
            "source-maps",
            "tab",
            "all",
            "follow",
        ],
        "network" => &[
            "pattern", "status", "last", "since", "har", "tab", "all", "follow",
        ],
        "cookies" => &["domain", "url", "path", "all", "values", "has"],
        "auth" => &["out", "domain", "origin", "force"],
        "downloads" => &["last"],
        "ext" => &["wait", "no-inject", "verbose", "errors", "last", "follow"],
        "gesture" => &["on"],
        "chain" => &["report", "stop-on-error", "no-stop-on-error"],
        "batch" => &[
            "report",
            "stop-on-error",
            "no-stop-on-error",
            "auto-snapshot",
            "no-auto-snapshot",
        ],
        "replay" => &["report"],
        "shortcut" => &["var", "desc", "force", "report", "dry-run"],
        "expect" => &[
            "url", "title", "text", "selector", "visible", "hidden", "count", "n", "min", "max",
            "value", "expected", "equals", "eval", "timeout", "report",
        ],
        "qa" => &[
            "url",
            "urls",
            "crawl",
            "depth",
            "limit",
            "out",
            "screenshots",
            "no-screenshots",
            "annotate",
            "gif",
            "accessibility",
            "tags",
        ],
        "profile" => &["duration", "heap", "extension"],
        "accessibility" | "a11y" => &["tags", "url"],
        "perf" => &["wait"],
        "canary" => &["interval", "max", "out", "fail-fast"],
        "ship" => &["message", "no-check", "no-build", "no-pr", "dry-run"],
        "review" => &["base", "diff"],
        "gif" => &["delay", "scale", "keep-frames"],
        "version" => &["full"],
        "update" => &["check", "to", "background-refresh"],
        "status" | "detach" | "ephemeral" | "find" | "new-window" | "back" | "forward"
        | "reload" | "html" | "hit" | "press" | "type" | "viewport" | "diff" | "is" | "box"
        | "storage" | "record" | "diff-state" | "pair" | "shell" => &[],
        _ => return None,
    })
}

const SNAPSHOT_SHORT: &[&str] = &["-i", "-c", "-d", "-s", "-C", "-a", "-o"];
/// These take the next token whatever it looks like (`args::parse_snapshot`).
const SNAPSHOT_SHORT_VALUED: &[&str] = &["-d", "-s", "-o"];

fn kebab(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 2);
    for c in name.chars() {
        if c.is_ascii_uppercase() {
            out.push('-');
        }
        out.push(c.to_ascii_lowercase());
    }
    out
}

/// `--dryRun` becomes `--dry-run`: the verbs read the kebab-case name, so the
/// other spelling must not pass `check` and then be ignored. Values and
/// everything after `--` stay as typed.
pub fn normalize(verb: &str, rest: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(rest.len());
    let mut it = rest.iter();
    while let Some(tok) = it.next() {
        if tok == "--" {
            out.push(tok.clone());
            out.extend(it.cloned());
            break;
        }
        if let Some(long) = tok.strip_prefix("--") {
            out.push(match long.split_once('=') {
                Some((name, value)) => format!("--{}={value}", kebab(name)),
                None => format!("--{}", kebab(long)),
            });
            continue;
        }
        out.push(tok.clone());
        if verb == "snapshot" && SNAPSHOT_SHORT_VALUED.contains(&tok.as_str()) {
            out.extend(it.next().cloned());
        }
    }
    out
}

/// The message for the first flag `verb` doesn't take, if there is one.
/// Reads tokens the way `args::parse` does: `--x` and `-x` are flags, nothing
/// after a `--` terminator is.
pub fn check(verb: &str, rest: &[String]) -> Option<String> {
    let known = known(verb)?;
    let snapshot = verb == "snapshot";
    let mut it = rest.iter().take_while(|a| *a != "--");
    while let Some(tok) = it.next() {
        let ok = if let Some(long) = tok.strip_prefix("--") {
            let name = kebab(long.split('=').next().unwrap_or(long));
            GLOBAL.contains(&name.as_str()) || known.contains(&name.as_str())
        } else if tok.starts_with('-') && tok.len() == 2 {
            if snapshot && SNAPSHOT_SHORT_VALUED.contains(&tok.as_str()) {
                it.next();
            }
            snapshot && SNAPSHOT_SHORT.contains(&tok.as_str())
        } else {
            true
        };
        if !ok {
            let shown = tok.split('=').next().unwrap_or(tok);
            return Some(format!(
                "{verb}: unknown flag {shown}. Nothing was run.\n  See 'ghax {verb} --help'. For a value that starts with a dash, put -- before it."
            ));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bad(verb: &str, args: &[&str]) -> bool {
        let v: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        check(verb, &v).is_some()
    }

    #[test]
    fn unknown_flags_are_refused_and_known_ones_pass() {
        assert!(bad("attach", &["--hlep"]));
        assert!(bad("attach", &["--dry-run"]));
        assert!(bad("ship", &["--dryrun"]));
        assert!(bad("detach", &["-x"]));
        assert!(bad("goto", &["https://example.com", "--new=1"]));
        assert!(!bad("attach", &["--port", "9222", "--name=a", "--json"]));
        assert!(!bad("responsive", &["--fullPage"]));
        assert!(!bad("responsive", &["--full-page"]));
        assert!(!bad("no-such-verb", &["--x"]));
    }

    #[test]
    fn camel_case_becomes_the_name_the_verbs_read() {
        let v = |xs: &[&str]| xs.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            normalize("ship", &v(&["--dryRun", "--message=aB", "cD"])),
            v(&["--dry-run", "--message=aB", "cD"])
        );
        assert_eq!(
            normalize("eval", &v(&["--maxBytes", "9", "--", "--aB"])),
            v(&["--max-bytes", "9", "--", "--aB"])
        );
        assert_eq!(
            normalize("snapshot", &v(&["-s", "--aB"])),
            v(&["-s", "--aB"])
        );
    }

    #[test]
    fn values_are_not_flags() {
        assert!(!bad("eval", &["--", "--i"]));
        assert!(!bad("gesture", &["scroll", "down", "-200"]));
        assert!(!bad("snapshot", &["-i", "-s", "-x", "-o", "/tmp/a.png"]));
        assert!(bad("snapshot", &["-x"]));
        assert!(bad("click", &["-i"]));
    }

    /// Every `--flag` on a verb's own help lines must be accepted by it.
    #[test]
    fn every_documented_flag_is_known() {
        let mut checked = 0;
        for line in crate::help::HELP.lines() {
            let Some(entry) = line.strip_prefix("  ").filter(|l| !l.starts_with(' ')) else {
                continue;
            };
            let verb = entry.split_whitespace().next().unwrap_or("");
            if known(verb).is_none() {
                continue;
            }
            let usage = entry.split("  #").next().unwrap_or(entry);
            for part in usage.split("--").skip(1) {
                let name: String = part
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
                    .collect();
                if name.is_empty() {
                    continue;
                }
                assert!(!bad(verb, &[&format!("--{name}")]), "{verb} --{name}");
                checked += 1;
            }
        }
        assert!(checked > 60, "only {checked} flags checked");
    }
}

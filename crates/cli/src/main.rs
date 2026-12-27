//! ghax — Rust CLI entry point. Dispatches argv to the daemon RPC, plus
//! the medium verbs (attach, canary, qa, review, ship) that layer multi-
//! RPC logic on top. SSE streaming lives in `sse`; the REPL in `shell`.

mod args;
mod attach;
mod auth;
mod bridge;
mod browser_owner;
mod canary;
mod cookies;
mod dispatch;
mod ephemeral;
mod expect;
mod fetch;
mod find_el;
mod help;
mod http;
mod output;
mod profiles;
mod qa;
mod qa_common;
mod review;
mod rpc;
mod shell;
mod ship;
mod shortcuts;
mod small;
mod sse;
mod state;
mod tabs;
mod time_util;
mod update;
mod version;

use std::process::ExitCode;

fn main() -> ExitCode {
    let mut argv: Vec<String> = std::env::args().skip(1).collect();
    // `ghax --trace <verb> ...`: move a leading global flag to just behind
    // the verb (not the end, which could be past a `--` terminator);
    // dispatch::run strips it from there.
    if argv.len() > 1 && argv[0] == "--trace" {
        let flag = argv.remove(0);
        argv.insert(1, flag);
    }
    if argv.is_empty() || matches!(argv[0].as_str(), "--help" | "-h" | "help") {
        // `ghax help attach` is `ghax attach --help`.
        match argv.get(1).filter(|a| !a.starts_with('-')) {
            Some(verb) => print!("{}", help::for_verb(verb)),
            None => print!("{}", help::HELP),
        }
        return ExitCode::from(dispatch::EXIT_OK as u8);
    }
    if matches!(argv[0].as_str(), "--version" | "-V") {
        println!("{}", version::banner());
        return ExitCode::from(dispatch::EXIT_OK as u8);
    }
    let verb = argv[0].clone();
    let rest = argv[1..].to_vec();
    let code = dispatch::run(&verb, &rest);
    ExitCode::from(code.clamp(0, 255) as u8)
}

//! End to end: a help request, an unknown flag or an attach that names no
//! browser must not start a daemon on a browser that happens to be running.
//!
//! The browser is a stand-in that only answers `/json/version`, and the
//! daemon bundle is a stub that leaves a marker and exits. So this never
//! drives a real browser, not even against a build without the fix.
#![cfg(unix)]

use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

/// Serve `/json/version` on a free port of attach's scan range.
fn fake_browser() -> (u16, String) {
    let listener = (9222..=9230)
        .rev()
        .find_map(|p| TcpListener::bind(("127.0.0.1", p)).ok())
        .expect("no free port in 9222-9230");
    let port = listener.local_addr().unwrap().port();
    let url = format!("ws://127.0.0.1:{port}/devtools/browser/fake-{port}");
    let body = format!(
        r#"{{"Browser":"Edg/1.0","Protocol-Version":"1.3","User-Agent":"Mozilla/5.0 Edg/1.0","webSocketDebuggerUrl":"{url}"}}"#
    );
    std::thread::spawn(move || {
        for mut s in listener.incoming().flatten() {
            let mut buf = [0; 1024];
            let _ = s.read(&mut buf);
            let _ = write!(
                s,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    (port, url)
}

struct Sandbox {
    dir: PathBuf,
}

impl Sandbox {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("ghax-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("stub.mjs"),
            "import fs from 'node:fs'; fs.writeFileSync(process.env.STUB_MARKER, 'x'); process.exit(1);",
        )
        .unwrap();
        Sandbox { dir }
    }

    fn state(&self) -> PathBuf {
        self.dir.join("state.json")
    }

    fn marker(&self) -> PathBuf {
        self.dir.join("daemon-started")
    }

    fn ghax(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_ghax"))
            .args(args)
            .current_dir(&self.dir)
            .env("HOME", &self.dir)
            .env("GHAX_STATE_FILE", self.state())
            .env("GHAX_DAEMON_REGISTRY", self.dir.join("daemons"))
            .env("GHAX_DAEMON_BUNDLE", self.dir.join("stub.mjs"))
            .env("GHAX_NO_UPDATE_CHECK", "1")
            .env("STUB_MARKER", self.marker())
            .stdin(Stdio::null())
            .output()
            .unwrap()
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn text(out: &Output) -> String {
    format!(
        "exit {:?}\n{}{}",
        out.status.code(),
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    )
}

fn assert_nothing_ran(s: &Sandbox, args: &[&str], out: &Output) {
    let shown = text(out);
    // Printed just before a daemon is spawned, so this holds without node too.
    assert!(!shown.contains("daemon bundle"), "{args:?} ran: {shown}");
    assert!(
        !Path::new(&s.marker()).exists(),
        "{args:?} started a daemon"
    );
}

#[test]
fn help_after_a_verb_prints_help_only() {
    let _browser = fake_browser();
    let s = Sandbox::new("help");
    for args in [
        &["attach", "--help"][..],
        &["attach", "-h"],
        &["attach", "--port", "9222", "--help"],
        &["help", "attach"],
        &["restart", "--help"],
        &["detach", "--help"],
        &["ship", "--help"],
        &["ext", "reload", "abc", "--help"],
    ] {
        let out = s.ghax(args);
        assert_nothing_ran(&s, args, &out);
        assert_eq!(out.status.code(), Some(0), "{args:?}: {}", text(&out));
        assert!(text(&out).contains("All commands: ghax --help"), "{args:?}");
    }
}

#[test]
fn an_unknown_flag_stops_the_command() {
    let _browser = fake_browser();
    let s = Sandbox::new("flags");
    for args in [
        &["attach", "--hlep"][..],
        &["attach", "-x"],
        &["goto", "https://example.com", "--nope"],
        &["detach", "--nope"],
    ] {
        let out = s.ghax(args);
        assert_nothing_ran(&s, args, &out);
        assert_eq!(out.status.code(), Some(1), "{args:?}: {}", text(&out));
        assert!(text(&out).contains("unknown flag"), "{args:?}");
    }
}

#[test]
fn only_a_named_or_remembered_browser_is_attached() {
    let (port, url) = fake_browser();
    let s = Sandbox::new("bare");
    // Nobody drives it right now; that does not make it ours.
    for args in [
        &["attach"][..],
        &["attach", "--browser", "edge"],
        // --takeover shares a browser you named; it doesn't pick one.
        &["attach", "--takeover"],
        &["attach", "--data-dir", "/tmp/not-its-profile", "--takeover"],
        &["attach", "--data-dir", "/tmp/not-its-profile"],
    ] {
        let out = s.ghax(args);
        assert_nothing_ran(&s, args, &out);
        assert_eq!(out.status.code(), Some(2), "{args:?}: {}", text(&out));
        assert!(
            text(&out).contains(&format!("ghax attach --port {port}")),
            "{args:?} must say how to name it: {}",
            text(&out)
        );
    }

    // Refused before the detach, --takeover or not: the daemon stays attached.
    let me = std::process::id();
    let state = format!(
        r#"{{"pid":{me},"port":1,"browserKind":"chrome","browserUrl":"{url}","cwd":"/","startedAt":"x","version":"x"}}"#
    );
    std::fs::write(s.state(), &state).unwrap();
    for (args, why) in [
        (
            &["restart", "--browser", "edge", "--takeover"][..],
            "Say which edge",
        ),
        (
            &["restart", "--data-dir", "/tmp/not-its-profile"],
            "nothing was restarted",
        ),
        (
            &[
                "restart",
                "--data-dir",
                "/tmp/not-its-profile",
                "--takeover",
            ],
            "nothing was restarted",
        ),
        // Port 1 answers nothing.
        (&["restart", "--port", "1"], "nothing was restarted"),
        (&["restart", "--port", "abc"], "nothing was restarted"),
    ] {
        let out = s.ghax(args);
        assert_nothing_ran(&s, args, &out);
        assert_eq!(out.status.code(), Some(2), "{args:?}: {}", text(&out));
        assert!(text(&out).contains(why), "{args:?}: {}", text(&out));
        assert_eq!(std::fs::read_to_string(s.state()).unwrap(), state);
    }
    std::fs::remove_file(s.state()).unwrap();

    // Named: it goes on to start the daemon (the stub).
    let out = s.ghax(&["attach", "--port", &port.to_string()]);
    assert!(text(&out).contains("daemon bundle"), "{}", text(&out));

    // Remembered from an earlier attach: found again without a name.
    let memory = s.dir.join("state.json.browser");
    std::fs::write(&memory, &url).unwrap();
    let out = s.ghax(&["attach"]);
    assert!(text(&out).contains("daemon bundle"), "{}", text(&out));

    // Another browser on the same port is not the remembered one.
    std::fs::write(&memory, format!("{url}-older")).unwrap();
    let _ = std::fs::remove_file(s.marker());
    let out = s.ghax(&["attach"]);
    assert_nothing_ran(&s, &["attach"], &out);
    assert_eq!(out.status.code(), Some(2), "{}", text(&out));
}

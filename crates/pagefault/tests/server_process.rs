//! The `pagefault-server` binary as a child process: `--version`, what it
//! refuses to start with, the bearer token, and graceful shutdown when stdin
//! closes or the watched parent process exits.

use pagefault::graph::GraphStore;
use pagefault::sqlite::SqliteStore;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const KEY: &str = "test-key";

/// A fresh, unique folder under the system temp dir, removed on drop.
struct TempDir(PathBuf);
impl TempDir {
    fn new(tag: &str) -> Self {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let p = std::env::temp_dir().join(format!("pagefault-test-{tag}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&p).unwrap();
        TempDir(p)
    }
    fn db(&self) -> PathBuf {
        self.0.join("pagefault.db")
    }
    fn files(&self) -> Vec<String> {
        std::fs::read_dir(&self.0).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect()
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The server binary with none of the caller's server settings in its environment.
fn server() -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_pagefault-server"));
    for (k, _) in std::env::vars_os() {
        let k = k.to_string_lossy().into_owned();
        if k.starts_with("PAGEFAULT_") || k == "PORT" {
            c.env_remove(k);
        }
    }
    c
}

/// A server on a free loopback port with a SQLite file in `dir`. Returns the
/// child and its address once it is listening.
fn start(dir: &TempDir, configure: impl FnOnce(&mut Command)) -> (Child, String) {
    let mut c = server();
    c.args(["--host", "127.0.0.1", "--port", "0", "--store", "sqlite", "--db"])
        .arg(dir.db())
        .env("PAGEFAULT_API_KEY", KEY)
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    configure(&mut c);
    let mut child = c.spawn().unwrap();
    let (tx, rx) = mpsc::channel();
    let stderr = child.stderr.take().unwrap();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            eprintln!("server: {line}");
            if let Some(rest) = line.strip_prefix("pagefault listening on ") {
                let _ = tx.send(rest.split(' ').next().unwrap_or_default().to_string());
            }
        }
    });
    match rx.recv_timeout(Duration::from_secs(30)) {
        Ok(addr) => (child, addr),
        Err(_) => {
            let _ = child.kill();
            panic!("server did not start listening");
        }
    }
}

/// One HTTP/1.1 request on a fresh connection; returns the status and the
/// body parsed as JSON (Null when it is not JSON).
fn http(addr: &str, method: &str, path: &str, token: Option<&str>, body: Option<Value>) -> (u16, Value) {
    let mut stream = TcpStream::connect(addr).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    let body = body.map(|b| b.to_string()).unwrap_or_default();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Length: {}\r\n", body.len());
    if !body.is_empty() {
        req.push_str("Content-Type: application/json\r\n");
    }
    if let Some(t) = token {
        req.push_str(&format!("Authorization: Bearer {t}\r\n"));
    }
    req.push_str("\r\n");
    req.push_str(&body);
    stream.write_all(req.as_bytes()).unwrap();
    let mut raw = String::new();
    stream.read_to_string(&mut raw).unwrap();
    let (head, rest) = raw.split_once("\r\n\r\n").expect("an HTTP response");
    let status: u16 = head.split(' ').nth(1).unwrap().parse().unwrap();
    (status, serde_json::from_str(rest).unwrap_or(Value::Null))
}

/// Wait up to `secs` for the child to exit; kill it and fail otherwise.
fn wait_exit(child: &mut Child, secs: u64) -> std::process::ExitStatus {
    let deadline = Instant::now() + Duration::from_secs(secs);
    loop {
        if let Some(st) = child.try_wait().unwrap() {
            return st;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("server still running after {secs} s");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn version_prints_crate_version() {
    for flag in ["--version", "-V"] {
        let out = server().arg(flag).output().unwrap();
        assert!(out.status.success(), "{flag}");
        assert_eq!(String::from_utf8_lossy(&out.stdout), format!("pagefault {}\n", env!("CARGO_PKG_VERSION")));
    }
}

#[test]
fn refuses_to_start_without_a_token_or_off_loopback() {
    let dir = TempDir::new("refuse");
    let no_key = server().args(["--port", "0", "--db"]).arg(dir.db()).stdin(Stdio::null()).output().unwrap();
    assert!(!no_key.status.success());
    assert!(String::from_utf8_lossy(&no_key.stderr).contains("PAGEFAULT_API_KEY"));
    let wide = server().args(["--host", "0.0.0.0", "--port", "0", "--db"]).arg(dir.db()).env("PAGEFAULT_API_KEY", KEY).stdin(Stdio::null()).output().unwrap();
    assert!(!wide.status.success());
    assert!(String::from_utf8_lossy(&wide.stderr).contains("loopback"));
    assert!(dir.files().is_empty(), "nothing was written: {:?}", dir.files());
}

#[test]
fn every_v1_route_needs_the_token() {
    let dir = TempDir::new("token");
    let (mut child, addr) = start(&dir, |c| {
        c.stdin(Stdio::null());
    });
    assert_eq!(http(&addr, "GET", "/healthz", None, None).0, 200);
    let new = json!({"repo": "acme/api"});
    assert_eq!(http(&addr, "POST", "/v1/sessions", None, Some(new.clone())).0, 401);
    assert_eq!(http(&addr, "POST", "/v1/sessions", Some("wrong-key"), Some(new.clone())).0, 401);
    assert_eq!(http(&addr, "GET", "/v1/repos/acme/memory", None, None).0, 401);
    let (status, body) = http(&addr, "POST", "/v1/sessions", Some(KEY), Some(new));
    assert_eq!(status, 200);
    assert!(body["session_id"].is_string());
    let _ = child.kill();
    let _ = child.wait();
}

#[test]
fn exits_cleanly_when_stdin_closes() {
    let dir = TempDir::new("stdin-eof");
    let (mut child, addr) = start(&dir, |c| {
        c.env("PAGEFAULT_EXIT_ON_STDIN_EOF", "1").stdin(Stdio::piped());
    });

    // Learn from one session so the server writes to the SQLite file.
    {
        let post = |path: &str, body: Value| -> Value {
            let (status, v) = http(&addr, "POST", path, Some(KEY), Some(body));
            assert_eq!(status, 200, "{path}");
            v
        };
        let id = post("/v1/sessions", json!({"repo": "acme/api", "root": "/repo"}))["session_id"].as_str().unwrap().to_string();
        let events = json!({"events": [
            {"tool": "bash", "args": {"command": "pytest tests/test_auth.py"}, "output": "File \"/repo/src/auth.py\", line 12\nKeyError: 'bob'", "is_error": true},
            {"tool": "read", "args": {"path": "/repo/src/auth.py"}, "output": "def login(user):\n    return USERS[user]\n"},
            {"tool": "edit", "args": {"path": "/repo/src/auth.py"}, "output": "ok"},
            {"tool": "bash", "args": {"command": "pytest tests/test_auth.py"}, "output": "1 passed"}
        ]});
        post(&format!("/v1/sessions/{id}/events"), events);
        post(&format!("/v1/sessions/{id}/end"), json!({"resolved": true}));
    }

    // The parent goes away: its end of the pipe closes.
    drop(child.stdin.take());
    let st = wait_exit(&mut child, 10);
    assert!(st.success(), "exit status {st}");

    // The store was closed: the WAL is checkpointed into the one database file.
    assert_eq!(dir.files(), vec!["pagefault.db".to_string()]);
    let conn = rusqlite::Connection::open(dir.db()).unwrap();
    let check: String = conn.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap();
    assert_eq!(check, "ok");
    drop(conn);
    let st = SqliteStore::open(dir.db()).unwrap().load_space(0).unwrap().expect("learned state persisted");
    assert!(!st.ents.is_empty(), "entities persisted");
    assert!(st.weights.iter().any(|(repo, _)| repo == "acme/api"), "weights persisted");
}

#[test]
fn keeps_running_with_stdin_closed_when_not_asked() {
    let dir = TempDir::new("stdin-default");
    let (mut child, _) = start(&dir, |c| {
        c.stdin(Stdio::null());
    });
    std::thread::sleep(Duration::from_secs(1));
    let still_running = child.try_wait().unwrap().is_none();
    let _ = child.kill();
    let _ = child.wait();
    assert!(still_running, "server exited without PAGEFAULT_EXIT_ON_STDIN_EOF");
}

#[cfg(unix)]
#[test]
fn exits_cleanly_when_parent_pid_exits() {
    let dir = TempDir::new("parent-pid");
    let mut parent = Command::new("sleep").arg("60").spawn().unwrap();
    let pid = parent.id().to_string();
    let (mut child, _) = start(&dir, |c| {
        c.args(["--parent-pid", &pid]).stdin(Stdio::null());
    });
    std::thread::sleep(Duration::from_millis(500));
    assert!(child.try_wait().unwrap().is_none(), "server exited while the parent was alive");
    parent.kill().unwrap();
    parent.wait().unwrap();
    let st = wait_exit(&mut child, 10);
    assert!(st.success(), "exit status {st}");
    assert_eq!(dir.files(), vec!["pagefault.db".to_string()]);
}

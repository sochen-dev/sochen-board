//! pagefault-server: the compaction API over HTTP, for one app on this computer.
//!
//! It binds a loopback address only, refuses every /v1 request without the
//! bearer token it was started with, keeps its memory in one SQLite file and
//! makes no outbound connections.
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Json, Response};
use axum::routing::{get, post};
use axum::Router;
use clap::Parser;
use pagefault::adapter::ToolEvent;
use pagefault::graph::{GraphStore, MemStore};
use pagefault::model::Step;
use pagefault::service::Service;
use pagefault::sim::SimCfg;
use pagefault::sqlite::SqliteStore;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

#[derive(Parser, Clone)]
#[command(version)]
struct Args {
    #[arg(long, env = "PORT", default_value_t = 8080)]
    port: u16,
    /// Address to bind: a loopback address only (127.0.0.1, ::1, localhost).
    #[arg(long, env = "PAGEFAULT_HOST", default_value = "127.0.0.1")]
    host: String,
    /// sqlite | memory. `memory` forgets everything when the server stops.
    #[arg(long, env = "PAGEFAULT_STORE", default_value = "sqlite")]
    store: String,
    /// SQLite file for `--store sqlite`. Default: pagefault/pagefault.db under the
    /// platform's local data folder.
    #[arg(long, env = "PAGEFAULT_DB")]
    db: Option<String>,
    /// Bearer token every /v1 call must send (`Authorization: Bearer <key>`). Required.
    #[arg(long, env = "PAGEFAULT_API_KEY", hide_env_values = true)]
    api_key: Option<String>,
    /// Shut down gracefully when stdin reaches EOF. For an app that starts the
    /// server as a child process and keeps a pipe to its stdin open: when the
    /// app exits, the pipe closes and the server stops. Off by default.
    #[arg(long, env = "PAGEFAULT_EXIT_ON_STDIN_EOF", value_parser = clap::builder::BoolishValueParser::new())]
    exit_on_stdin_eof: bool,
    /// Shut down gracefully once the process with this PID no longer exists
    /// (checked every 2 seconds).
    #[arg(long, env = "PAGEFAULT_PARENT_PID")]
    parent_pid: Option<u32>,
}

impl Args {
    /// The settings the server refuses to start with.
    fn check(&self) -> anyhow::Result<()> {
        if !is_loopback(&self.host) {
            anyhow::bail!("--host {} is not a loopback address: pagefault-server listens on 127.0.0.1, ::1 or localhost only", self.host);
        }
        if self.api_key.as_deref().map(str::is_empty).unwrap_or(true) {
            anyhow::bail!("PAGEFAULT_API_KEY is required: every /v1 call must send `Authorization: Bearer <key>`");
        }
        match self.store.as_str() {
            "sqlite" | "memory" => Ok(()),
            s => anyhow::bail!("unknown store {s} (expected sqlite or memory)"),
        }
    }
    fn db_path(&self) -> std::path::PathBuf {
        match &self.db {
            Some(p) => p.into(),
            None => default_db_path(),
        }
    }
}

fn is_loopback(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']');
    h.eq_ignore_ascii_case("localhost") || h.parse::<std::net::IpAddr>().map(|ip| ip.is_loopback()).unwrap_or(false)
}

/// `<local data folder>/pagefault/pagefault.db`: %LOCALAPPDATA% on Windows,
/// ~/Library/Application Support on macOS, $XDG_DATA_HOME or ~/.local/share elsewhere.
fn default_db_path() -> std::path::PathBuf {
    let var = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(std::path::PathBuf::from);
    let base = if cfg!(windows) {
        var("LOCALAPPDATA").or_else(|| var("APPDATA"))
    } else if cfg!(target_os = "macos") {
        var("HOME").map(|h| h.join("Library/Application Support"))
    } else {
        var("XDG_DATA_HOME").or_else(|| var("HOME").map(|h| h.join(".local/share")))
    };
    base.unwrap_or_else(|| ".".into()).join("pagefault").join("pagefault.db")
}

type Shared = Arc<(Mutex<Service>, Args)>;

struct ApiError(anyhow::Error, StatusCode);
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.1, Json(json!({"error": self.0.to_string()}))).into_response()
    }
}
impl<E: Into<anyhow::Error>> From<E> for ApiError {
    fn from(e: E) -> Self {
        ApiError(e.into(), StatusCode::BAD_REQUEST)
    }
}
type R = Result<Json<Value>, ApiError>;

fn store(a: &Args) -> anyhow::Result<Box<dyn GraphStore>> {
    Ok(match a.store.as_str() {
        "memory" => Box::new(MemStore::default()),
        "sqlite" => Box::new(SqliteStore::open(a.db_path())?),
        s => anyhow::bail!("unknown store {s} (expected sqlite or memory)"),
    })
}

async fn blocking<T: Send + 'static>(s: Shared, f: impl FnOnce(&mut Service) -> anyhow::Result<T> + Send + 'static) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(move || {
        let mut svc = s.0.lock().map_err(|_| anyhow::anyhow!("lock poisoned"))?;
        f(&mut svc)
    })
    .await
    .map_err(ApiError::from)?
    .map_err(ApiError::from)
}

/// Constant-time comparison, so response timing does not leak the token.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn authorize(s: &Shared, headers: &axum::http::HeaderMap) -> Result<(), ApiError> {
    let key = s.1.api_key.as_deref().unwrap_or("");
    let given = headers.get("authorization").and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")).unwrap_or("");
    if key.is_empty() || !same(given.as_bytes(), key.as_bytes()) {
        return Err(ApiError(anyhow::anyhow!("missing or wrong bearer token"), StatusCode::UNAUTHORIZED));
    }
    Ok(())
}

#[derive(Deserialize)]
struct NewSession {
    repo: String,
    #[serde(default)]
    harness: String,
    #[serde(default)]
    model: String,
    #[serde(default)]
    root: String,
}

async fn create_session(State(s): State<Shared>, h: axum::http::HeaderMap, Json(b): Json<NewSession>) -> R {
    authorize(&s, &h)?;
    let id = blocking(s, move |svc| Ok(svc.create_session(&b.repo, &b.harness, &b.model, &b.root))).await?;
    Ok(Json(json!({"session_id": id})))
}

#[derive(Deserialize)]
struct Events {
    #[serde(default)]
    events: Vec<ToolEvent>,
    /// Steps already in the harness-agnostic shape (thought, action, observation).
    #[serde(default)]
    steps: Vec<Step>,
}

async fn add_events(State(s): State<Shared>, h: axum::http::HeaderMap, Path(id): Path<String>, Json(b): Json<Events>) -> R {
    authorize(&s, &h)?;
    let n = blocking(s, move |svc| {
        if !b.steps.is_empty() {
            svc.add_steps(&id, b.steps)?;
        }
        svc.add_events(&id, b.events)
    })
    .await?;
    Ok(Json(json!({"steps": n})))
}

#[derive(Deserialize)]
struct CompactReq {
    keep_recent_tokens: Option<usize>,
    budget_tokens: Option<usize>,
}

async fn compact(State(s): State<Shared>, h: axum::http::HeaderMap, Path(id): Path<String>, Json(b): Json<CompactReq>) -> R {
    authorize(&s, &h)?;
    let r = blocking(s, move |svc| svc.compact(&id, b.keep_recent_tokens, b.budget_tokens)).await?;
    Ok(Json(serde_json::to_value(r)?))
}

#[derive(Deserialize)]
struct RecallQ {
    q: String,
    k: Option<usize>,
}

async fn recall(State(s): State<Shared>, h: axum::http::HeaderMap, Path(id): Path<String>, Query(q): Query<RecallQ>) -> R {
    authorize(&s, &h)?;
    let r = blocking(s, move |svc| svc.recall(&id, &q.q, q.k.unwrap_or(3))).await?;
    Ok(Json(json!({"items": r})))
}

#[derive(Deserialize)]
struct CheckReq {
    command: String,
}

async fn check(State(s): State<Shared>, h: axum::http::HeaderMap, Path(id): Path<String>, Json(b): Json<CheckReq>) -> R {
    authorize(&s, &h)?;
    let w = blocking(s, move |svc| svc.check(&id, &b.command)).await?;
    Ok(Json(json!({"warning": w})))
}

#[derive(Deserialize)]
struct EndReq {
    #[serde(default)]
    resolved: bool,
}

async fn end(State(s): State<Shared>, h: axum::http::HeaderMap, Path(id): Path<String>, Json(b): Json<EndReq>) -> R {
    authorize(&s, &h)?;
    let st = blocking(s, move |svc| svc.end(&id, b.resolved)).await?;
    Ok(Json(json!({"learned": st})))
}

async fn memory(State(s): State<Shared>, h: axum::http::HeaderMap, Path(repo): Path<String>) -> R {
    authorize(&s, &h)?;
    let m = blocking(s, move |svc| Ok(svc.memory(&repo))).await?;
    Ok(Json(serde_json::to_value(m)?))
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let a = Args::parse();
    a.check()?;
    let cfg = SimCfg::default();
    // Opening and reading the store blocks, so do it off the async runtime.
    let svc = {
        let (a, cfg) = (a.clone(), cfg.clone());
        tokio::task::spawn_blocking(move || anyhow::Ok(Service::new(store(&a)?, cfg))).await??
    };
    let shared: Shared = Arc::new((Mutex::new(svc), a.clone()));
    let app = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/v1/sessions", post(create_session))
        .route("/v1/sessions/:id/events", post(add_events))
        .route("/v1/sessions/:id/compact", post(compact))
        .route("/v1/sessions/:id/recall", get(recall))
        .route("/v1/sessions/:id/check", post(check))
        .route("/v1/sessions/:id/end", post(end))
        .route("/v1/repos/:repo/memory", get(memory))
        .with_state(shared.clone());
    let stop = watch_parent(&a);
    let listener = tokio::net::TcpListener::bind((a.host.trim_start_matches('[').trim_end_matches(']'), a.port)).await?;
    let addr = listener.local_addr()?;
    // Name resolution may offer more than loopback for "localhost"; never listen on anything else.
    if !addr.ip().is_loopback() {
        anyhow::bail!("{} resolved to {}, which is not a loopback address", a.host, addr.ip());
    }
    eprintln!("pagefault listening on {addr} (store: {})", a.store);
    axum::serve(listener, app).with_graceful_shutdown(shutdown(stop)).await?;
    // Close the store: SQLite checkpoints its WAL back into the one database file.
    tokio::task::spawn_blocking(move || {
        if let Ok(mut svc) = shared.0.lock() {
            svc.store = Box::new(MemStore::default());
        }
    })
    .await?;
    eprintln!("pagefault stopped");
    Ok(())
}

/// Resolves on Ctrl-C, SIGTERM on Unix (what process managers send), or a
/// message from one of the parent watchers.
async fn shutdown(mut stop: tokio::sync::mpsc::UnboundedReceiver<String>) {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            s.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    let watched = async {
        match stop.recv().await {
            Some(why) => eprintln!("{why}, shutting down"),
            // No watcher was asked for.
            None => std::future::pending::<()>().await,
        }
    };
    tokio::select! {
        _ = ctrl_c => {}
        _ = term => {}
        _ = watched => {}
    }
}

/// Start the opt-in watchers for the process that launched the server. Each one
/// sends the reason to stop; the channel closes at once if none is running.
fn watch_parent(a: &Args) -> tokio::sync::mpsc::UnboundedReceiver<String> {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    if a.exit_on_stdin_eof {
        let tx = tx.clone();
        std::thread::spawn(move || {
            use std::io::Read;
            let mut stdin = std::io::stdin().lock();
            let mut buf = [0u8; 4096];
            // Input is ignored; only the end of the stream matters.
            let why = loop {
                match stdin.read(&mut buf) {
                    Ok(0) => break "stdin closed".to_string(),
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(e) => break format!("stdin unreadable ({e})"),
                }
            };
            let _ = tx.send(why);
        });
    }
    if let Some(pid) = a.parent_pid {
        let tx = tx.clone();
        std::thread::spawn(move || loop {
            if !process_alive(pid) {
                let _ = tx.send(format!("parent process {pid} exited"));
                return;
            }
            std::thread::sleep(std::time::Duration::from_secs(2));
        });
    }
    rx
}

/// Whether a process with this PID exists. When the answer cannot be
/// determined, assume it does, so the server never stops by mistake.
#[cfg(target_os = "linux")]
fn process_alive(pid: u32) -> bool {
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        // Field 3, after the parenthesised name, is the state; a zombie has exited.
        Ok(stat) => stat.rsplit_once(')').and_then(|(_, rest)| rest.trim_start().chars().next()).is_none_or(|st| st != 'Z' && st != 'X'),
        Err(e) => e.kind() != std::io::ErrorKind::NotFound,
    }
}

#[cfg(all(unix, not(target_os = "linux")))]
fn process_alive(pid: u32) -> bool {
    match std::process::Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
    {
        Ok(o) => {
            let st = String::from_utf8_lossy(&o.stdout);
            let st = st.trim();
            !st.is_empty() && !st.starts_with('Z')
        }
        Err(_) => true,
    }
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output();
    match out {
        // CSV rows quote every field, so a live process shows up as "<pid>".
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).contains(&format!("\"{pid}\"")),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(argv: &[&str]) -> Args {
        Args::try_parse_from(std::iter::once("server").chain(argv.iter().copied())).unwrap()
    }

    #[test]
    fn loopback_hosts_only() {
        for h in ["127.0.0.1", "127.0.0.2", "::1", "[::1]", "localhost", "LOCALHOST"] {
            assert!(is_loopback(h), "{h}");
        }
        for h in ["0.0.0.0", "::", "192.168.1.4", "example.com"] {
            assert!(!is_loopback(h), "{h}");
        }
    }

    #[test]
    fn refuses_what_it_cannot_run_safely() {
        // Explicit flags only: the test must not depend on the caller's environment.
        let ok = args(&["--host", "127.0.0.1", "--store", "sqlite", "--db", "x.db", "--api-key", "k"]);
        assert!(ok.check().is_ok());
        assert_eq!(ok.db_path(), std::path::PathBuf::from("x.db"));
        let wide = args(&["--host", "0.0.0.0", "--store", "sqlite", "--api-key", "k"]);
        assert!(wide.check().unwrap_err().to_string().contains("loopback"));
        let empty = args(&["--host", "::1", "--store", "memory", "--api-key", ""]);
        assert!(empty.check().unwrap_err().to_string().contains("PAGEFAULT_API_KEY"));
        let odd = args(&["--host", "localhost", "--store", "remote", "--api-key", "k"]);
        assert!(odd.check().unwrap_err().to_string().contains("unknown store"));
        assert!(default_db_path().ends_with("pagefault/pagefault.db"));
    }

    #[test]
    fn version_flag() {
        for flag in ["--version", "-V"] {
            let e = Args::try_parse_from(["server", flag]).err().expect("version exits");
            assert_eq!(e.kind(), clap::error::ErrorKind::DisplayVersion);
            assert!(e.to_string().contains(env!("CARGO_PKG_VERSION")), "{e}");
        }
    }

    #[test]
    fn parent_watch_flags() {
        let a = args(&["--exit-on-stdin-eof", "--parent-pid", "4242"]);
        assert!(a.exit_on_stdin_eof);
        assert_eq!(a.parent_pid, Some(4242));
        assert!(Args::try_parse_from(["server", "--parent-pid", "abc"]).is_err());
        assert!(Args::try_parse_from(["server", "--exit-on-stdin-eof=1"]).is_err(), "a flag, not an option");
    }

    #[test]
    fn process_liveness() {
        assert!(process_alive(std::process::id()));
        let mut child = std::process::Command::new(std::env::current_exe().unwrap()).arg("--help").stdout(std::process::Stdio::null()).spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert!(!process_alive(pid));
    }

    #[test]
    fn token_comparison() {
        assert!(same(b"abc", b"abc"));
        assert!(!same(b"abc", b"abd"));
        assert!(!same(b"abc", b"abcd"));
    }
}

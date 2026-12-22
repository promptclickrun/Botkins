//! What the tests share: a workspace in a temporary folder and runs to put in it.

#![allow(dead_code)]

use std::{path::Path, sync::Arc};

use bk_base::Value;
use bk_care::prune::run_from_json;
use bk_core::{Headless, Opening, Workspace};
use serde_json::json;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

pub struct World {
    pub ws: Arc<Workspace>,
    pub dir: TempDir,
}

impl World {
    pub fn new() -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = open(&dir.path().join("data"));
        Self { ws, dir }
    }

    pub fn data(&self) -> std::path::PathBuf {
        self.dir.path().join("data")
    }

    /// Puts runs in, newest first, and waits until they are in the database.
    pub async fn put(&self, runs: Vec<Value>) {
        {
            let mut state = self.ws.write();
            for run in runs.into_iter().rev() {
                state.add_run(run_from_json(run));
            }
        }
        self.ws.store().flush().await.expect("saved");
    }
}

pub fn open(dir: &Path) -> Arc<Workspace> {
    Workspace::open(Opening {
        dir: dir.to_path_buf(),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace")
}

pub const DAY: i64 = 24 * 60 * 60 * 1000;

/// A run with heavy steps.
pub fn run(id: &str, chat: &str, time: i64, status: &str) -> Value {
    json!({
        "id": id, "chatId": chat, "time": time, "finished": time + 1000, "status": status,
        "steps": [
            {"id": format!("{id}-s1"), "name": "Read", "status": "done", "started": time, "finished": time + 10, "input": "x".repeat(2000), "output": "y".repeat(3000), "progress": "p"},
            {"id": format!("{id}-s2"), "name": "Edit", "label": "a file", "status": "done", "input": "i"},
        ],
        "reasoning": ["a thought"],
        "agents": [{"id": "a1", "prompt": "do it", "result": "done", "name": "helper"}],
    })
}

/// What a local server was asked.
#[derive(Clone, Debug)]
pub struct Asked {
    pub method: String,
    pub path: String,
    pub body: String,
}

/// An answer: status, extra headers, body.
pub type Said = (u16, Vec<(&'static str, String)>, String);

/// A server on this computer, for a test that must never reach the real network. `answer` is called
/// for every request; the address and everything that was asked come back.
pub async fn serve(answer: impl Fn(&Asked) -> Said + Send + Sync + 'static) -> (String, Arc<parking_lot::Mutex<Vec<Asked>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("a local port");
    let base = format!("http://{}", listener.local_addr().expect("an address"));
    let seen = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let (log, answer) = (seen.clone(), Arc::new(answer));
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            let (log, answer) = (log.clone(), answer.clone());
            tokio::spawn(async move {
                let mut held = Vec::new();
                let mut chunk = [0u8; 8192];
                let (head, mut body) = loop {
                    let Ok(read) = socket.read(&mut chunk).await else { return };
                    if read == 0 {
                        return;
                    }
                    held.extend_from_slice(&chunk[..read]);
                    if let Some(at) = held.windows(4).position(|window| window == b"\r\n\r\n") {
                        break (String::from_utf8_lossy(&held[..at]).into_owned(), held[at + 4..].to_vec());
                    }
                };
                let length = head
                    .lines()
                    .find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").and_then(|n| n.trim().parse::<usize>().ok()))
                    .unwrap_or(0);
                while body.len() < length {
                    let Ok(read) = socket.read(&mut chunk).await else { return };
                    if read == 0 {
                        break;
                    }
                    body.extend_from_slice(&chunk[..read]);
                }
                let mut first = head.lines().next().unwrap_or("").split(' ');
                let asked = Asked {
                    method: first.next().unwrap_or("").into(),
                    path: first.next().unwrap_or("").into(),
                    body: String::from_utf8_lossy(&body).into_owned(),
                };
                log.lock().push(asked.clone());
                let (status, headers, text) = answer(&asked);
                let mut reply =
                    format!("HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n", if asked.method == "HEAD" { 0 } else { text.len() });
                for (key, value) in headers {
                    reply.push_str(&format!("{key}: {value}\r\n"));
                }
                reply.push_str("\r\n");
                if asked.method != "HEAD" {
                    reply.push_str(&text);
                }
                let _ = socket.write_all(reply.as_bytes()).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    (base, seen)
}

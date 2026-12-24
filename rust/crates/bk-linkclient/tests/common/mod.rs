//! What the end-to-end tests share: the real JavaScript link host as a child process, and a collector
//! for what a client reports.
#![allow(dead_code)]

use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use bk_linkclient::client::{LinkClient, LinkOptions, LinkState, SyncBatchInfo};
use bk_linkclient::http::HttpFetch;
use bk_linkclient::keys::Pairing;
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

/// The JavaScript `LinkHost` with the demo backend, in a temporary folder, on a free 127.0.0.1 port.
pub struct Host {
    child: Child,
    stdin: ChildStdin,
    lines: tokio::io::Lines<BufReader<ChildStdout>>,
    next: u64,
    _folder: TempDir,
    pub port: u16,
    pub bot: String,
}

impl Host {
    pub async fn start() -> Self {
        let folder = tempfile::tempdir().expect("a temporary folder");
        let node = std::env::var("BOTKINS_NODE").unwrap_or_else(|_| {
            let known = "/opt/homebrew/opt/node@24/bin/node";
            if std::path::Path::new(known).exists() { known.to_owned() } else { "node".to_owned() }
        });
        let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/host.mjs");
        let mut child = Command::new(node)
            .arg(script)
            .arg(folder.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("node starts the link host");
        let stdin = child.stdin.take().expect("stdin");
        let mut lines = BufReader::new(child.stdout.take().expect("stdout")).lines();
        let ready = tokio::time::timeout(Duration::from_secs(60), lines.next_line())
            .await
            .expect("the host starts in time")
            .expect("a line")
            .expect("the host says it is ready");
        let ready: Value = serde_json::from_str(&ready).expect("JSON");
        Self {
            child,
            stdin,
            lines,
            next: 0,
            _folder: folder,
            port: ready["port"].as_u64().expect("a port") as u16,
            bot: ready["bot"].as_str().expect("a bot").to_owned(),
        }
    }

    pub fn address(&self) -> String {
        format!("127.0.0.1:{}", self.port)
    }

    pub async fn ask(&mut self, command: Value) -> Value {
        self.next += 1;
        let mut command = command;
        command["id"] = json!(self.next);
        let line = format!("{command}\n");
        self.stdin.write_all(line.as_bytes()).await.expect("the host reads");
        let answer =
            tokio::time::timeout(Duration::from_secs(60), self.lines.next_line()).await.expect("the host answers in time").expect("a line").expect("an answer");
        let answer: Value = serde_json::from_str(&answer).expect("JSON");
        assert_eq!(answer["id"], json!(self.next));
        assert_eq!(answer["ok"], json!(true), "{answer}");
        answer["result"].clone()
    }

    pub async fn pairing_code(&mut self) -> String {
        self.ask(json!({"cmd": "pairing"})).await["code"].as_str().expect("a code").to_owned()
    }

    /// A call on the computer's backend, as the owner: it changes the computer's state.
    pub async fn change(&mut self, method: &str, args: Value) -> Value {
        self.ask(json!({"cmd": "call", "method": method, "args": args})).await
    }

    pub async fn finish(mut self) {
        drop(self.stdin);
        let _ = tokio::time::timeout(Duration::from_secs(10), self.child.wait()).await;
    }
}

/// One batch of parts a client reported.
#[derive(Clone, Debug)]
pub struct Batch {
    pub parts: Map<String, Value>,
    pub info: Option<SyncBatchInfo>,
}

impl Batch {
    pub fn names(&self) -> Vec<String> {
        self.parts.keys().cloned().collect()
    }
}

/// What a client reported, as it came.
#[derive(Default)]
pub struct Seen {
    pub batches: Mutex<Vec<Batch>>,
    pub states: Mutex<Vec<LinkState>>,
}

impl Seen {
    pub fn options(self: &Arc<Self>) -> LinkOptions {
        let fetch = Arc::new(bk_linkclient::socket::RelayFetch::new(Arc::new(HttpFetch::new().expect("a transport")), Default::default()));
        self.options_on(fetch)
    }

    pub fn options_on(self: &Arc<Self>, fetch: Arc<dyn bk_linkclient::wire::Fetch>) -> LinkOptions {
        let (parts_to, states_to) = (self.clone(), self.clone());
        let mut options = LinkOptions::new(
            fetch,
            Arc::new(move |parts, info| {
                parts_to.batches.lock().push(Batch { parts, info });
                Ok(())
            }),
            Arc::new(move |state| states_to.states.lock().push(state)),
        );
        options.stream_appends = true;
        options.light_steps = true;
        options.run_step_deltas = true;
        options.run_summary_deltas = true;
        options.chat_summary_deltas = true;
        options.chat_page_deltas = true;
        options
    }

    pub fn count(&self) -> usize {
        self.batches.lock().len()
    }

    pub fn last_state(&self) -> Option<LinkState> {
        self.states.lock().last().copied()
    }

    /// The batches reported after the first `from`.
    pub fn since(&self, from: usize) -> Vec<Batch> {
        self.batches.lock().iter().skip(from).cloned().collect()
    }
}

/// Waits until `check` is true, polling, or fails the test.
pub async fn until(what: &str, mut check: impl FnMut() -> bool) {
    let end = tokio::time::Instant::now() + Duration::from_secs(30);
    while !check() {
        assert!(tokio::time::Instant::now() < end, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

pub fn client(pairing: Pairing, options: LinkOptions) -> LinkClient {
    LinkClient::new(pairing, options).expect("a client")
}

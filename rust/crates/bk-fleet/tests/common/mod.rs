//! What the tests of `RemoteHosts` share: the real JavaScript link host as a child process (the same one the
//! client's end-to-end tests use), and a transport that counts, delays and drops.
#![allow(dead_code)]

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use bk_fleet::{HostsOptions, Protect, RemoteHosts, VoiceRules};
use bk_linkclient::error::Failure;
use bk_linkclient::http::HttpFetch;
use bk_linkclient::wire::{Fetch, Request, Response, split_url};
use parking_lot::Mutex;
use serde_json::{Value, json};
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
        let script = concat!(env!("CARGO_MANIFEST_DIR"), "/../bk-fleet/tests/host.mjs");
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
        self.stdin.write_all(format!("{command}\n").as_bytes()).await.expect("the host reads");
        let answer =
            tokio::time::timeout(Duration::from_secs(60), self.lines.next_line()).await.expect("the host answers in time").expect("a line").expect("an answer");
        let answer: Value = serde_json::from_str(&answer).expect("JSON");
        assert_eq!(answer["ok"], json!(true), "{answer}");
        answer["result"].clone()
    }

    pub async fn pairing_code(&mut self) -> String {
        self.ask(json!({"cmd": "pairing"})).await["code"].as_str().expect("a code").to_owned()
    }

    /// The computer goes away (it stops listening and forgets its sessions).
    pub async fn close(&mut self) {
        self.ask(json!({"cmd": "close"})).await;
    }

    pub async fn finish(mut self) {
        drop(self.stdin);
        let _ = tokio::time::timeout(Duration::from_secs(10), self.child.wait()).await;
    }
}

/// A transport that passes everything on, counts what it carries by address, can hold an address back,
/// and can lose the answer to the next call.
pub struct Probe {
    inner: Arc<dyn Fetch>,
    pub by_host: Mutex<HashMap<String, usize>>,
    pub delays: Mutex<HashMap<String, Duration>>,
    pub lose_next_answer: Mutex<bool>,
    pub calls: AtomicUsize,
}

impl Probe {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Arc::new(HttpFetch::new().expect("a transport")),
            by_host: Mutex::default(),
            delays: Mutex::default(),
            lose_next_answer: Mutex::new(false),
            calls: AtomicUsize::new(0),
        })
    }

    pub fn seen(&self, address: &str) -> usize {
        self.by_host.lock().get(&port_of(address)).copied().unwrap_or(0)
    }

    pub fn delay(&self, address: &str, time: Duration) {
        self.delays.lock().insert(port_of(address), time);
    }
}

fn port_of(address: &str) -> String {
    address.rsplit(':').next().unwrap_or_default().to_owned()
}

#[async_trait]
impl Fetch for Probe {
    async fn send(&self, request: Request) -> Result<Response, Failure> {
        let (host, route) = split_url(&request.url).map(|(host, route)| (host.to_owned(), route.to_owned())).unwrap_or_default();
        // A computer is reached at every address it has (loopback, the local network, a tailnet), so it is told by its port.
        let port = port_of(&host);
        *self.by_host.lock().entry(port.clone()).or_default() += 1;
        let delay = self.delays.lock().get(&port).copied();
        if let Some(delay) = delay {
            tokio::select! {
                () = tokio::time::sleep(delay) => {}
                () = request.cancel.cancelled() => return Err(Failure::Cancelled),
            }
        }
        let call = route == "rpc" && request.on_part.is_none();
        let lose = call && std::mem::take(&mut *self.lose_next_answer.lock());
        if call {
            self.calls.fetch_add(1, Ordering::SeqCst);
        }
        let answer = self.inner.send(request).await;
        if lose { Err(Failure::transport("The connection dropped before the answer")) } else { answer }
    }
    fn supports_push(&self) -> bool {
        self.inner.supports_push()
    }
    fn supports_stream(&self) -> bool {
        self.inner.supports_stream()
    }
}

/// Keeps a credential "wrapped" the way a keychain would: not readable as it is.
pub struct Reverse;

impl Protect for Reverse {
    fn wrap(&self, text: &str) -> String {
        format!("sealed:{}", text.chars().rev().collect::<String>())
    }
    fn unwrap(&self, wrapped: &str) -> Option<String> {
        wrapped.strip_prefix("sealed:").map(|rest| rest.chars().rev().collect())
    }
}

pub struct NoVoice;

impl VoiceRules for NoVoice {
    fn clean_bot_voice(&self, voice: &Value) -> Option<Value> {
        (!voice.is_null()).then(|| voice.clone())
    }
    fn tts_provider(&self, shared: &Value, own: Option<&Value>) -> Value {
        own.and_then(|own| own.get("provider")).or_else(|| shared.get("provider")).cloned().unwrap_or(Value::Null)
    }
}

pub fn options(fetch: Arc<dyn Fetch>) -> HostsOptions {
    HostsOptions::new(fetch, Arc::new(NoVoice))
}

pub fn hosts_in(folder: &std::path::Path, fetch: Arc<dyn Fetch>, protect: bool) -> RemoteHosts {
    let mut options = options(fetch);
    options.file = Some(folder.join("remote-hosts.json"));
    options.device.name = "Test desktop".into();
    if protect {
        options.protect = Some(Arc::new(Reverse));
    }
    RemoteHosts::new(options)
}

/// Waits until `check` is true, polling, or fails the test.
pub async fn until(what: &str, mut check: impl FnMut() -> bool) {
    let end = tokio::time::Instant::now() + Duration::from_secs(30);
    while !check() {
        assert!(tokio::time::Instant::now() < end, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

pub async fn pair_with(hosts: &RemoteHosts, host: &mut Host) -> String {
    let code = host.pairing_code().await;
    let paired = hosts.pair(&bk_fleet::PairInput { address: Some(host.address()), code: Some(code), ..Default::default() }).await.expect("pairing works");
    paired["id"].as_str().expect("an id").to_owned()
}

pub fn state_of(hosts: &RemoteHosts, id: &str) -> Option<String> {
    hosts.list().iter().find(|item| item["id"] == id).and_then(|item| item["state"].as_str().map(str::to_owned))
}

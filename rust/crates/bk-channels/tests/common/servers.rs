//! Stand-ins for Slack, Discord and Telegram on this computer: a small HTTP server whose answers a test scripts, and a
//! WebSocket server that runs a script for each connection. Nothing here reaches the network.
#![allow(dead_code)]

use std::{
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use bk_base::{Result, Value, json};
use bk_channels::adapter::{Event, Secrets, StartContext, Status};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use tokio_tungstenite::{WebSocketStream, accept_async};
use tokio_util::sync::CancellationToken;

/// One request the HTTP stand-in received.
#[derive(Clone, Debug)]
pub struct Req {
    pub method: String,
    pub path: String,
    pub body: Value,
    pub authorization: String,
}

/// What the stand-in answers.
#[derive(Clone, Debug)]
pub struct Answer {
    pub status: u16,
    pub body: Value,
    pub delay_ms: u64,
    /// Closes the connection without a word.
    pub drop: bool,
}

impl Answer {
    pub fn json(body: Value) -> Self {
        Self { status: 200, body, delay_ms: 0, drop: false }
    }
    pub fn status(status: u16, body: Value) -> Self {
        Self { status, body, delay_ms: 0, drop: false }
    }
    pub fn after(mut self, ms: u64) -> Self {
        self.delay_ms = ms;
        self
    }
    pub fn dropped() -> Self {
        Self { status: 0, body: Value::Null, delay_ms: 0, drop: true }
    }
}

pub struct Http {
    pub addr: SocketAddr,
    pub hits: Arc<Mutex<Vec<Req>>>,
}

impl Http {
    pub fn base(&self) -> String {
        format!("http://{}", self.addr)
    }
    /// The requests whose path starts with `prefix`.
    pub fn to(&self, prefix: &str) -> Vec<Req> {
        self.hits.lock().iter().filter(|hit| hit.path.starts_with(prefix)).cloned().collect()
    }
}

async fn read_request(stream: &mut TcpStream) -> Option<Req> {
    let mut data = Vec::new();
    let mut chunk = [0u8; 4096];
    let end = loop {
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        data.extend_from_slice(&chunk[..read]);
        if let Some(at) = data.windows(4).position(|window| window == b"\r\n\r\n") {
            break at + 4;
        }
    };
    let head = String::from_utf8_lossy(&data[..end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let (method, path) = (first.next()?.to_owned(), first.next()?.to_owned());
    let (mut length, mut authorization) = (0usize, String::new());
    for line in lines {
        let lower = line.to_lowercase();
        if let Some(value) = lower.strip_prefix("content-length:") {
            length = value.trim().parse().unwrap_or(0);
        }
        if lower.starts_with("authorization:") {
            authorization = line["authorization:".len()..].trim().to_owned();
        }
    }
    while data.len() < end + length {
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            break;
        }
        data.extend_from_slice(&chunk[..read]);
    }
    let body = serde_json::from_slice(&data[end..(end + length).min(data.len())]).unwrap_or(Value::Null);
    Some(Req { method, path, body, authorization })
}

/// Starts the HTTP stand-in. `handler` gets each request and how many requests for the same path came before it.
pub async fn http(handler: impl Fn(&Req, usize) -> Answer + Send + Sync + 'static) -> Http {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a local port");
    let addr = listener.local_addr().expect("an address");
    let hits: Arc<Mutex<Vec<Req>>> = Arc::default();
    let (seen, handler) = (hits.clone(), Arc::new(handler));
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            let (seen, handler) = (seen.clone(), handler.clone());
            tokio::spawn(async move {
                let Some(request) = read_request(&mut stream).await else { return };
                let nth = {
                    let mut hits = seen.lock();
                    let nth = hits.iter().filter(|hit| hit.path == request.path).count();
                    hits.push(request.clone());
                    nth
                };
                let answer = handler(&request, nth);
                if answer.delay_ms > 0 {
                    tokio::time::sleep(Duration::from_millis(answer.delay_ms)).await;
                }
                if answer.drop {
                    return;
                }
                let body = answer.body.to_string();
                let reply = format!(
                    "HTTP/1.1 {} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    answer.status,
                    body.len()
                );
                let _ = stream.write_all(reply.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    Http { addr, hits }
}

pub type Socket = WebSocketStream<TcpStream>;

pub struct Sockets {
    pub addr: SocketAddr,
    /// How many connections were made.
    pub connections: Arc<AtomicUsize>,
    /// How many are open now, and the most there were at once.
    pub live: Arc<AtomicUsize>,
    pub most: Arc<AtomicUsize>,
}

impl Sockets {
    pub fn url(&self) -> String {
        format!("ws://{}", self.addr)
    }
}

/// Starts the WebSocket stand-in: `script` runs once for each connection, with the number of the connection.
pub async fn ws(script: impl Fn(usize, Socket) -> BoxFuture<()> + Send + Sync + 'static) -> Sockets {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a local port");
    let addr = listener.local_addr().expect("an address");
    let (connections, live, most): (Arc<AtomicUsize>, Arc<AtomicUsize>, Arc<AtomicUsize>) = Default::default();
    let (count, now, top, script) = (connections.clone(), live.clone(), most.clone(), Arc::new(script));
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { return };
            let (count, now, top, script) = (count.clone(), now.clone(), top.clone(), script.clone());
            tokio::spawn(async move {
                let Ok(socket) = accept_async(stream).await else { return };
                let number = count.fetch_add(1, Ordering::SeqCst);
                let open = now.fetch_add(1, Ordering::SeqCst) + 1;
                top.fetch_max(open, Ordering::SeqCst);
                script(number, socket).await;
                now.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });
    Sockets { addr, connections, live, most }
}

/// What an adapter reported while a test ran.
#[derive(Clone, Default)]
pub struct Heard {
    pub statuses: Arc<Mutex<Vec<(String, String)>>>,
    pub events: Arc<Mutex<Vec<Value>>>,
}

impl Heard {
    pub fn context(&self, connection: Value, secrets: &[(&str, &str)]) -> (StartContext, CancellationToken) {
        let (statuses, events) = (self.statuses.clone(), self.events.clone());
        let cancel = CancellationToken::new();
        let values = secrets.iter().map(|(key, value)| ((*key).to_owned(), (*value).to_owned())).collect();
        let ctx = StartContext {
            connection,
            secrets: Secrets::new(values),
            cancel: cancel.clone(),
            on_status: Arc::new(move |status: Status| statuses.lock().push((status.state, status.detail))),
            on_message: Arc::new(move |event: Event| {
                events.lock().push(event.raw);
                Box::pin(async {}) as BoxFuture<()>
            }),
            node: None,
        };
        (ctx, cancel)
    }

    pub fn states(&self) -> Vec<String> {
        self.statuses.lock().iter().map(|(state, _)| state.clone()).collect()
    }
}

/// Waits (for up to ten seconds) until `check` says yes.
pub async fn until(what: &str, check: impl Fn() -> bool) {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(10) {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("gave up waiting until {what}");
}

/// A short wait, to see that nothing more happens.
pub async fn quiet(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

pub fn ok(result: Value) -> Answer {
    Answer::json(json!({"ok": true, "result": result}))
}

pub fn unused(_: Result<()>) {}

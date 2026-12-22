//! A scripted MCP server over a local listener: Streamable HTTP and the older SSE transport.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc};

use super::scripted::{Reply, Script};

/// How the listener behaves.
#[derive(Clone)]
pub struct Config {
    pub script: Arc<Script>,
    /// Answers requests as an event stream instead of a JSON body.
    pub events: bool,
    /// Issues a session id and answers 404 for a request that doesn't carry it.
    pub session: bool,
    /// Answers 401 unless the `Authorization` header is this.
    pub token: Option<String>,
    /// The older transport: a stream at `/sse`, posts at `/message`.
    pub sse: bool,
}

/// A request the server saw.
#[derive(Clone, Debug)]
pub struct Seen {
    pub method: String,
    pub path: String,
    pub headers: HashMap<String, String>,
    pub body: Value,
    pub raw: String,
}

pub struct Server {
    pub addr: SocketAddr,
    pub seen: Arc<parking_lot::Mutex<Vec<Seen>>>,
    changes: broadcast::Sender<()>,
}

impl Server {
    pub fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.addr)
    }

    /// Tells every open stream the tools changed.
    pub fn changed(&self) {
        let _ = self.changes.send(());
    }

    pub fn count(&self, method: &str) -> usize {
        self.seen.lock().iter().filter(|seen| seen.body.get("method").and_then(Value::as_str) == Some(method)).count()
    }
}

pub async fn start(config: Config) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a free port");
    let addr = listener.local_addr().expect("an address");
    let seen = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let (changes, _) = broadcast::channel(8);
    let streams: Arc<parking_lot::Mutex<Vec<mpsc::UnboundedSender<String>>>> = Arc::default();
    let shared = (config, seen.clone(), changes.clone(), streams);
    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else { return };
            let (config, seen, changes, streams) = shared.clone();
            tokio::spawn(async move { handle(socket, config, seen, changes, streams).await });
        }
    });
    Server { addr, seen, changes }
}

pub async fn read_request(socket: &mut TcpStream) -> Option<Seen> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let end = loop {
        let count = socket.read(&mut chunk).await.ok()?;
        if count == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..count]);
        if let Some(at) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            break at + 4;
        }
    };
    let head = String::from_utf8_lossy(&buffer[..end]).into_owned();
    let mut lines = head.lines();
    let mut first = lines.next()?.split(' ');
    let method = first.next()?.to_owned();
    let path = first.next()?.to_owned();
    let headers: HashMap<String, String> =
        lines.filter_map(|line| line.split_once(':')).map(|(name, value)| (name.trim().to_lowercase(), value.trim().to_owned())).collect();
    let length = headers.get("content-length").and_then(|value| value.parse::<usize>().ok()).unwrap_or(0);
    while buffer.len() < end + length {
        let count = socket.read(&mut chunk).await.ok()?;
        if count == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..count]);
    }
    let body = serde_json::from_slice(&buffer[end..end + length]).unwrap_or(Value::Null);
    let raw = String::from_utf8_lossy(&buffer[end..end + length]).into_owned();
    Some(Seen { method, path, headers, body, raw })
}

pub async fn respond(socket: &mut TcpStream, status: &str, headers: &[(&str, String)], body: &str) {
    let mut out = format!("HTTP/1.1 {status}\r\nconnection: close\r\ncontent-length: {}\r\n", body.len());
    for (name, value) in headers {
        out.push_str(&format!("{name}: {value}\r\n"));
    }
    out.push_str("\r\n");
    out.push_str(body);
    let _ = socket.write_all(out.as_bytes()).await;
    let _ = socket.shutdown().await;
}

fn event(data: &Value) -> String {
    format!("event: message\ndata: {data}\n\n")
}

async fn handle(
    mut socket: TcpStream,
    config: Config,
    seen: Arc<parking_lot::Mutex<Vec<Seen>>>,
    changes: broadcast::Sender<()>,
    streams: Arc<parking_lot::Mutex<Vec<mpsc::UnboundedSender<String>>>>,
) {
    let Some(request) = read_request(&mut socket).await else { return };
    seen.lock().push(request.clone());
    if let Some(token) = &config.token
        && request.headers.get("authorization") != Some(&format!("Bearer {token}"))
    {
        respond(&mut socket, "401 Unauthorized", &[("www-authenticate", "Bearer".to_owned())], "unauthorized").await;
        return;
    }
    match (request.method.as_str(), request.path.as_str()) {
        ("GET", "/sse") if config.sse => {
            let (send, mut receive) = mpsc::unbounded_channel::<String>();
            streams.lock().push(send);
            let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\nevent: endpoint\ndata: /message?s=1\n\n";
            if socket.write_all(head.as_bytes()).await.is_err() {
                return;
            }
            let mut changed = changes.subscribe();
            loop {
                tokio::select! {
                    Some(text) = receive.recv() => if socket.write_all(text.as_bytes()).await.is_err() { return },
                    Ok(()) = changed.recv() => {
                        let text = event(&json!({"jsonrpc":"2.0","method":"notifications/tools/list_changed"}));
                        if socket.write_all(text.as_bytes()).await.is_err() { return }
                    }
                    else => return,
                }
            }
        }
        ("POST", path) if config.sse && path.starts_with("/message") => {
            let reply = config.script.handle(&request.body);
            let senders = streams.lock().clone();
            respond(&mut socket, "202 Accepted", &[], "Accepted").await;
            let text = match reply {
                Reply::Answer(answer) => Some(event(&answer)),
                Reply::Slow { ms, answer, .. } => {
                    tokio::time::sleep(Duration::from_millis(ms)).await;
                    Some(event(&answer))
                }
                _ => None,
            };
            if let Some(text) = text {
                for sender in senders {
                    let _ = sender.send(text.clone());
                }
            }
        }
        ("GET", "/") if !config.sse => {
            if config.script.mode == super::scripted::Mode::Legacy && !config.session {
                respond(&mut socket, "405 Method Not Allowed", &[], "").await;
                return;
            }
            let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n: open\n\n";
            if socket.write_all(head.as_bytes()).await.is_err() {
                return;
            }
            let mut changed = changes.subscribe();
            while let Ok(()) = changed.recv().await {
                let text = event(&json!({"jsonrpc":"2.0","method":"notifications/tools/list_changed"}));
                if socket.write_all(text.as_bytes()).await.is_err() {
                    return;
                }
            }
        }
        ("DELETE", "/") => respond(&mut socket, "200 OK", &[], "").await,
        ("POST", "/") if !config.sse => post(socket, request, config, changes).await,
        _ => respond(&mut socket, "404 Not Found", &[], "not found").await,
    }
}

async fn post(mut socket: TcpStream, request: Seen, config: Config, changes: broadcast::Sender<()>) {
    let method = request.body.get("method").and_then(Value::as_str).unwrap_or("").to_owned();
    let mut headers: Vec<(&str, String)> = Vec::new();
    if config.session {
        if method == "initialize" {
            headers.push(("mcp-session-id", "session-1".to_owned()));
        } else if request.headers.get("mcp-session-id").map(String::as_str) != Some("session-1") && method != "server/discover" {
            respond(&mut socket, "404 Not Found", &[], "no such session").await;
            return;
        }
    }
    if request.body.get("id").is_none() {
        respond(&mut socket, "202 Accepted", &[], "").await;
        return;
    }
    match config.script.handle(&request.body) {
        Reply::Nothing => respond(&mut socket, "202 Accepted", &[], "").await,
        Reply::Die => {
            drop(socket);
        }
        Reply::Answer(answer) => answer_with(&mut socket, &config, &mut headers, &answer, &[], 0).await,
        Reply::Slow { ms, progress, token, answer } => {
            let notices: Vec<Value> = if progress {
                (0..3).map(|n| json!({"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":token,"progress":n}})).collect()
            } else {
                Vec::new()
            };
            answer_with(&mut socket, &config, &mut headers, &answer, &notices, ms).await;
        }
    }
    let _ = changes;
}

async fn answer_with(socket: &mut TcpStream, config: &Config, headers: &mut Vec<(&str, String)>, answer: &Value, notices: &[Value], ms: u64) {
    if config.events || !notices.is_empty() {
        let mut head = String::from("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n");
        for (name, value) in headers.iter() {
            head.push_str(&format!("{name}: {value}\r\n"));
        }
        head.push_str("\r\n");
        let _ = socket.write_all(head.as_bytes()).await;
        let step = Duration::from_millis(ms / (notices.len().max(1) as u64 + 1));
        for notice in notices {
            tokio::time::sleep(step).await;
            let _ = socket.write_all(event(notice).as_bytes()).await;
        }
        tokio::time::sleep(step).await;
        let _ = socket.write_all(event(answer).as_bytes()).await;
        let _ = socket.shutdown().await;
    } else {
        tokio::time::sleep(Duration::from_millis(ms)).await;
        headers.push(("content-type", "application/json".to_owned()));
        respond(socket, "200 OK", headers, &answer.to_string()).await;
    }
}

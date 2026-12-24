//! The app's own browser pane.
//!
//! The pane is a view in the app's window that belongs to Electron, which stays a thin shell. The
//! host drives it through the [`Pane`] trait: open it, navigate, send DevTools commands and hear
//! DevTools events, move and size it, take its picture, close it. The engine then runs on the pane
//! with the same code it runs on Chromium (see [`pane_client`]).
//!
//! The shell is on the other end of a socket, so the trait has a second face: plain JSON
//! messages ([`Request`], [`Reply`], [`Message`]) with one message to a line, and [`RemotePane`],
//! a [`Pane`] that speaks them. New in the Rust host: the JavaScript host had only a `<webview>`
//! for secure fill (`desktop/desktop/webviewer.mjs`).

use std::{collections::HashMap, sync::Arc};

use async_trait::async_trait;
use base64::Engine as _;
use bk_base::{Error, Json, Value, json};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{broadcast, mpsc, oneshot},
};

use crate::cdp::{CdpClient, CdpError, Label, read_message};

// ── the protocol: host → shell requests ─────────────────────────────────────────────────────────

/// Makes the pane (a view with a session of its own) ready. Params: [`OpenParams`].
pub const OPEN: &str = "pane.open";
/// Loads an address. Params: `{url}`.
pub const NAVIGATE: &str = "pane.navigate";
/// Sends a DevTools command to the pane's page. Params: `{method, params}`. The reply is the result.
pub const COMMAND: &str = "pane.command";
/// Where the pane is in the window. The reply is a [`Rect`].
pub const BOUNDS: &str = "pane.bounds";
/// Moves and sizes the pane. Params: a [`Rect`].
pub const SET_BOUNDS: &str = "pane.setBounds";
/// A picture of the pane. Params: `{quality}`. The reply is `{data}` (base64 JPEG).
pub const PICTURE: &str = "pane.picture";
pub const CLOSE: &str = "pane.close";

// ── shell → host events ─────────────────────────────────────────────────────────────────────────

/// A DevTools event of the pane's page. Params: `{method, params}`.
pub const EVENT_DEVTOOLS: &str = "pane.devtools";
/// The pane went away (the person closed it, or the window did).
pub const EVENT_CLOSED: &str = "pane.closed";

/// What a pane is opened with.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct OpenParams {
    /// The first address, or a blank page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Whether the person sees it. A hidden pane still runs.
    #[serde(default)]
    pub visible: bool,
}

/// Where a view is, in the window's pixels.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// A message from the host to the shell. The shell answers with a [`Reply`] with the same `id`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Request {
    pub id: u64,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

/// The shell's answer: the result, or the sentence of an error (with the DevTools code, if it was one).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Reply {
    pub id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ReplyError>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReplyError {
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<i64>,
}

/// An event of the shell: a name and its params, no `id`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Event {
    pub event: String,
    #[serde(default)]
    pub params: Value,
}

/// A line from the shell.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Message {
    Reply(Reply),
    Event(Event),
}

/// What happens to a pane.
#[derive(Clone, Debug, PartialEq)]
pub enum PaneEvent {
    /// A DevTools event of the page.
    DevTools { method: String, params: Value },
    /// The pane went away.
    Closed,
}

/// The app's browser pane, from the host's side.
#[async_trait]
pub trait Pane: Send + Sync {
    async fn open(&self, options: &OpenParams) -> Result<(), Error>;
    async fn navigate(&self, url: &str) -> Result<(), Error>;
    /// Sends a DevTools command to the pane's page.
    async fn command(&self, method: &str, params: Value) -> Result<Value, CdpError>;
    /// Events from now on. A receiver that falls behind misses events.
    fn events(&self) -> broadcast::Receiver<PaneEvent>;
    async fn bounds(&self) -> Result<Rect, Error>;
    async fn set_bounds(&self, bounds: Rect) -> Result<(), Error>;
    /// The pane as a JPEG.
    async fn picture(&self, quality: u8) -> Result<Vec<u8>, Error>;
    async fn close(&self) -> Result<(), Error>;
}

/// A DevTools client over a pane, so that the engine speaks to it as to Chromium. The pane is one
/// page: commands go to it whatever session they name, and its events have no session. It closes
/// when the pane does.
pub fn pane_client(pane: Arc<dyn Pane>) -> CdpClient {
    let (out, mut commands) = mpsc::channel::<String>(64);
    let (answers, input) = mpsc::channel::<String>(256);
    let client = CdpClient::from_frames(out, input);
    let mut events = pane.events();
    let (events_to, hearing) = (answers.clone(), client.clone());
    tokio::spawn(async move {
        loop {
            let event = tokio::select! {
                () = hearing.closed() => return,
                event = events.recv() => event,
            };
            match event {
                Ok(PaneEvent::DevTools { method, params }) => {
                    if events_to.send(json!({"method": method, "params": params}).to_string()).await.is_err() {
                        return;
                    }
                }
                Ok(PaneEvent::Closed) | Err(broadcast::error::RecvError::Closed) => {
                    hearing.close("The browser pane is gone.");
                    return;
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {}
            }
        }
    });
    tokio::spawn(async move {
        while let Some(frame) = commands.recv().await {
            let Ok(message) = serde_json::from_str::<Value>(&frame) else { continue };
            let (Some(id), Some(method)) = (message.at("id").as_u64(), message.text("method").map(str::to_owned)) else { continue };
            let params = message.at("params").clone();
            let (pane, answers) = (pane.clone(), answers.clone());
            tokio::spawn(async move {
                let answer = match pane.command(&method, params).await {
                    Ok(result) => json!({"id": id, "result": result}),
                    Err(error) => json!({"id": id, "error": {"code": error.code.unwrap_or(-32000), "message": error.message}}),
                };
                let _ = answers.send(answer.to_string()).await;
            });
        }
    });
    client
}

// ── a pane across a socket ──────────────────────────────────────────────────────────────────────

/// Sends one request to the shell and waits for its reply.
#[async_trait]
pub trait Link: Send + Sync {
    async fn request(&self, method: &str, params: Value) -> Result<Value, CdpError>;
}

/// A [`Pane`] that talks to the shell through a [`Link`] and hears its events from a channel.
pub struct RemotePane {
    link: Arc<dyn Link>,
    events: broadcast::Sender<PaneEvent>,
}

impl RemotePane {
    pub fn new(link: Arc<dyn Link>, events: broadcast::Sender<PaneEvent>) -> Self {
        Self { link, events }
    }

    async fn ask(&self, method: &str, params: Value) -> Result<Value, Error> {
        self.link.request(method, params).await.map_err(Error::from)
    }
}

#[async_trait]
impl Pane for RemotePane {
    async fn open(&self, options: &OpenParams) -> Result<(), Error> {
        self.ask(OPEN, serde_json::to_value(options)?).await.map(drop)
    }

    async fn navigate(&self, url: &str) -> Result<(), Error> {
        self.ask(NAVIGATE, json!({"url": url})).await.map(drop)
    }

    async fn command(&self, method: &str, params: Value) -> Result<Value, CdpError> {
        self.link.request(COMMAND, json!({"method": method, "params": params})).await
    }

    fn events(&self) -> broadcast::Receiver<PaneEvent> {
        self.events.subscribe()
    }

    async fn bounds(&self) -> Result<Rect, Error> {
        let reply = self.ask(BOUNDS, json!({})).await?;
        Ok(serde_json::from_value(reply)?)
    }

    async fn set_bounds(&self, bounds: Rect) -> Result<(), Error> {
        self.ask(SET_BOUNDS, serde_json::to_value(bounds)?).await.map(drop)
    }

    async fn picture(&self, quality: u8) -> Result<Vec<u8>, Error> {
        let reply = self.ask(PICTURE, json!({"quality": quality})).await?;
        let data = reply.text("data").ok_or_else(|| Error::new("The browser pane gave no picture."))?;
        base64::engine::general_purpose::STANDARD.decode(data).map_err(|_| Error::new("The browser pane gave no picture."))
    }

    async fn close(&self) -> Result<(), Error> {
        self.ask(CLOSE, json!({})).await.map(drop)
    }
}

type Waiting = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, CdpError>>>>>;

/// A [`Link`] over a stream of lines: JSON messages, one to a line. Use [`LineLink::serve`].
pub struct LineLink {
    out: mpsc::Sender<String>,
    waiting: Waiting,
    seq: std::sync::atomic::AtomicU64,
}

/// Removes the entry of a request that stopped waiting.
struct Forget {
    waiting: Waiting,
    id: u64,
}

impl Drop for Forget {
    fn drop(&mut self) {
        self.waiting.lock().remove(&self.id);
    }
}

impl LineLink {
    /// Starts talking to a shell on a socket (or any pair of streams). Gives the link and a
    /// [`RemotePane`] on it. When the stream ends, every waiting request fails and the pane is told
    /// it is closed.
    pub fn serve<R, W>(reader: R, mut writer: W) -> (Arc<Self>, RemotePane)
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (out, mut lines) = mpsc::channel::<String>(64);
        let waiting: Waiting = Arc::default();
        let link = Arc::new(Self { out, waiting: waiting.clone(), seq: std::sync::atomic::AtomicU64::new(0) });
        let (events, _) = broadcast::channel(256);
        let sender = events.clone();
        tokio::spawn(async move {
            while let Some(line) = lines.recv().await {
                if writer.write_all(line.as_bytes()).await.is_err() || writer.write_all(b"\n").await.is_err() || writer.flush().await.is_err() {
                    return;
                }
            }
        });
        tokio::spawn(async move {
            let mut lines = BufReader::new(reader).split(b'\n');
            while let Ok(Some(line)) = lines.next_segment().await {
                let Some(message) = read_message(&line).and_then(|message| serde_json::from_value::<Message>(message).ok()) else {
                    // Nothing else will answer the request it belongs to.
                    let job = Label::of(&line).id.and_then(|id| waiting.lock().remove(&id));
                    if let Some(job) = job {
                        let _ = job.send(Err(CdpError::new("The browser pane's answer could not be read.")));
                    }
                    continue;
                };
                match message {
                    Message::Reply(reply) => {
                        let job = waiting.lock().remove(&reply.id);
                        if let Some(job) = job {
                            let _ = job.send(match reply.error {
                                Some(error) => Err(CdpError { message: error.message, code: error.code, method: None, data: None }),
                                None => Ok(reply.result.unwrap_or_else(|| json!({}))),
                            });
                        }
                    }
                    Message::Event(event) if event.event == EVENT_DEVTOOLS => {
                        if let Some(method) = event.params.text("method") {
                            let _ = sender.send(PaneEvent::DevTools { method: method.to_owned(), params: event.params.at("params").clone() });
                        }
                    }
                    Message::Event(event) if event.event == EVENT_CLOSED => {
                        let _ = sender.send(PaneEvent::Closed);
                    }
                    Message::Event(_) => {}
                }
            }
            let gone = std::mem::take(&mut *waiting.lock());
            for (_, job) in gone {
                let _ = job.send(Err(CdpError::new("The browser pane is gone.")));
            }
            let _ = sender.send(PaneEvent::Closed);
        });
        let pane = RemotePane::new(link.clone(), events);
        (link, pane)
    }
}

#[async_trait]
impl Link for LineLink {
    async fn request(&self, method: &str, params: Value) -> Result<Value, CdpError> {
        let id = self.seq.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        let (done, answered) = oneshot::channel();
        self.waiting.lock().insert(id, done);
        let _forget = Forget { waiting: self.waiting.clone(), id };
        let line = serde_json::to_string(&Request { id, method: method.to_owned(), params }).map_err(|error| CdpError::new(error.to_string()))?;
        if self.out.send(line).await.is_err() {
            return Err(CdpError::new("The browser pane is gone."));
        }
        answered.await.unwrap_or_else(|_| Err(CdpError::new("The browser pane is gone.")))
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::duplex;

    use super::*;

    /// A shell that answers the pane's requests.
    async fn shell(stream: tokio::io::DuplexStream) {
        let (read, mut write) = tokio::io::split(stream);
        let mut lines = BufReader::new(read).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let request: Request = serde_json::from_str(&line).unwrap();
            let result = match request.method.as_str() {
                COMMAND => json!({"echo": request.params.at("method")}),
                BOUNDS => json!({"x": 1.0, "y": 2.0, "width": 300.0, "height": 200.0}),
                PICTURE => json!({"data": base64::engine::general_purpose::STANDARD.encode([1u8, 2, 3])}),
                _ => json!({}),
            };
            let reply = if request.method == NAVIGATE {
                json!({"id": request.id, "error": {"message": "No way", "code": -5}})
            } else {
                json!({"id": request.id, "result": result})
            };
            write.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
            if request.method == COMMAND {
                let event = json!({"event": EVENT_DEVTOOLS, "params": {"method": "Page.loadEventFired", "params": {"timestamp": 1}}});
                write.write_all(format!("{event}\n").as_bytes()).await.unwrap();
            }
        }
    }

    #[tokio::test]
    async fn a_pane_over_lines_answers_requests_and_hears_events() {
        let (host, far) = duplex(4096);
        tokio::spawn(shell(far));
        let (read, write) = tokio::io::split(host);
        let (_link, pane) = LineLink::serve(read, write);
        let mut events = pane.events();
        pane.open(&OpenParams { url: None, visible: true }).await.unwrap();
        assert_eq!(pane.bounds().await.unwrap(), Rect { x: 1.0, y: 2.0, width: 300.0, height: 200.0 });
        assert_eq!(pane.picture(60).await.unwrap(), vec![1, 2, 3]);
        let error = pane.navigate("https://example.com/").await.unwrap_err();
        assert_eq!(error.message(), "No way");
        assert_eq!(pane.command("Page.enable", json!({})).await.unwrap(), json!({"echo": "Page.enable"}));
        assert_eq!(events.recv().await.unwrap(), PaneEvent::DevTools { method: "Page.loadEventFired".into(), params: json!({"timestamp": 1}) });
    }

    #[tokio::test]
    async fn a_line_that_cannot_be_read_fails_only_its_own_request() {
        let (host, far) = duplex(4096);
        let (read, write) = tokio::io::split(host);
        let (_link, pane) = LineLink::serve(read, write);
        let mut events = pane.events();
        let pane = Arc::new(pane);
        let ask = |method: &'static str| {
            let pane = pane.clone();
            tokio::spawn(async move { pane.command(method, json!({})).await })
        };
        let (far_read, mut far_write) = tokio::io::split(far);
        let mut lines = BufReader::new(far_read).lines();
        let first = ask("DOM.getDocument");
        lines.next_line().await.unwrap();
        let second = ask("Runtime.evaluate");
        lines.next_line().await.unwrap();
        // Not JSON, not UTF-8, and then two messages with half an emoji, as Electron writes them.
        far_write.write_all(b"{\"id\":1,\"result\":{\"root\":}}\n\xff\xfe\n").await.unwrap();
        far_write.write_all(br#"{"event":"pane.devtools","params":{"method":"Page.titled","params":{"title":"cut \ud83d"}}}"#).await.unwrap();
        far_write.write_all(b"\n{\"id\":2,\"result\":{\"value\":\"cut \\ud83d\"}}\n").await.unwrap();
        assert_eq!(first.await.unwrap().unwrap_err().message, "The browser pane's answer could not be read.");
        assert_eq!(second.await.unwrap().unwrap(), json!({"value": "cut \u{fffd}"}));
        assert_eq!(events.recv().await.unwrap(), PaneEvent::DevTools { method: "Page.titled".into(), params: json!({"title": "cut \u{fffd}"}) });
    }

    #[tokio::test]
    async fn the_engines_client_speaks_to_a_pane_and_ends_with_it() {
        let (host, far) = duplex(4096);
        tokio::spawn(shell(far));
        let (read, write) = tokio::io::split(host);
        let (_link, pane) = LineLink::serve(read, write);
        let client = pane_client(Arc::new(pane));
        let result = client.send("Runtime.evaluate", json!({}), crate::cdp::SendOptions::default()).await.unwrap();
        assert_eq!(result, json!({"echo": "Runtime.evaluate"}));
        assert!(!client.is_closed());
    }
}

//! The connections of computer use's live models (`computer-duplex.mjs`, `computer-rtc.mjs`,
//! `computer-gemini.mjs`): a WebSocket to a provider, the data channel of a ChatGPT subscription
//! session, and the one-use Gemini Live session Voice makes.

use std::{
    sync::{
        Arc, OnceLock, Weak,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, Result, Value, json};
use bk_computer::{
    Signal,
    feature::ComputerFeature,
    neighbours::{Chatgpt, Connect, Connection, GeminiRequest, SocketOptions, Wire, WireEvent},
};
use bk_core::BoxFuture;
use bk_peer::{
    offer::{Line, LineEvent, Offered, Said},
    rtc::WebRtc,
};
use bk_plans::Plans;
use bk_voice::{
    codex::CodexVoice,
    voice::{Adapter, CodexHelper, LocalHelper, LocalModels, Voice},
};
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use tokio::sync::{Semaphore, mpsc};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{
        Message,
        client::IntoClientRequest,
        http::{HeaderName, HeaderValue},
        protocol::WebSocketConfig,
    },
};
use tokio_util::sync::CancellationToken;

/// The most a subscription session's line may say at once.
const MOST_SAID: usize = 2_000_000;
/// The most a socket holds, each way: what came and was not read yet, and what was given to send and
/// is not written. A line holds as much by its own count.
const MOST_UNREAD: usize = 8_000_000;
const MOST_UNSENT: usize = 8_000_000;
/// What a message counts for besides its bytes, so that many small ones are bounded too.
const EACH: usize = 256;

fn interrupted() -> Error {
    Error::new("The computer-use connection was interrupted.")
}

/// What computer use connects with: `neighbours.connect`, `.voice` and `.chatgpt`.
pub struct LiveConnections {
    /// Nothing where Codex isn't one of this host's providers.
    codex: Option<Arc<CodexVoice>>,
    voice: Arc<Voice>,
    rtc: WebRtc,
}

impl LiveConnections {
    pub fn new(codex: Option<Arc<CodexVoice>>, voice: Arc<Voice>) -> Arc<Self> {
        Arc::new(Self { codex, voice, rtc: WebRtc::default() })
    }
}

// ── WebSocket ──

/// One end of a connection, as the loop that writes and reads it keeps it.
struct Socket {
    write: mpsc::UnboundedSender<String>,
    open: Arc<AtomicBool>,
    queued: Arc<AtomicUsize>,
    stop: CancellationToken,
}

impl Wire for Socket {
    #[allow(deprecated)] // `try_update` is newer than the oldest Rust this builds with.
    fn send(&self, text: &str) -> Result<()> {
        if !self.is_open() {
            return Err(interrupted());
        }
        let room = |queued: usize| queued.checked_add(text.len()).filter(|queued| *queued <= MOST_UNSENT);
        if self.queued.try_update(Ordering::Relaxed, Ordering::Relaxed, room).is_err() {
            return Err(Error::new("The computer-use connection isn't taking what it is sent."));
        }
        self.write.send(text.to_owned()).map_err(|_| interrupted())
    }

    fn buffered(&self) -> usize {
        self.queued.load(Ordering::Relaxed)
    }

    fn is_open(&self) -> bool {
        self.open.load(Ordering::Acquire)
    }

    fn terminate(&self) {
        self.open.store(false, Ordering::Release);
        self.stop.cancel();
    }
}

/// Opens the WebSocket in the background and tells what happens on it. A redirect is an error.
fn socket(url: &str, headers: Vec<(String, String)>, options: SocketOptions) -> Result<Connection> {
    // What names the address or a header is not repeated: it may hold a key.
    let unavailable = || Error::new("The computer-use connection is unavailable.");
    let mut request = url.into_client_request().map_err(|_| unavailable())?;
    for (name, value) in headers {
        let name = HeaderName::try_from(name).map_err(|_| unavailable())?;
        request.headers_mut().insert(name, HeaderValue::try_from(value).map_err(|_| unavailable())?);
    }
    let (write, mut waiting) = mpsc::unbounded_channel::<String>();
    let (events, rx) = mpsc::unbounded_channel();
    let (open, queued, stop) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicUsize::new(0)), CancellationToken::new());
    let wire = Arc::new(Socket { write, open: open.clone(), queued: queued.clone(), stop: stop.clone() });
    tokio::spawn(async move {
        let config = WebSocketConfig::default().max_message_size(Some(options.max_payload)).max_frame_size(Some(options.max_payload));
        let opening = tokio::time::timeout(Duration::from_millis(options.handshake_ms), connect_async_with_config(request, Some(config), false));
        let made = tokio::select! {
            () = stop.cancelled() => return,
            made = opening => made,
        };
        let Ok(Ok((connection, _))) = made else {
            let _ = events.send(WireEvent::Error);
            return;
        };
        let (mut sink, mut stream) = connection.split();
        open.store(true, Ordering::Release);
        let _ = events.send(WireEvent::Open);
        let reading = async {
            let unread = Arc::new(Semaphore::new(MOST_UNREAD));
            while let Some(message) = stream.next().await {
                let (bytes, binary) = match message {
                    Ok(Message::Text(text)) => (text.as_bytes().to_vec(), false),
                    Ok(Message::Binary(bytes)) => (bytes.to_vec(), true),
                    Ok(Message::Close(_)) => break,
                    Ok(_) => continue,
                    Err(_) => {
                        let _ = events.send(WireEvent::Error);
                        break;
                    }
                };
                // More than the task has read: it ends here rather than go on with a hole in it.
                let Ok(held) = unread.clone().try_acquire_many_owned(u32::try_from(bytes.len() + EACH).unwrap_or(u32::MAX)) else {
                    let _ = events.send(WireEvent::Error);
                    break;
                };
                if events.send(WireEvent::Message { bytes, binary, held: Some(held) }).is_err() {
                    break;
                }
            }
        };
        // Reading goes on while something is being written.
        let writing = async {
            while let Some(text) = waiting.recv().await {
                let size = text.len();
                if sink.send(Message::text(text)).await.is_err() {
                    let _ = events.send(WireEvent::Error);
                    break;
                }
                queued.fetch_sub(size, Ordering::Relaxed);
            }
        };
        tokio::select! {
            () = stop.cancelled() => {}
            () = reading => {}
            () = writing => {}
        }
        open.store(false, Ordering::Release);
        let _ = events.send(WireEvent::Close);
    });
    Ok(Connection { wire, events: rx })
}

// ── the subscription's data channel ──

/// The line, once the offer is made.
struct Subscription {
    line: Arc<Mutex<Option<Arc<Line>>>>,
    stop: CancellationToken,
}

impl Wire for Subscription {
    fn send(&self, text: &str) -> Result<()> {
        match self.line.lock().clone() {
            Some(line) if line.send(text) => Ok(()),
            _ => Err(Error::new("The subscription real-time channel closed.")),
        }
    }

    fn buffered(&self) -> usize {
        self.line.lock().as_ref().map_or(0, |line| line.buffered())
    }

    fn is_open(&self) -> bool {
        self.line.lock().as_ref().is_some_and(|line| line.is_open())
    }

    fn terminate(&self) {
        self.stop.cancel();
        if let Some(line) = self.line.lock().clone() {
            line.close();
        }
    }
}

/// Offers the channel, has the subscription's Codex answer it, and tells what comes until it ends.
async fn negotiate(codex: Arc<CodexVoice>, rtc: WebRtc, system: String, held: Arc<Mutex<Option<Arc<Line>>>>, events: &mpsc::UnboundedSender<WireEvent>) {
    let Ok(Offered { sdp, line, events: mut said }) = rtc.offer("oai-events").await else { return };
    *held.lock() = Some(line.clone());
    let closed = Arc::downgrade(&line);
    let on_close = Arc::new(move || {
        if let Some(line) = closed.upgrade() {
            line.close();
        }
    });
    let Ok(session) = codex.computer(sdp, system, on_close).await else { return };
    /// Ends Codex's session however this ends, also when it is given up.
    struct Session(Arc<CodexVoice>, String);
    impl Drop for Session {
        fn drop(&mut self) {
            self.0.stop_computer(&self.1);
        }
    }
    let _session = Session(codex.clone(), session.id.clone());
    if line.answer(session.sdp).await.is_err() {
        return;
    }
    while let Some(event) = said.recv().await {
        let event = match event {
            LineEvent::Open => WireEvent::Open,
            LineEvent::Text(Said { text, held }) if text.len() <= MOST_SAID => WireEvent::Message { bytes: text.into_bytes(), binary: false, held: Some(held) },
            // The task hears that the line failed, after what it already has.
            LineEvent::Overrun => {
                let _ = events.send(WireEvent::Error);
                break;
            }
            LineEvent::Text(_) | LineEvent::Closed => break,
        };
        if events.send(event).is_err() {
            break;
        }
    }
}

impl Connect for LiveConnections {
    fn websocket(&self, url: &str, headers: Vec<(String, String)>, options: SocketOptions) -> BoxFuture<Result<Connection>> {
        let made = socket(url, headers, options);
        Box::pin(async move { made })
    }

    fn chatgpt(&self, system: &str, signal: Signal) -> BoxFuture<Result<Connection>> {
        let (codex, rtc, system) = (self.codex.clone(), self.rtc.clone(), system.to_owned());
        Box::pin(async move {
            signal.check()?;
            let codex = codex.ok_or_else(|| Error::new("A live connection isn't available on this computer."))?;
            let (events, rx) = mpsc::unbounded_channel();
            let (line, stop) = (Arc::new(Mutex::new(None)), CancellationToken::new());
            let wire = Arc::new(Subscription { line: line.clone(), stop: stop.clone() });
            tokio::spawn(async move {
                tokio::select! {
                    biased;
                    () = stop.cancelled() => {}
                    _ = signal.stopped() => {}
                    () = negotiate(codex, rtc, system, line.clone(), &events) => {}
                }
                if let Some(line) = line.lock().take() {
                    line.close();
                }
                let _ = events.send(WireEvent::Close);
            });
            Ok(Connection { wire, events: rx })
        })
    }
}

impl Chatgpt for LiveConnections {
    fn computer(&self) -> bool {
        self.codex.is_some()
    }
}

// ── what Voice gives ──

impl bk_computer::neighbours::Voice for LiveConnections {
    fn has_key(&self, provider: &str) -> bool {
        self.voice.has_key(provider)
    }

    fn live_models(&self, provider: &str) -> BoxFuture<Vec<(String, String)>> {
        let (voice, provider) = (self.voice.clone(), provider.to_owned());
        Box::pin(async move {
            let Ok(options) = voice.options("live", &json!(provider), None).await else { return Vec::new() };
            let named = |model: &Value| Some((model.text("id")?.to_owned(), model.text("name")?.to_owned()));
            options.list("models").iter().filter_map(named).collect()
        })
    }

    fn live_gemini(&self, request: GeminiRequest, signal: Signal) -> BoxFuture<Result<Value>> {
        let voice = self.voice.clone();
        Box::pin(async move {
            let GeminiRequest { model, voice: named, instructions, tools } = request;
            tokio::select! {
                _ = signal.stopped() => Err(interrupted()),
                session = voice.live_gemini(model, named, instructions, tools) => session,
            }
        })
    }
}

/// Voice's adapter, with computer use told when the Gemini key changes (`onGeminiConnectionChanged` of
/// `runtime.mjs`): a task on Gemini Live stops, and the apps look at the providers again.
pub struct GeminiWatch {
    inner: Arc<dyn Adapter>,
    told: OnceLock<(Weak<ComputerFeature>, Weak<Plans>)>,
}

impl GeminiWatch {
    pub fn new(inner: Arc<dyn Adapter>) -> Arc<Self> {
        Arc::new(Self { inner, told: OnceLock::new() })
    }

    /// Computer use is made after voice.
    pub fn connect(&self, computer: &Arc<ComputerFeature>, plans: &Arc<Plans>) {
        let _ = self.told.set((Arc::downgrade(computer), Arc::downgrade(plans)));
    }
}

impl Adapter for GeminiWatch {
    fn local(&self) -> Option<Arc<dyn LocalHelper>> {
        self.inner.local()
    }
    fn codex(&self) -> Option<Arc<dyn CodexHelper>> {
        self.inner.codex()
    }
    fn local_models(&self) -> Option<Arc<dyn LocalModels>> {
        self.inner.local_models()
    }
    fn permit(&self) -> Result<()> {
        self.inner.permit()
    }
    fn gemini_connection_changed(&self) {
        self.inner.gemini_connection_changed();
        let Some((computer, plans)) = self.told.get() else { return };
        if let Some(computer) = computer.upgrade() {
            computer.provider_changed("gemini-live");
        }
        if let Some(plans) = plans.upgrade() {
            plans.revision_changed();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_peer::{ChannelEvent, Connector as _, IceConfig, PcEvent};
    use bk_voice::codex::{Callbacks, Connector, Notified, Peer, PeerError, Served};
    use tokio::{io::AsyncReadExt, io::AsyncWriteExt, net::TcpListener};
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

    async fn soon<T>(what: &str, future: impl Future<Output = T>) -> T {
        tokio::time::timeout(Duration::from_secs(20), future).await.unwrap_or_else(|_| panic!("no {what}"))
    }

    fn options(max_payload: usize) -> SocketOptions {
        SocketOptions { max_payload, handshake_ms: 12_000 }
    }

    #[tokio::test]
    async fn a_live_socket_carries_the_headers_and_both_ways_and_ends_with_the_other_side() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut asked = (String::new(), String::new());
            #[allow(clippy::result_large_err)]
            let told = |request: &Request, response: Response| {
                asked = (request.uri().to_string(), request.headers()["authorization"].to_str().unwrap().to_owned());
                Ok(response)
            };
            let mut socket = tokio_tungstenite::accept_hdr_async(stream, told).await.unwrap();
            socket.send(Message::text("{\"type\":\"session.created\"}")).await.unwrap();
            let heard = socket.next().await.unwrap().unwrap().into_text().unwrap().to_string();
            socket.send(Message::binary(vec![1u8, 2])).await.unwrap();
            socket.close(None).await.unwrap();
            (asked, heard)
        });
        let url = format!("ws://{address}/v1/realtime?model=m");
        let headers = vec![("Authorization".to_owned(), "Bearer not-a-real-key".to_owned())];
        let Connection { wire, mut events } = socket(&url, headers, options(1_000)).unwrap();
        assert!(wire.send("early").is_err(), "nothing is sent before it opens");
        assert!(matches!(soon("open", events.recv()).await, Some(WireEvent::Open)));
        assert!(wire.is_open());
        assert!(matches!(soon("text", events.recv()).await, Some(WireEvent::Message { binary: false, .. })));
        wire.send("{\"type\":\"session.update\"}").unwrap();
        assert!(matches!(soon("binary", events.recv()).await, Some(WireEvent::Message { binary: true, bytes, .. }) if bytes == [1, 2]));
        assert!(matches!(soon("close", events.recv()).await, Some(WireEvent::Close)));
        assert!(!wire.is_open());
        let ((path, key), heard) = server.await.unwrap();
        assert_eq!((path.as_str(), key.as_str()), ("/v1/realtime?model=m", "Bearer not-a-real-key"));
        assert_eq!(heard, "{\"type\":\"session.update\"}");
    }

    #[tokio::test]
    async fn a_live_socket_follows_no_redirect_and_takes_no_oversized_message() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut asked = [0u8; 2048];
            let _ = stream.read(&mut asked).await;
            let elsewhere = format!("HTTP/1.1 302 Found\r\nLocation: ws://{address}/elsewhere\r\nContent-Length: 0\r\n\r\n");
            stream.write_all(elsewhere.as_bytes()).await.unwrap();
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let _ = socket.send(Message::text("x".repeat(2_000))).await;
            let _ = socket.next().await;
        });
        let url = format!("ws://{address}/v1/realtime");
        let mut redirected = socket(&url, Vec::new(), options(1_000)).unwrap();
        assert!(matches!(soon("refusal", redirected.events.recv()).await, Some(WireEvent::Error)));
        // The next connection is the second one the server takes: the redirect was not followed.
        let mut large = socket(&url, Vec::new(), options(1_000)).unwrap();
        assert!(matches!(soon("open", large.events.recv()).await, Some(WireEvent::Open)));
        assert!(matches!(soon("too large", large.events.recv()).await, Some(WireEvent::Error)));
        assert!(matches!(soon("close", large.events.recv()).await, Some(WireEvent::Close)));
    }

    #[tokio::test]
    async fn a_live_socket_that_is_not_read_fails_in_order_and_holds_no_more_than_its_cap() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            for number in 0..100 {
                if socket.send(Message::text(format!("{number:03}{}", "x".repeat(500_000)))).await.is_err() {
                    break;
                }
            }
            let _ = socket.next().await;
        });
        let started = std::time::Instant::now();
        let Connection { wire, mut events } = socket(&format!("ws://{address}/v1/realtime"), Vec::new(), options(6_000_000)).unwrap();
        // Nothing is read until the connection has ended.
        while !wire.is_open() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        while wire.is_open() {
            assert!(started.elapsed() < Duration::from_secs(2), "the connection has not ended");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(matches!(soon("open", events.recv()).await, Some(WireEvent::Open)));
        let mut kept = Vec::new();
        let end = loop {
            match soon("event", events.recv()).await {
                Some(WireEvent::Message { bytes, held, .. }) => kept.push((bytes, held)),
                other => break other,
            }
        };
        assert!(matches!(end, Some(WireEvent::Error)), "{end:?}");
        assert!(matches!(soon("close", events.recv()).await, Some(WireEvent::Close)));
        assert!(!kept.is_empty() && kept.iter().map(|(bytes, _)| bytes.len()).sum::<usize>() <= MOST_UNREAD, "{}", kept.len());
        for (number, (bytes, _)) in kept.iter().enumerate() {
            assert_eq!(&bytes[..3], format!("{number:03}").as_bytes());
        }
    }

    #[tokio::test]
    async fn a_live_socket_whose_other_side_reads_nothing_refuses_more_than_its_cap_and_ends_at_once() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (done, held_open) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let _socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let _ = held_open.await;
        });
        let Connection { wire, mut events } = socket(&format!("ws://{address}/v1/realtime"), Vec::new(), options(1_000)).unwrap();
        assert!(matches!(soon("open", events.recv()).await, Some(WireEvent::Open)));
        let started = std::time::Instant::now();
        let chunk = "x".repeat(500_000);
        let mut taken = 0;
        let refused = loop {
            if let Err(error) = wire.send(&chunk) {
                break error;
            }
            taken += 1;
            assert!(wire.buffered() <= MOST_UNSENT, "{}", wire.buffered());
            assert!(taken < 200, "nothing was refused");
            // The writer takes what it can until the other side's window is full.
            tokio::time::sleep(Duration::from_millis(1)).await;
        };
        assert_eq!(refused.message(), "The computer-use connection isn't taking what it is sent.");
        // It is in the middle of a write, and the stop ends it all the same.
        wire.terminate();
        assert!(matches!(soon("close", events.recv()).await, Some(WireEvent::Close)));
        assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
        drop(done);
    }

    /// A stand-in `codex app-server` whose realtime start is answered by a peer on this computer.
    struct Codex {
        seen: Mutex<Vec<String>>,
        notified: Mutex<Option<Notified>>,
        /// The peer that answered, for the test to speak through.
        answered: mpsc::UnboundedSender<mpsc::UnboundedReceiver<PcEvent>>,
        held: Arc<Mutex<Vec<Arc<dyn bk_peer::Connection>>>>,
    }

    impl Peer for Codex {
        fn request(&self, method: &str, params: Value, _timeout: Duration) -> BoxFuture<std::result::Result<Value, PeerError>> {
            self.seen.lock().push(method.to_owned());
            let answer = match method {
                "account/read" => json!({"account": {"type": "chatgpt"}}),
                "config/read" => json!({"config": {}}),
                "thread/start" => json!({"thread": {"id": "thread-1"}}),
                "thread/realtime/start" => {
                    let offer = params.at("transport").text("sdp").unwrap().to_owned();
                    let (notified, answered, held) = (self.notified.lock().clone().unwrap(), self.answered.clone(), self.held.clone());
                    tokio::spawn(async move {
                        let config = IceConfig { servers: Vec::new(), policy: None };
                        let (peer, mut events) = WebRtc::bound_to(vec!["127.0.0.1:0".to_owned()]).connect(config).await.unwrap();
                        peer.accept(offer).await.unwrap();
                        peer.answer().await.unwrap();
                        while !matches!(events.recv().await, Some(PcEvent::GatheringDone) | None) {}
                        let sdp = peer.local_sdp().await.unwrap();
                        held.lock().push(peer);
                        let _ = answered.send(events);
                        notified("thread/realtime/sdp", &json!({"threadId": "thread-1", "sdp": sdp}));
                    });
                    json!({})
                }
                _ => json!({}),
            };
            Box::pin(async move { Ok(answer) })
        }
        fn notify(&self, _method: &str, _params: Value) {}
        fn on_notification(&self, handler: Notified) {
            *self.notified.lock() = Some(handler);
        }
        fn on_request(&self, _handler: Arc<dyn Fn(String, Value) -> BoxFuture<Served> + Send + Sync>) {}
        fn exited(&self) -> BoxFuture<()> {
            Box::pin(std::future::pending())
        }
        fn close(&self) -> BoxFuture<()> {
            self.seen.lock().push("closed".to_owned());
            Box::pin(async {})
        }
    }

    struct Spawns(Arc<Codex>);

    impl Connector for Spawns {
        fn connect(&self) -> BoxFuture<Result<Arc<dyn Peer>>> {
            let peer: Arc<dyn Peer> = self.0.clone();
            Box::pin(async move { Ok(peer) })
        }
        fn signed_in(&self) -> BoxFuture<bool> {
            Box::pin(async { true })
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_subscriptions_channel_is_negotiated_through_codex_and_ends_its_session() {
        let (answered, mut peers) = mpsc::unbounded_channel();
        let codex = Arc::new(Codex { seen: Mutex::default(), notified: Mutex::default(), answered, held: Arc::default() });
        let callbacks = Callbacks {
            on_tool: Arc::new(|_, _, _| Box::pin(async { Ok(String::new()) })),
            on_event: Arc::new(|_, _| {}),
            on_session: Arc::new(|_, _| {}),
            bot_name: Arc::new(String::new),
            log: Arc::new(|_| {}),
        };
        let sessions = CodexVoice::new(Arc::new(Spawns(codex.clone())), callbacks);
        let dir = tempfile::tempdir().unwrap();
        let mut voice = bk_voice::voice::Options::new(dir.path().to_owned(), bk_voice::net::Network::new().unwrap());
        voice.on_change = Arc::new(|| {});
        let live = Arc::new(LiveConnections { codex: Some(sessions), voice: Voice::new(voice), rtc: WebRtc::bound_to(vec!["127.0.0.1:0".to_owned()]) });
        let abort = bk_computer::Abort::new();
        let Connection { wire, mut events } = live.chatgpt("Look only.", abort.signal()).await.unwrap();
        let mut answerer = soon("answer", peers.recv()).await.unwrap();
        let channel = loop {
            match soon("channel", answerer.recv()).await {
                Some(PcEvent::Channel(channel)) => break channel,
                Some(_) => {}
                None => panic!("the peer ended"),
            }
        };
        let mut heard = channel.events;
        assert_eq!(channel.label, "oai-events");
        assert!(matches!(soon("open", events.recv()).await, Some(WireEvent::Open)));
        assert_eq!(soon("peer open", heard.recv()).await, Some(ChannelEvent::Open));
        wire.send("{\"type\":\"session.update\"}").unwrap();
        // The answering side may hear that the channel opened twice.
        let mut next = soon("text", heard.recv()).await;
        while next == Some(ChannelEvent::Open) {
            next = soon("text", heard.recv()).await;
        }
        assert_eq!(next, Some(ChannelEvent::Text));
        // Only text is said on this line: anything else ends it, and Codex's session with it.
        assert!(channel.io.send(vec![1]).await);
        assert!(matches!(soon("close", events.recv()).await, Some(WireEvent::Close)));
        assert!(wire.send("late").is_err());
        soon("stop", async {
            while !codex.seen.lock().iter().any(|method| method == "closed") {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        assert_eq!(codex.seen.lock().iter().filter(|method| *method == "thread/realtime/stop").count(), 1);
    }
}

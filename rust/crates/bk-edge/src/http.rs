//! The listener on the local network.
//!
//! What it checks by itself needs no key and no knowledge of the workspace: who may connect at all,
//! how much may be sent, and that a call names a session before anything of it is read.
//!
//! Follows desktop/desktop/link/http.mjs.

use std::{
    collections::HashMap,
    convert::Infallible,
    io,
    net::{IpAddr, SocketAddr},
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    task::{Context, Poll},
    time::Duration,
};

use bk_base::{Map, Value, json, now_ms};
use bk_gate::addresses::is_near;
use bk_ipc::{Peer, RpcError};
use bk_linkextras::{FollowGuard, STREAM_FORMAT, STREAM_HEADER, STREAM_PART, STREAM_STUCK_MS, STREAM_TYPE, Socket, answer_frame, stream_frame};
use bk_proto::edge::{Answer, Credit, Hello, Request as Asked, Via, Webhook, ask, said};
use bytes::{Bytes, BytesMut};
use http_body_util::{BodyExt, Either, Full};
use hyper::{
    HeaderMap, Method, Request, Response, StatusCode,
    body::{Body, Frame, Incoming},
    header::{CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, HeaderValue, ORIGIN},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use parking_lot::Mutex;
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{Semaphore, mpsc},
};
use tokio_util::sync::CancellationToken;

const PREFIX: &str = "/botkins/v1/";
const MAX_RPC: usize = 6 * 1024 * 1024;
const MAX_BODY: usize = 64 * 1024;
const MAX_PROFILE: usize = 512 * 1024;
/// A body that is too large is still read, up to this much, so that the sender gets the refusal.
const DRAINED: usize = 32 * 1024 * 1024;
const MAX_CONNECTIONS: usize = 256;
const MAX_PER_ADDRESS: usize = 24;
const HEADER_TIME: Duration = Duration::from_secs(10);
const BODY_TIME: Duration = Duration::from_secs(120);

/// Pieces of the follows under way, by the number of their call.
pub(crate) type Streams = Mutex<HashMap<u64, mpsc::Sender<Bytes>>>;

/// What every connection is served with.
pub(crate) struct Shared {
    pub peer: std::sync::OnceLock<Peer>,
    pub hello: Mutex<Hello>,
    pub streams: Streams,
    pub calls: AtomicU64,
}

impl Shared {
    fn peer(&self) -> Result<&Peer, Refused> {
        self.peer.get().ok_or(FAILED)
    }
}

/// Why a request isn't served.
struct Refused(u16, &'static str);

const FAILED: Refused = Refused(500, "failed");

impl From<RpcError> for Refused {
    fn from(error: RpcError) -> Self {
        tracing::debug!("a request could not be handed on: {}", error.message);
        FAILED
    }
}

type Out = Response<Either<Full<Bytes>, Streamed>>;

/// The body of a follow: frames as they come.
struct Streamed(mpsc::Receiver<io::Result<Bytes>>);

impl Body for Streamed {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, io::Error>>> {
        self.0.poll_recv(cx).map(|next| next.map(|bytes| bytes.map(Frame::data)))
    }
}

/// Listens until `stop`. Ends with an error when the listener itself does.
pub(crate) async fn listen(listener: TcpListener, shared: Arc<Shared>, stop: CancellationToken) -> io::Result<()> {
    let open: Arc<Mutex<HashMap<IpAddr, usize>>> = Arc::default();
    let room = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        let accepted = tokio::select! {
            () = stop.cancelled() => return Ok(()),
            accepted = listener.accept() => accepted,
        };
        let (stream, from) = match accepted {
            Ok(accepted) => accepted,
            // Out of files or memory for a moment: the ones that are connected go on, and the next
            // one is let in when there is room again.
            Err(error) => {
                tracing::debug!("a connection could not be taken: {error}");
                tokio::time::sleep(Duration::from_millis(250)).await;
                continue;
            }
        };
        // One device can't keep every other out.
        let Ok(place) = room.clone().try_acquire_owned() else { continue };
        let Some(own) = Place::take(&open, from.ip()) else { continue };
        let (shared, over) = (shared.clone(), stop.child_token());
        tokio::spawn(async move {
            let _places = (place, own);
            tokio::select! {
                () = over.cancelled() => {}
                () = serve(stream, from, shared) => {}
            }
        });
    }
}

struct Place {
    open: Arc<Mutex<HashMap<IpAddr, usize>>>,
    address: IpAddr,
}

impl Place {
    fn take(open: &Arc<Mutex<HashMap<IpAddr, usize>>>, address: IpAddr) -> Option<Self> {
        let mut held = open.lock();
        let count = held.entry(address).or_default();
        if *count >= MAX_PER_ADDRESS {
            return None;
        }
        *count += 1;
        Some(Self { open: open.clone(), address })
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let mut held = self.open.lock();
        if let Some(count) = held.get_mut(&self.address) {
            *count -= 1;
            if *count == 0 {
                held.remove(&self.address);
            }
        }
    }
}

async fn serve(stream: TcpStream, from: SocketAddr, shared: Arc<Shared>) {
    let _ = stream.set_nodelay(true);
    let answer = service_fn(move |request| {
        let shared = shared.clone();
        async move {
            Ok::<_, Infallible>(match handle(request, from, shared).await {
                Ok(answer) => answer,
                Err(Refused(status, code)) => whole(status, true, bk_base::js::stringify(&json!({"error": code})).into()),
            })
        }
    });
    let mut connection = http1::Builder::new();
    connection.keep_alive(true).header_read_timeout(HEADER_TIME).timer(TokioTimer::new());
    if let Err(error) = connection.serve_connection(TokioIo::new(stream), answer).await {
        tracing::debug!("a connection ended: {error}");
    }
}

fn whole(status: u16, json: bool, body: Bytes) -> Out {
    let length = body.len();
    let mut answer = Response::new(Either::Left(Full::new(body)));
    *answer.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let headers = answer.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(if json { "application/json" } else { "application/octet-stream" }));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(CONTENT_LENGTH, HeaderValue::from(length));
    answer
}

/// The background page of a Chromium extension names itself; a web page would too, and has no
/// business here.
fn may_call(origin: &str) -> bool {
    origin.strip_prefix("chrome-extension://").is_some_and(|id| id.len() == 32 && id.bytes().all(|byte| (b'a'..=b'p').contains(&byte)))
}

fn text<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

async fn body(request: Request<Incoming>, most: usize) -> Result<Bytes, Refused> {
    let said = text(request.headers(), "content-length").and_then(|length| length.parse::<usize>().ok()).unwrap_or(0);
    let mut incoming = request.into_body();
    if said > most {
        // The sender is still writing: it reads the answer only when it is done, and a closed connection is no answer.
        if said <= DRAINED {
            let drain = async { while incoming.frame().await.is_some_and(|frame| frame.is_ok()) {} };
            let _ = tokio::time::timeout(BODY_TIME, drain).await;
        }
        return Err(Refused(413, "too_large"));
    }
    let read = async {
        let mut bytes = BytesMut::with_capacity(said.min(most));
        while let Some(frame) = incoming.frame().await {
            let Ok(data) = frame.map_err(|_| FAILED)?.into_data() else { continue };
            if bytes.len() + data.len() > most {
                return Err(Refused(413, "too_large"));
            }
            bytes.extend_from_slice(&data);
        }
        Ok(bytes.freeze())
    };
    tokio::time::timeout(BODY_TIME, read).await.unwrap_or(Err(Refused(408, "timeout")))
}

async fn handle(request: Request<Incoming>, from: SocketAddr, shared: Arc<Shared>) -> Result<Out, Refused> {
    // Only this computer, the local network and a tailnet may call, and never a web page.
    if !is_near(from.ip()) {
        return Err(Refused(403, "far"));
    }
    if let Some(origin) = request.headers().get(ORIGIN)
        && !origin.to_str().is_ok_and(may_call)
    {
        return Err(Refused(403, "origin"));
    }
    let path = request.uri().path().to_owned();
    let route = path.strip_prefix(PREFIX).ok_or(Refused(404, "not_found"))?;
    if route == "hello" && request.method() == Method::GET {
        return Ok(whole(200, true, bk_base::js::stringify(&hello(&shared.hello.lock(), now_ms())).into()));
    }
    if request.method() != Method::POST {
        return Err(Refused(405, "method"));
    }
    if let Some(id) = route.strip_prefix("webhooks/") {
        return webhook(id, request, &shared).await;
    }
    let most = match route {
        "rpc" => MAX_RPC,
        "profile" => MAX_PROFILE,
        "pair" | "join" | "session" => MAX_BODY,
        _ => return Err(Refused(404, "not_found")),
    };
    let peer = shared.peer()?;
    let session = text(request.headers(), "x-botkins-session").unwrap_or_default().to_owned();
    if route == "rpc" && !peer.request::<_, bool>(ask::CHECK, &json!({"session": session})).await? {
        return Err(Refused(401, "session"));
    }
    let streams = route == "rpc" && text(request.headers(), STREAM_HEADER) == Some(STREAM_FORMAT);
    let body = body(request, most).await?;
    let call = shared.calls.fetch_add(1, Ordering::Relaxed) + 1;
    let asked = Asked { call, route: route.to_owned(), session, from: from.ip().to_string(), via: Via::Http, follow: streams, pressure: 0.0 };
    if streams {
        return Ok(stream(asked, body, shared.clone()));
    }
    // When the device leaves, this is dropped, and with it the request.
    let (answer, bytes) = peer.request_bytes::<_, Answer>(ask::SERVE, &asked, body).await?;
    Ok(whole(answer.status, answer.json, bytes))
}

/// What anybody may know, as it is at this moment: a code that ran out isn't open, however busy the
/// workspace is.
fn hello(held: &Hello, now: i64) -> Value {
    let mut hello = held.hello.clone();
    hello.insert("pairing".into(), (held.pairing_until > now).into());
    if held.join_until <= now {
        hello.shift_remove("join");
    }
    Value::Object(hello)
}

async fn webhook(id: &str, request: Request<Incoming>, shared: &Shared) -> Result<Out, Refused> {
    if id.is_empty() || id.contains('/') {
        return Err(Refused(404, "not_found"));
    }
    let mut headers = Map::new();
    for name in request.headers().keys() {
        let values: Vec<String> = request.headers().get_all(name).iter().map(|value| String::from_utf8_lossy(value.as_bytes()).into_owned()).collect();
        headers.insert(name.as_str().to_owned(), values.join(", ").into());
    }
    let hook = Webhook { route: id.to_owned(), method: request.method().to_string(), headers };
    let body = body(request, MAX_BODY).await?;
    let (answer, bytes) = shared.peer()?.request_bytes::<_, Answer>(ask::WEBHOOK, &hook, body).await?;
    Ok(whole(answer.status, true, bytes))
}

/// Answers a call as a stream: the pieces of a follow as they come, and the call's answer last. The
/// head goes at once, so the device knows that the stream is open.
fn stream(asked: Asked, body: Bytes, shared: Arc<Shared>) -> Out {
    // One frame waits for the socket at a time. Text that a slow device didn't take is never sent
    // later: the next piece is the newest state.
    let (out, frames) = mpsc::channel(1);
    let (piece, pieces) = mpsc::channel(2);
    let call = asked.call;
    shared.streams.lock().insert(call, piece);
    tokio::spawn(async move {
        if pump(asked, body, &shared, &out, pieces).await.is_err() {
            let _ = out.try_send(Err(io::Error::other("the stream was cut")));
        }
        shared.streams.lock().remove(&call);
    });
    let mut answer = Response::new(Either::Right(Streamed(frames)));
    answer.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static(STREAM_TYPE));
    answer.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    answer
}

async fn pump(asked: Asked, body: Bytes, shared: &Shared, out: &mpsc::Sender<io::Result<Bytes>>, mut pieces: mpsc::Receiver<Bytes>) -> Result<(), Refused> {
    let peer = shared.peer()?;
    let call = asked.call;
    let mut guard = FollowGuard::default();
    let answering = peer.request_bytes::<_, Answer>(ask::SERVE, &asked, body);
    tokio::pin!(answering);
    loop {
        tokio::select! {
            biased;
            // It left: the request goes with it.
            () = out.closed() => return Ok(()),
            Some(piece) = pieces.recv() => {
                put(out, stream_frame(STREAM_PART, &piece)).await?;
                let pressure = taken(out, &mut guard).await.ok_or(Refused(500, "stuck"))?;
                peer.event(said::CREDIT, &Credit { call, ready: true, pressure }).await?;
            }
            answered = &mut answering => {
                let (answer, bytes) = answered?;
                return put(out, answer_frame(answer.status, &bytes)).await;
            }
        }
    }
}

/// Waits until the socket took what was put, and gives how pressed it is then. Nothing when it takes
/// nothing for too long.
async fn taken(out: &mpsc::Sender<io::Result<Bytes>>, guard: &mut FollowGuard) -> Option<f64> {
    let (full, free) = (Socket { need_drain: true, ..Socket::default() }, Socket::default());
    if out.try_reserve().is_err() {
        guard.ready(now_ms(), full);
        let _ = tokio::time::timeout(Duration::from_millis(STREAM_STUCK_MS as u64), out.reserve()).await.ok()?;
        // It was full until now.
        guard.ready(now_ms(), full);
    }
    let now = now_ms();
    guard.ready(now, free);
    Some(guard.pressure(now, free))
}

/// Hands a frame to the connection, which has to take it in time.
async fn put(out: &mpsc::Sender<io::Result<Bytes>>, frame: Vec<u8>) -> Result<(), Refused> {
    match tokio::time::timeout(Duration::from_millis(STREAM_STUCK_MS as u64), out.send(Ok(frame.into()))).await {
        Ok(_) => Ok(()),
        Err(_) => Err(Refused(500, "stuck")),
    }
}

#[cfg(test)]
mod tests {
    use bk_base::Json;

    use super::*;

    #[test]
    fn only_an_extension_may_name_an_origin() {
        assert!(may_call("chrome-extension://abcdefghijklmnopabcdefghijklmnop"));
        for origin in
            ["https://example.com", "null", "chrome-extension://abcdefghijklmnopabcdefghijklmnop/", "chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"]
        {
            assert!(!may_call(origin), "{origin}");
        }
    }

    #[test]
    fn a_code_that_ran_out_is_not_open() {
        let held = Hello { hello: json!({"botkins": 1, "join": true, "teamworkBoot": "b"}).as_object().cloned().unwrap(), pairing_until: 10, join_until: 20 };
        assert_eq!(hello(&held, 5), json!({"botkins": 1, "join": true, "teamworkBoot": "b", "pairing": true}));
        assert_eq!(hello(&held, 15).get("pairing"), Some(&json!(false)));
        assert!(hello(&held, 20).get("join").is_none() && hello(&held, 20).text("teamworkBoot").is_some());
    }

    #[test]
    fn one_address_holds_only_so_many_connections() {
        let open = Arc::default();
        let address: IpAddr = "10.0.0.1".parse().unwrap();
        let held: Vec<Place> = (0..MAX_PER_ADDRESS).map(|_| Place::take(&open, address).expect("room")).collect();
        assert!(Place::take(&open, address).is_none() && Place::take(&open, "10.0.0.2".parse().unwrap()).is_some());
        drop(held);
        assert!(Place::take(&open, address).is_some() && open.lock().is_empty());
    }
}

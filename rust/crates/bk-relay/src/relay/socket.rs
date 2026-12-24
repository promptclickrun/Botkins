//! The real socket: a WebSocket to the relay with its own heartbeat, so a busy host can never make a live seat look dead.
//!
//! Follows mobile/link-host/relay-socket.mjs. Two tasks serve one socket. The writer owns the sending half and writes what the link queued;
//! it may stall for as long as the relay does not read. The reader owns the rest: the receiving half, the pings, the deadline and the
//! orders of the link. It never waits for a write, so a heartbeat is kept and a close is carried out whatever the writer is stuck on, and
//! a stalled write is cancelled by ending the writer. What the link queued for writing holds a [`Reserved`] claim that is let go when the
//! message has been written or when it is dropped unwritten, so the count of what waits is right however a message ends.

use std::sync::Arc;
use std::sync::atomic::AtomicUsize;
use std::time::Duration;

use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio::task::JoinHandle;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::{self, Message as Frame, client::IntoClientRequest, protocol::WebSocketConfig};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use super::api::{Dial, Event, Incoming, Message, Out, Reserved, Wire};
use super::scheduler::SocketId;

/// How long a close waits for what the writer has in hand before the writer is ended.
const CLOSE_GRACE: Duration = Duration::from_millis(500);

/// Opens real sockets.
#[derive(Clone, Copy, Debug, Default)]
pub struct Sockets;

impl Dial for Sockets {
    fn dial(&self, socket: SocketId, url: &str, protocols: &[String], events: UnboundedSender<(SocketId, Event)>) -> Result<Wire, String> {
        let mut request = url.into_client_request().map_err(|error| error.to_string())?;
        let offered = protocols.join(", ");
        request.headers_mut().insert("Sec-WebSocket-Protocol", offered.parse().map_err(|_| "the subprotocols are not a header".to_owned())?);
        let (out, orders) = unbounded_channel();
        let buffered = Arc::new(AtomicUsize::new(0));
        let incoming = Arc::new(Incoming::default());
        tokio::spawn(run(socket, request, orders, events, incoming.clone()));
        Ok(Wire { out, buffered, counted: true, incoming, heartbeat: true })
    }
}

type Sink = SplitSink<WebSocketStream<MaybeTlsStream<TcpStream>>, Frame>;

/// What the writer is given.
enum Write {
    /// A frame of the link's, with the claim on the room it takes.
    Data(Frame, Reserved),
    /// A control frame (a ping, a close): it goes ahead of the data that waits.
    Control(Frame),
}

/// The writer ends when it has written a close, when a write fails (it says so), or when it is aborted.
struct Writer {
    data: UnboundedSender<(Frame, Reserved)>,
    control: UnboundedSender<Frame>,
    task: JoinHandle<()>,
    failed: UnboundedReceiver<()>,
}

impl Writer {
    fn start(mut sink: Sink) -> Self {
        let (data, mut data_rx) = unbounded_channel::<(Frame, Reserved)>();
        let (control, mut control_rx) = unbounded_channel::<Frame>();
        let (said, failed) = unbounded_channel();
        let task = tokio::spawn(async move {
            loop {
                let next = tokio::select! {
                    biased;
                    frame = control_rx.recv() => frame.map(Write::Control),
                    item = data_rx.recv() => item.map(|(frame, room)| Write::Data(frame, room)),
                };
                let Some(next) = next else {
                    let _ = sink.close().await;
                    return;
                };
                let (frame, _room) = match next {
                    Write::Data(frame, room) => (frame, Some(room)),
                    Write::Control(frame) => (frame, None),
                };
                let closing = matches!(frame, Frame::Close(_));
                if sink.send(frame).await.is_err() {
                    let _ = said.send(());
                    return;
                }
                if closing {
                    let _ = sink.close().await;
                    return;
                }
            }
        });
        Self { data, control, task, failed }
    }

    /// Queues a frame. It is never waited for here.
    fn queue(&self, frame: Frame, room: Reserved) {
        let _ = self.data.send((frame, room));
    }

    fn control(&self, frame: Frame) {
        let _ = self.control.send(frame);
    }

    /// Ends the writer, whatever it is in the middle of. What it had queued is dropped, and its claims with it.
    fn cancel(self) {
        self.task.abort();
    }

    /// Lets the writer write a close, and ends it if it has not done so in a moment (a relay that does not read).
    async fn close(self, frame: Option<Frame>) {
        if let Some(frame) = frame {
            self.control(frame);
        }
        let Self { data, control, mut task, failed } = self;
        drop((data, control));
        if tokio::time::timeout(CLOSE_GRACE, &mut task).await.is_err() {
            task.abort();
        }
        drop(failed);
    }
}

fn closing(code: u16) -> Frame {
    Frame::Close(Some(tungstenite::protocol::CloseFrame { code: code.into(), reason: "".into() }))
}

async fn run(
    socket: SocketId,
    request: tungstenite::handshake::client::Request,
    mut orders: UnboundedReceiver<Out>,
    events: UnboundedSender<(SocketId, Event)>,
    incoming: Arc<Incoming>,
) {
    let end = |code: u16| drop(events.send((socket, Event::Close(code))));
    let config = WebSocketConfig::default().max_message_size(Some(16 * 1024 * 1024)).max_frame_size(Some(16 * 1024 * 1024));
    let Ok((stream, _)) = tokio_tungstenite::connect_async_with_config(request, Some(config), false).await else { return end(1006) };
    let (sink, mut heard) = stream.split();
    let mut writer = Writer::start(sink);
    let _ = events.send((socket, Event::Open));
    let mut beat: Option<(Duration, Duration)> = None;
    let mut next_ping: Option<Instant> = None;
    let mut sent: Option<Instant> = None;
    let mut dead: Option<Instant> = None;
    loop {
        let wake = [next_ping, dead].into_iter().flatten().min();
        tokio::select! {
            order = orders.recv() => match order {
                // The link let go of this socket: it closes, and says nothing more.
                None => return writer.close(None).await,
                Some(Out::Send(message, room)) => {
                    let frame = match message { Message::Text(text) => Frame::text(text), Message::Binary(bytes) => Frame::binary(bytes) };
                    writer.queue(frame, room);
                }
                Some(Out::Close(code)) => return writer.close(Some(Frame::Close(code.map(|code| tungstenite::protocol::CloseFrame { code: code.into(), reason: "".into() })))).await,
                Some(Out::Heartbeat { interval_ms, timeout_ms }) => {
                    let (interval, timeout) = (Duration::from_millis(interval_ms.max(1) as u64), Duration::from_millis(timeout_ms.max(1) as u64));
                    beat = Some((interval, timeout));
                    next_ping = Some(Instant::now() + interval);
                }
                Some(Out::Probe) => {
                    if let Some((_, timeout)) = beat {
                        let now = Instant::now();
                        next_ping = Some(now);
                        // An answer that was on its way before is not waited for any longer than a new one.
                        dead = dead.map(|at| at.min(now + timeout));
                    }
                }
            },
            failed = writer.failed.recv() => {
                // A write failed, or the writer ended by itself: the socket is gone.
                let _ = failed;
                return end(1006);
            }
            message = heard.next() => match message {
                None | Some(Err(_)) => return { writer.cancel(); end(1006) },
                Some(Ok(Frame::Close(frame))) => return { writer.cancel(); end(frame.map_or(1005, |frame| u16::from(frame.code))) },
                Some(Ok(Frame::Text(text))) => {
                    dead = None;
                    let started = sent.take();
                    if text.as_str() == "pong" {
                        if let Some(started) = started {
                            let _ = events.send((socket, Event::Rtt(started.elapsed().as_secs_f64() * 1000.0)));
                        }
                        continue;
                    }
                    if !incoming.take(text.len()) {
                        writer.close(Some(closing(4010))).await;
                        return end(4010);
                    }
                    let _ = events.send((socket, Event::Message(Message::Text(text.as_str().to_owned()))));
                }
                Some(Ok(Frame::Binary(bytes))) => {
                    dead = None;
                    sent = None;
                    if !incoming.take(bytes.len()) {
                        writer.close(Some(closing(4010))).await;
                        return end(4010);
                    }
                    let _ = events.send((socket, Event::Message(Message::Binary(bytes.to_vec()))));
                }
                // The library answers pings itself; any frame shows the socket is alive.
                Some(Ok(_)) => dead = None,
            },
            () = async { match wake { Some(at) => tokio::time::sleep_until(at).await, None => std::future::pending().await } } => {
                let now = Instant::now();
                if dead.is_some_and(|at| at <= now) {
                    // No answer in time, perhaps because the relay does not read: what the writer is stuck on is cancelled.
                    writer.cancel();
                    return end(1006);
                }
                if let (Some((interval, timeout)), Some(at)) = (beat, next_ping)
                    && at <= now
                {
                    next_ping = Some(now + interval);
                    if sent.is_none() {
                        sent = Some(now);
                        writer.control(Frame::text("ping"));
                        dead = Some(now + timeout);
                    }
                }
            }
        }
    }
}

//! The link over a socket that counts: the room is claimed before a frame is queued, so what the pressure reads is exactly what waits to be
//! written, text and binary alike, and it is zero again when all of it was written or dropped.

use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use bk_relay::relay::wire::request_frame;
use bk_relay::relay::{Call, Dial, Event, Hooks, Incoming, Message, Options, Out, RelayHost, Reply, Route, Serve, Served, SocketId, Wire};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

type Held = Arc<Mutex<Option<(SocketId, UnboundedSender<(SocketId, Event)>, UnboundedReceiver<Out>)>>>;

struct Counting(Held);

impl Dial for Counting {
    fn dial(&self, socket: SocketId, _url: &str, _protocols: &[String], events: UnboundedSender<(SocketId, Event)>) -> Result<Wire, String> {
        let (out, orders) = unbounded_channel();
        self.0.lock().unwrap_or_else(PoisonError::into_inner).get_or_insert((socket, events, orders));
        Ok(Wire { out, buffered: Arc::new(AtomicUsize::new(0)), counted: true, incoming: Arc::new(Incoming::default()), heartbeat: false })
    }
}

struct Answers;

impl Serve for Answers {
    fn serve(&self, call: Call) -> Served {
        Box::pin(async move { Ok(Reply { status: 200, body: vec![5; 20_000 + call.body.len()], priority: None }) })
    }
}

struct Quiet;

impl Hooks for Quiet {}

async fn settle() {
    for _ in 0..40 {
        tokio::task::yield_now().await;
    }
}

#[tokio::test(start_paused = true)]
async fn the_count_is_what_waits_and_zero_when_it_is_written_or_dropped() {
    let held: Held = Arc::default();
    let mut options = Options::new("https://relay.example.com", bk_relay::relay::new_relay_key());
    options.group = Some("G".repeat(43));
    options.dial = Arc::new(Counting(held.clone()));
    options.random = Arc::new(|| 0.5);
    let link = RelayHost::new(options, Arc::new(Answers), Arc::new(Quiet));
    link.start();
    settle().await;
    let (socket, events) = {
        let held = held.lock().unwrap_or_else(PoisonError::into_inner);
        let (socket, events, _) = held.as_ref().expect("a socket was dialled");
        (*socket, events.clone())
    };
    events.send((socket, Event::Open)).expect("open");
    settle().await;
    for id in 1..=6u32 {
        let frame = request_frame([1; 8], [2; 8], id, Route::Rpc, "ok", &vec![0; id as usize * 100]);
        events.send((socket, Event::Message(Message::Binary(frame)))).expect("a request");
    }
    settle().await;
    // Everything the link wrote is still unwritten here: the receiver holds it, claims and all.
    let mut waiting = Vec::new();
    let mut size = 0;
    {
        let mut held = held.lock().unwrap_or_else(PoisonError::into_inner);
        let (_, _, orders) = held.as_mut().expect("a socket");
        while let Ok(order) = orders.try_recv() {
            if let Out::Send(message, room) = order {
                size += match &message {
                    Message::Text(text) => text.len(),
                    Message::Binary(bytes) => bytes.len(),
                };
                waiting.push(room);
            }
        }
    }
    assert!(size > 100_000, "{size} bytes were written");
    let pressure = link.pressure().await.expect("a pressure");
    assert_eq!(pressure.buffered_bytes, size, "what the pressure counts is what waits");
    // Written (or dropped): the claims go, and so does the count.
    drop(waiting);
    let pressure = link.pressure().await.expect("a pressure");
    assert_eq!(pressure.buffered_bytes, 0);
    // A ping is text, and is counted the same way: the link's own timer sends one with no heartbeat of the socket's.
    tokio::time::advance(Duration::from_secs(6)).await;
    settle().await;
    let mut claims = Vec::new();
    {
        let mut held = held.lock().unwrap_or_else(PoisonError::into_inner);
        let (_, _, orders) = held.as_mut().expect("a socket");
        while let Ok(order) = orders.try_recv() {
            if let Out::Send(Message::Text(text), room) = order {
                assert_eq!(text, "ping");
                claims.push(room);
            }
        }
    }
    let texts = claims.len();
    let pressure = link.pressure().await.expect("a pressure");
    assert_eq!(pressure.buffered_bytes, claims.iter().map(bk_relay::relay::Reserved::size).sum::<usize>());
    drop(claims);
    assert!(texts >= 1);
    assert_eq!(link.pressure().await.expect("a pressure").buffered_bytes, 0);
    link.stop();
}

//! The real socket against a relay of our own on this computer: what is written is counted from the moment it is queued until it is written
//! or dropped, and a relay that stops reading can neither pile up what is queued nor hold the heartbeat or a close behind a stalled write.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use bk_relay::relay::{Dial, Event, Message, Out, Reserved, Sockets, Wire};
use futures_util::StreamExt;
use tokio::net::TcpListener;
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};
use tokio::task::JoinHandle;

const LIMIT: usize = 4 * 1024 * 1024;

/// A relay that accepts one socket and then reads it, or holds it without reading.
async fn relay(reads: bool) -> (String, JoinHandle<usize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let url = format!("ws://{}", listener.local_addr().expect("an address"));
    let task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.expect("a client");
        let socket = tokio_tungstenite::accept_hdr_async(
            stream,
            |_: &tokio_tungstenite::tungstenite::handshake::server::Request, mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                // The client offers subprotocols; the relay picks the first, as it does.
                response.headers_mut().insert("Sec-WebSocket-Protocol", "botkins.host.v3".parse().expect("a header"));
                Ok(response)
            },
        )
        .await
        .expect("a socket");
        if !reads {
            // Holds the socket and never reads it: the client's writes fill the system's buffers and stall.
            tokio::time::sleep(Duration::from_secs(30)).await;
            return 0;
        }
        let (_, mut heard) = socket.split();
        let mut count = 0;
        while let Some(Ok(message)) = heard.next().await {
            if message.is_text() || message.is_binary() {
                count += 1;
            }
        }
        count
    });
    (url, task)
}

async fn dial(url: &str) -> (Wire, UnboundedReceiver<(u64, Event)>) {
    let (events, received) = unbounded_channel();
    let wire = Sockets.dial(1, url, &["botkins.host.v3".to_owned()], events).expect("a dial");
    (wire, received)
}

async fn opened(received: &mut UnboundedReceiver<(u64, Event)>) {
    let (_, event) = tokio::time::timeout(Duration::from_secs(5), received.recv()).await.expect("in time").expect("an event");
    assert_eq!(event, Event::Open);
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    let began = Instant::now();
    while !done() {
        assert!(began.elapsed() < Duration::from_secs(5), "waited for {what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn queue(wire: &Wire, message: Message) -> bool {
    let size = match &message {
        Message::Text(text) => text.len(),
        Message::Binary(bytes) => bytes.len(),
    };
    let Some(room) = Reserved::take(&wire.buffered, size, LIMIT) else { return false };
    wire.out.send(Out::Send(message, room)).is_ok()
}

#[tokio::test]
async fn what_is_written_is_counted_until_it_is_written_and_then_the_count_is_zero() {
    let (url, server) = relay(true).await;
    let (wire, mut events) = dial(&url).await;
    opened(&mut events).await;
    let mut sent = 0;
    for index in 0..300usize {
        let message = if index % 3 == 0 { Message::Text("n".repeat(1 + index * 7)) } else { Message::Binary(vec![index as u8; 100 + index * 1000]) };
        // A line that is full waits: what was written makes room.
        while !queue(&wire, message.clone()) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        sent += 1;
        assert!(wire.buffered.load(Ordering::Relaxed) <= LIMIT);
    }
    until("the line to empty", || wire.buffered.load(Ordering::Relaxed) == 0).await;
    let _ = wire.out.send(Out::Close(None));
    assert_eq!(server.await.expect("the relay"), sent);
}

#[tokio::test]
async fn a_relay_that_stops_reading_cannot_make_the_line_grow_and_a_close_does_not_wait_for_it() {
    let (url, server) = relay(false).await;
    let (wire, mut events) = dial(&url).await;
    opened(&mut events).await;
    let part = vec![9u8; 256 * 1024];
    let mut refused = false;
    for round in 0..200 {
        if !queue(&wire, Message::Binary(part.clone())) {
            refused = true;
            break;
        }
        assert!(wire.buffered.load(Ordering::Relaxed) <= LIMIT);
        if round % 4 == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
    assert!(refused, "the line took everything it was given");
    assert!(wire.buffered.load(Ordering::Relaxed) > 0);
    // Texts count too, and a count is never taken off for what was not added: after the close all of it is given back.
    let began = Instant::now();
    wire.out.send(Out::Close(Some(1000))).expect("the socket still takes orders");
    until("the socket to let go", || wire.out.is_closed()).await;
    assert!(began.elapsed() < Duration::from_millis(1500), "closing took {:?}", began.elapsed());
    until("the count to reach zero", || wire.buffered.load(Ordering::Relaxed) == 0).await;
    server.abort();
}

/// The computer slept: the relay may be gone since long, and the next ping of the heartbeat is far away.
#[tokio::test]
async fn a_probe_finds_a_dead_relay_at_once() {
    let (url, server) = relay(false).await;
    let (wire, mut events) = dial(&url).await;
    opened(&mut events).await;
    wire.out.send(Out::Heartbeat { interval_ms: 60_000, timeout_ms: 200 }).expect("an order");
    wire.out.send(Out::Probe).expect("an order");
    let (_, event) = tokio::time::timeout(Duration::from_secs(3), events.recv()).await.expect("the socket ended in time").expect("an event");
    assert!(matches!(event, Event::Close(1006)), "{event:?}");
    server.abort();
}

#[tokio::test]
async fn a_stalled_write_does_not_hold_the_heartbeat_the_socket_is_ended_when_no_answer_comes() {
    let (url, server) = relay(false).await;
    let (wire, mut events) = dial(&url).await;
    opened(&mut events).await;
    let part = vec![1u8; 256 * 1024];
    for _ in 0..100 {
        if !queue(&wire, Message::Binary(part.clone())) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    wire.out.send(Out::Heartbeat { interval_ms: 100, timeout_ms: 300 }).expect("an order");
    let began = Instant::now();
    let ended = loop {
        let (_, event) = tokio::time::timeout(Duration::from_secs(3), events.recv()).await.expect("the socket ended in time").expect("an event");
        if let Event::Close(code) = event {
            break code;
        }
    };
    assert_eq!(ended, 1006);
    assert!(began.elapsed() < Duration::from_millis(1500), "the heartbeat waited {:?}", began.elapsed());
    until("the count to reach zero", || wire.buffered.load(Ordering::Relaxed) == 0).await;
    server.abort();
}

#[tokio::test]
async fn text_that_was_never_claimed_takes_nothing_off_the_count() {
    let (url, server) = relay(true).await;
    let (wire, mut events) = dial(&url).await;
    opened(&mut events).await;
    let counted = Arc::new(AtomicUsize::new(0));
    // A text queued with no claim (the count is somebody else's) is written without the count going below what others hold.
    let held = Reserved::take(&wire.buffered, 1000, LIMIT).expect("room");
    wire.out.send(Out::Send(Message::Text("ping".repeat(500)), Reserved::none())).expect("an order");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(wire.buffered.load(Ordering::Relaxed), 1000);
    drop(held);
    assert_eq!(wire.buffered.load(Ordering::Relaxed), 0);
    assert_eq!(counted.load(Ordering::Relaxed), 0);
    let _ = wire.out.send(Out::Close(None));
    let _ = server.await;
}

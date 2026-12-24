//! The link over real sockets, against a relay of our own on this computer: a request goes in and its answer comes out sealed in the
//! frame the relay expects, junk from the relay is ignored, a relay that refuses is tried again with growing waits, and stop is quick.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use bk_relay::relay::wire::{request_frame, unhex};
use bk_relay::relay::{Call, Hooks, Options, RelayHost, Reply, Route, Serve, Served};
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

struct Ok200;

impl Serve for Ok200 {
    fn serve(&self, call: Call) -> Served {
        Box::pin(async move {
            Ok(Reply { status: 200, body: format!("ok:{}:{}", call.route.name(), String::from_utf8_lossy(&call.body)).into_bytes(), priority: None })
        })
    }
}

#[derive(Default)]
struct Told(Mutex<Vec<String>>);

impl Hooks for Told {
    fn changed(&self, connected: bool) {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).push(format!("changed {connected}"));
    }
    fn log(&self, line: &str) {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).push(line.to_owned());
    }
}

fn options(port: u16) -> Options {
    let mut options = Options::new(format!("http://127.0.0.1:{port}"), bk_relay::relay::new_relay_key());
    options.group = Some("G".repeat(43));
    options.fallback_v2 = false;
    options.random = Arc::new(|| 0.0);
    options
}

#[tokio::test]
async fn a_request_is_answered_and_junk_from_the_relay_is_ignored() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let port = listener.local_addr().expect("an address").port();
    let relay = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.expect("a client");
        let socket = tokio_tungstenite::accept_hdr_async(stream, |request: &Request, mut response: Response| {
            assert!(request.uri().path().starts_with("/v1/host/"), "the seat is taken at the room's address");
            response.headers_mut().insert("Sec-WebSocket-Protocol", "botkins.host.v3".parse().expect("a header"));
            Ok(response)
        })
        .await
        .expect("a socket");
        let (mut sink, mut heard) = socket.split();
        // Junk first: a short frame, a frame of nothing, a text that means nothing, a pong nobody asked for.
        sink.send(Message::binary(vec![1u8, 2, 3])).await.expect("junk");
        sink.send(Message::binary(Vec::<u8>::new())).await.expect("junk");
        sink.send(Message::text("what is this")).await.expect("junk");
        sink.send(Message::text("pong")).await.expect("junk");
        let conn: [u8; 8] = unhex("0102030405060708").and_then(|bytes| bytes.try_into().ok()).expect("conn");
        let from: [u8; 8] = unhex("a1a2a3a4a5a6a7a8").and_then(|bytes| bytes.try_into().ok()).expect("from");
        sink.send(Message::binary(request_frame(conn, from, 7, Route::Rpc, "s1", b"hi"))).await.expect("a request");
        let mut answers = Vec::new();
        while let Some(Ok(message)) = heard.next().await {
            match message {
                Message::Text(text) if text.as_str() == "ping" => sink.send(Message::text("pong")).await.expect("a pong"),
                Message::Binary(bytes) => {
                    answers.push(bytes.to_vec());
                    break;
                }
                _ => {}
            }
        }
        answers
    });
    let told = Arc::new(Told::default());
    let link = RelayHost::new(options(port), Arc::new(Ok200), told.clone());
    link.start();
    let answers = tokio::time::timeout(Duration::from_secs(10), relay).await.expect("an answer in time").expect("the relay");
    let answer = &answers[0];
    // [conn 8][0x02][id u32][status u16][body]
    assert_eq!(&answer[..8], &[1, 2, 3, 4, 5, 6, 7, 8]);
    assert_eq!(answer[8], 2);
    assert_eq!(u32::from_be_bytes(answer[9..13].try_into().expect("an id")), 7);
    assert_eq!(u16::from_be_bytes(answer[13..15].try_into().expect("a status")), 200);
    assert_eq!(&answer[15..], b"ok:rpc:hi");
    assert!(link.connected());
    let began = Instant::now();
    link.stop();
    for _ in 0..100 {
        if !link.connected() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(!link.connected() && began.elapsed() < Duration::from_secs(2), "stop took {:?}", began.elapsed());
    assert!(told.0.lock().unwrap_or_else(PoisonError::into_inner).iter().any(|line| line == "changed true"));
}

#[tokio::test]
async fn a_relay_that_refuses_is_tried_again_with_waits_that_grow() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let port = listener.local_addr().expect("an address").port();
    let times = Arc::new(Mutex::new(Vec::new()));
    let seen = times.clone();
    let relay = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            seen.lock().unwrap_or_else(PoisonError::into_inner).push(Instant::now());
            let mut buffer = [0u8; 2048];
            let _ = stream.read(&mut buffer).await;
            let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").await;
        }
    });
    let link = RelayHost::new(options(port), Arc::new(Ok200), Arc::new(Told::default()));
    link.start();
    let began = Instant::now();
    loop {
        if times.lock().unwrap_or_else(PoisonError::into_inner).len() >= 3 {
            break;
        }
        assert!(began.elapsed() < Duration::from_secs(10), "waited too long");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    link.stop();
    relay.abort();
    let times = times.lock().unwrap_or_else(PoisonError::into_inner).clone();
    let (first, second) = (times[1] - times[0], times[2] - times[1]);
    // With no jitter the waits are three quarters of one second, then of two.
    assert!(first >= Duration::from_millis(700) && first < Duration::from_millis(1200), "the first wait was {first:?}");
    assert!(second >= Duration::from_millis(1400) && second < Duration::from_millis(2200), "the second wait was {second:?}");
    assert!(!link.connected());
}

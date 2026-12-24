//! The relay socket against a small relay of the test's own (the wire format is the header of
//! `mobile/tests/fake-relay.ts`): requests become frames, parts and answers come back by id, a computer
//! that is not connected is told, and a socket is made once per entry.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use bk_linkclient::error::Failure;
use bk_linkclient::http::HttpFetch;
use bk_linkclient::relay::make_relay_host;
use bk_linkclient::socket::RelayFetch;
use bk_linkclient::wire::{Fetch, PartSink, Request, url_of};
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::handshake::server::{Request as Upgrade, Response as Upgraded};
use tokio_tungstenite::tungstenite::protocol::Message;
use tokio_util::sync::CancellationToken;

const ROOM: &str = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";

/// A relay that answers a hello with a canned body, an rpc with two parts and an answer, a pair with
/// "not connected", and a ping with a pong. It counts the sockets opened.
async fn fake_relay() -> (String, Arc<AtomicUsize>, Arc<Mutex<Vec<Vec<u8>>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let entry = make_relay_host(ROOM, &format!("127.0.0.1:{}", listener.local_addr().expect("an address").port()));
    let sockets = Arc::new(AtomicUsize::new(0));
    let frames: Arc<Mutex<Vec<Vec<u8>>>> = Arc::new(Mutex::new(vec![]));
    let (count, seen) = (sockets.clone(), frames.clone());
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { return };
            count.fetch_add(1, Ordering::SeqCst);
            let seen = seen.clone();
            tokio::spawn(async move {
                let handshake = |request: &Upgrade, mut response: Upgraded| {
                    assert_eq!(request.uri().path(), format!("/v1/room/{ROOM}"));
                    assert_eq!(request.headers().get("sec-websocket-protocol").and_then(|v| v.to_str().ok()), Some("botkins.phone.v1"));
                    response.headers_mut().insert("Sec-WebSocket-Protocol", "botkins.phone.v1".parse().expect("a header"));
                    Ok(response)
                };
                let Ok(mut socket) = tokio_tungstenite::accept_hdr_async(stream, handshake).await else { return };
                while let Some(Ok(message)) = socket.next().await {
                    match message {
                        Message::Text(text) if text.as_str() == "ping" => {
                            let _ = socket.send(Message::text("pong")).await;
                        }
                        Message::Binary(frame) => {
                            seen.lock().push(frame.to_vec());
                            let (id, route, session_len) = (&frame[1..5], frame[5], frame[6] as usize);
                            let body = &frame[7 + session_len..];
                            let reply = |kind: u8, rest: &[u8]| {
                                let mut out = vec![kind];
                                out.extend_from_slice(id);
                                out.extend_from_slice(rest);
                                Message::Binary(out.into())
                            };
                            match route {
                                1 => {
                                    let _ = socket
                                        .send(reply(0x02, &[&200u16.to_be_bytes()[..], br#"{"botkins":1,"serverId":"s","publicKey":"k"}"#].concat()))
                                        .await;
                                }
                                4 => {
                                    let _ = socket.send(reply(0x07, b"first part")).await;
                                    let _ = socket.send(reply(0x07, b"second part")).await;
                                    let _ = socket.send(reply(0x02, &[&200u16.to_be_bytes()[..], body].concat())).await;
                                }
                                _ => {
                                    let _ = socket.send(reply(0x03, &[])).await;
                                }
                            }
                        }
                        _ => {}
                    }
                }
            });
        }
    });
    (entry, sockets, frames)
}

fn relay() -> RelayFetch {
    RelayFetch::new(Arc::new(HttpFetch::new().expect("a transport")), Default::default())
}

#[tokio::test]
async fn a_request_for_a_relay_entry_goes_over_one_socket() {
    let (entry, sockets, frames) = fake_relay().await;
    let fetch = relay();
    let first = fetch.send(Request::get(url_of(&entry, "hello"), CancellationToken::new())).await.expect("a hello");
    assert!(first.ok);
    assert_eq!(first.json().expect("JSON")["serverId"], "s");
    // The frame: kind, id, route, session length, session, body.
    let frame = frames.lock()[0].clone();
    assert_eq!(frame[0], 0x01);
    assert_eq!(frame[5], 1);
    assert_eq!(frame[6], 0);
    // A second request uses the same socket.
    fetch.send(Request::get(url_of(&entry, "hello"), CancellationToken::new())).await.expect("a second hello");
    assert_eq!(sockets.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn follow_parts_come_to_the_sink_before_the_answer() {
    let (entry, _, frames) = fake_relay().await;
    let fetch = relay();
    let parts: Arc<Mutex<Vec<Vec<u8>>>> = Arc::new(Mutex::new(vec![]));
    let sink: PartSink = {
        let parts = parts.clone();
        Arc::new(move |part: &[u8]| {
            parts.lock().push(part.to_vec());
            Ok(())
        })
    };
    let mut request = Request::post(url_of(&entry, "rpc"), b"body".to_vec(), CancellationToken::new());
    request.headers.push(("x-botkins-session".into(), "session-1".into()));
    request.on_part = Some(sink);
    let answer = fetch.send(request).await.expect("an answer");
    assert_eq!(answer.body, b"body");
    assert_eq!(*parts.lock(), vec![b"first part".to_vec(), b"second part".to_vec()]);
    let frame = frames.lock()[0].clone();
    assert_eq!(&frame[6..7 + 9], b"\x09session-1");
}

#[tokio::test]
async fn a_part_the_sink_refuses_ends_the_request_with_its_error() {
    let (entry, _, _) = fake_relay().await;
    let fetch = relay();
    let sink: PartSink = Arc::new(|_: &[u8]| Err(Failure::Retry));
    let mut request = Request::post(url_of(&entry, "rpc"), vec![], CancellationToken::new());
    request.on_part = Some(sink);
    assert_eq!(fetch.send(request).await.expect_err("refused"), Failure::Retry);
}

#[tokio::test]
async fn a_computer_that_is_not_connected_is_told() {
    let (entry, _, _) = fake_relay().await;
    let fetch = relay();
    let error = fetch.send(Request::post(url_of(&entry, "pair"), vec![], CancellationToken::new())).await.expect_err("not connected");
    assert_eq!(error, Failure::transport("Your computer isn't connected to the relay"));
}

#[tokio::test]
async fn a_cancelled_request_ends_at_once_and_a_dead_relay_fails() {
    let (entry, _, _) = fake_relay().await;
    let fetch = relay();
    let cancel = CancellationToken::new();
    cancel.cancel();
    assert_eq!(fetch.send(Request::get(url_of(&entry, "hello"), cancel)).await.expect_err("cancelled"), Failure::Cancelled);
    // Nothing listens at this address.
    let nowhere = make_relay_host(ROOM, "127.0.0.1:9");
    let error = fetch.send(Request::get(url_of(&nowhere, "hello"), CancellationToken::new())).await.expect_err("no relay there");
    assert_eq!(error, Failure::transport("The relay connection closed"));
}

/// A relay that takes the handshake and then reads nothing until told to, as a peer that has stopped
/// listening does. When told, it reads to the end and says how many bytes of frames it got.
async fn deaf_relay() -> (String, tokio::sync::oneshot::Sender<()>, tokio::sync::oneshot::Receiver<usize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let entry = make_relay_host(ROOM, &format!("127.0.0.1:{}", listener.local_addr().expect("an address").port()));
    let (resume, resumed) = tokio::sync::oneshot::channel::<()>();
    let (finished, total) = tokio::sync::oneshot::channel::<usize>();
    tokio::spawn(async move {
        let Ok((stream, _)) = listener.accept().await else { return };
        let handshake = |_: &Upgrade, mut response: Upgraded| {
            response.headers_mut().insert("Sec-WebSocket-Protocol", "botkins.phone.v1".parse().expect("a header"));
            Ok(response)
        };
        let Ok(mut socket) = tokio_tungstenite::accept_hdr_async(stream, handshake).await else { return };
        let _ = resumed.await;
        let mut bytes = 0;
        while let Some(Ok(message)) = socket.next().await {
            if let Message::Binary(frame) = message {
                bytes += frame.len();
            }
        }
        let _ = finished.send(bytes);
    });
    (entry, resume, total)
}

#[tokio::test]
async fn a_burst_to_a_socket_that_reads_nothing_stays_bounded_and_ends_with_the_request() {
    let (entry, resume, total) = deaf_relay().await;
    let fetch = Arc::new(relay());
    let tokens: Vec<CancellationToken> = (0..40).map(|_| CancellationToken::new()).collect();
    let mut sends = tokio::task::JoinSet::new();
    for token in &tokens {
        let (fetch, url, token) = (fetch.clone(), url_of(&entry, "rpc"), token.clone());
        sends.spawn(async move { fetch.send(Request::post(url, vec![7u8; 1024 * 1024], token)).await });
    }
    // What the socket can't hold is refused at once, before it is queued: 40 MiB asked for, no more than 24 MiB room.
    let mut refused = 0;
    while let Ok(Some(done)) = tokio::time::timeout(std::time::Duration::from_millis(500), sends.join_next()).await {
        if let Ok(Err(Failure::Transport(message))) = done.map(|result| result.map(|_| ())) {
            assert!(message.contains("queue is full"), "{message}");
            refused += 1;
        }
    }
    assert!(refused >= 16, "{refused} of 40 were refused");
    for token in &tokens {
        token.cancel();
    }
    while sends.join_next().await.is_some() {}
    fetch.rest(true);
    // The peer listens again: what is left to read ends, because the writer was cancelled and the socket closed.
    let _ = resume.send(());
    let bytes = tokio::time::timeout(std::time::Duration::from_secs(10), total).await.expect("the socket ends").expect("a total");
    assert!(bytes <= 24 * 1024 * 1024, "{bytes} bytes were written");
}

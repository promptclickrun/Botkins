//! The direct transport of the sealed channel (`boundedResponse` and `redirect: "error"` of `teamwork-peers.mjs`).

mod common;

use bk_linkclient::wire::{Fetch, Request};
use bk_profile::peer_http::{MAX_REPLY_BYTES, PeerHttp};
use common::*;
use tokio_util::sync::CancellationToken;

fn get(addr: std::net::SocketAddr) -> Request {
    Request::get(format!("http://{addr}/botkins/v1/hello"), CancellationToken::new())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_body_is_read_up_to_a_megabyte() {
    let (listener, addr) = bind().await;
    serve(listener, |request| async move {
        let size = if request.path.ends_with("hello") { MAX_REPLY_BYTES } else { MAX_REPLY_BYTES + 1 };
        Reply2 { status: 200, body: vec![b' '; size] }
    });
    let http = PeerHttp::new().expect("a client");
    let whole = http.send(get(addr)).await.expect("an answer");
    assert_eq!((whole.status, whole.body.len()), (200, MAX_REPLY_BYTES));
    let mut request = get(addr);
    request.url = format!("http://{addr}/botkins/v1/profile");
    let error = http.send(request).await.expect_err("too large");
    assert!(error.to_string().contains("Teamwork response is too large."), "{error}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_redirect_is_an_error_and_a_relay_address_is_not_taken() {
    // Somewhere the redirect would lead to, and a server that sends it: a stale address may answer like that.
    let (target, target_addr) = bind().await;
    let reached = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = reached.clone();
    serve(target, move |_| {
        counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        async move { Reply2 { status: 200, body: b"{}".to_vec() } }
    });
    let (listener, addr) = bind().await;
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            let head = format!("HTTP/1.1 302 Found\r\nLocation: http://{target_addr}/botkins/v1/hello\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            tokio::spawn(async move {
                let mut sink = [0u8; 4096];
                let _ = tokio::io::AsyncReadExt::read(&mut stream, &mut sink).await;
                let _ = tokio::io::AsyncWriteExt::write_all(&mut stream, head.as_bytes()).await;
            });
        }
    });
    let http = PeerHttp::new().expect("a client");
    assert!(http.send(get(addr)).await.is_err());
    assert_eq!(reached.load(std::sync::atomic::Ordering::SeqCst), 0);

    // A relay entry is carried by the relay's socket, never by this transport.
    let relay = Request::get("http://relay!47tcymQ2AULRavJulryxZND247DB5XpSlngctOv0s6A@relay.botkins.app/botkins/v1/hello".into(), CancellationToken::new());
    let error = http.send(relay).await.expect_err("not here");
    assert!(error.to_string().contains("relay address"), "{error}");

    // A request that was cancelled is not sent.
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    let mut request = get(target_addr);
    request.cancel = cancelled;
    assert!(http.send(request).await.is_err());
    assert_eq!(reached.load(std::sync::atomic::Ordering::SeqCst), 0);
}

//! The real network layer against small servers on this computer that play the providers: one that
//! is slow, one that says the wrong type, one that answers too much, one that redirects, one that
//! says "too many", one that refuses a prompt. Nothing here leaves this computer.

use std::{sync::Arc, time::Duration};

use base64::Engine;
use bk_base::json;
use bk_images::{
    error::Kind,
    net::{Limits, Network, Redirect, Request, Transport, send},
    providers::{Ctx, Req, compatible},
};
use parking_lot::Mutex;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};
use tokio_util::sync::CancellationToken;

/// A tiny HTTP server: `play` is given the request text and answers the raw reply (`None` to hang).
struct Server {
    base: String,
    seen: Arc<Mutex<Vec<String>>>,
}

async fn serve(play: impl Fn(&str) -> Option<Vec<u8>> + Send + Sync + 'static) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let (play, log) = (Arc::new(play), seen.clone());
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            let (play, log) = (play.clone(), log.clone());
            tokio::spawn(async move {
                let mut got = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let Ok(n) = socket.read(&mut chunk).await else { return };
                    if n == 0 {
                        return;
                    }
                    got.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&got).into_owned();
                    let Some(head) = text.find("\r\n\r\n") else { continue };
                    let length = text[..head]
                        .lines()
                        .find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").and_then(|n| n.trim().parse::<usize>().ok()))
                        .unwrap_or(0);
                    if got.len() >= head + 4 + length {
                        log.lock().push(text.clone());
                        match play(&text) {
                            Some(reply) => {
                                let _ = socket.write_all(&reply).await;
                                let _ = socket.shutdown().await;
                            }
                            None => std::future::pending::<()>().await,
                        }
                        return;
                    }
                }
            });
        }
    });
    Server { base, seen }
}

fn reply(status: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let mut out = format!("HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n", body.len());
    for (name, value) in headers {
        out.push_str(&format!("{name}: {value}\r\n"));
    }
    out.push_str("\r\n");
    let mut out = out.into_bytes();
    out.extend_from_slice(body);
    out
}

fn png() -> Vec<u8> {
    let mut bytes = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13];
    bytes.extend_from_slice(b"IHDR");
    bytes.extend_from_slice(&[0, 0, 0, 4, 0, 0, 0, 4, 8, 6, 0, 0, 0, 0, 0, 0, 0]);
    bytes
}

fn ctx(base: &str) -> Ctx {
    let mut ctx = Ctx::new(Arc::new(Network::new().unwrap()));
    ctx.base = format!("{base}/v1");
    ctx.local = true;
    ctx
}

fn req() -> Req {
    Req { prompt: "a fox".into(), aspect: "1:1".into(), count: 1, model: "sdxl".into(), inputs: vec![] }
}

fn images(body: serde_json::Value) -> Vec<u8> {
    reply("200 OK", &[("content-type", "application/json")], &serde_json::to_vec(&body).unwrap())
}

#[tokio::test]
async fn a_local_server_is_asked_at_the_address_the_person_set_and_its_picture_is_read() {
    let data = base64::engine::general_purpose::STANDARD.encode(png());
    let server = serve(move |_| Some(images(json!({"data": [{"b64_json": data}]})))).await;
    let pictures = compatible(&req(), &ctx(&server.base)).await.unwrap();
    assert_eq!(pictures[0].bytes, png());
    let asked = server.seen.lock();
    assert_eq!(asked.len(), 1);
    assert!(asked[0].starts_with("POST /v1/images/generations HTTP/1.1"), "{}", asked[0]);
}

#[tokio::test]
async fn a_local_servers_picture_is_fetched_only_from_the_servers_own_address() {
    let elsewhere = serve(|_| Some(reply("200 OK", &[("content-type", "image/png")], &png()))).await;
    let url = format!("{}/p.png", elsewhere.base);
    let server = serve(move |_| Some(images(json!({"data": [{"url": url}]})))).await;
    let error = compatible(&req(), &ctx(&server.base)).await.unwrap_err();
    assert_eq!(error.kind, Kind::Invalid);
    assert_eq!(error.detail.as_deref(), Some("The picture's address isn't on the image server."));
    assert!(elsewhere.seen.lock().is_empty(), "nothing asked the other server");
}

#[tokio::test]
async fn a_local_servers_picture_on_its_own_address_is_fetched_and_a_redirect_is_not_followed() {
    let base = Arc::new(Mutex::new(String::new()));
    let seen_base = base.clone();
    let server = serve(move |request| {
        let base = seen_base.lock().clone();
        Some(if request.starts_with("POST") {
            images(json!({"data": [{"url": format!("{base}/p.png")}, ]}))
        } else if request.starts_with("GET /p.png") {
            reply("200 OK", &[("content-type", "image/png")], &png())
        } else {
            reply("404 Not Found", &[], b"")
        })
    })
    .await;
    *base.lock() = server.base.clone();
    assert_eq!(compatible(&req(), &ctx(&server.base)).await.unwrap()[0].bytes, png());

    let target = serve(|_| Some(reply("200 OK", &[], &png()))).await;
    let to = target.base.clone();
    let redirecting = serve(move |_| Some(reply("302 Found", &[("location", &format!("{to}/p.png"))], b""))).await;
    let answer = send(&Network::new().unwrap(), Request::get(format!("{}/hop", redirecting.base)), &Limits::default()).await.unwrap();
    assert_eq!(answer.status, 302);
    assert!(target.seen.lock().is_empty());
}

#[tokio::test]
async fn a_remote_redirect_to_a_private_or_plain_address_is_refused() {
    let target = serve(|_| Some(reply("200 OK", &[], &png()))).await;
    let to = target.base.clone();
    let server = serve(move |_| Some(reply("302 Found", &[("location", &format!("{to}/p.png"))], b""))).await;
    let mut request = Request::get(format!("{}/p.png", server.base)).following();
    assert_eq!(request.redirect, Redirect::Public);
    request.headers.clear();
    let failed = Network::new().unwrap().send(request).await;
    assert!(failed.is_err(), "the redirect went somewhere that isn't public");
    assert!(target.seen.lock().is_empty());
}

#[tokio::test]
async fn a_slow_server_ends_at_the_deadline() {
    let server = serve(|_| None).await;
    let mut ctx = ctx(&server.base);
    ctx.timeout = Some(Duration::from_millis(200));
    let error = compatible(&req(), &ctx).await.unwrap_err();
    assert_eq!(error.kind, Kind::Timeout);
}

#[tokio::test]
async fn a_server_that_is_stopped_while_slow_gives_up_at_once() {
    let server = serve(|_| None).await;
    let mut ctx = ctx(&server.base);
    ctx.cancel = CancellationToken::new();
    let cancel = ctx.cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        cancel.cancel();
    });
    assert_eq!(compatible(&req(), &ctx).await.unwrap_err().kind, Kind::Stopped);
}

#[tokio::test]
async fn an_answer_that_is_not_a_picture_but_says_it_is_one_is_judged_by_what_it_holds() {
    let server = serve(|_| Some(reply("200 OK", &[("content-type", "image/png")], b"<html>sign in</html>"))).await;
    let error = compatible(&req(), &ctx(&server.base)).await.unwrap_err();
    assert_eq!(error.kind, Kind::Invalid);
}

#[tokio::test]
async fn an_answer_larger_than_the_limit_is_cut_off_while_it_is_read_from_a_real_server() {
    let server = serve(|_| Some(reply("200 OK", &[], &vec![b'x'; 50_000]))).await;
    let error = send(&Network::new().unwrap(), Request::get(format!("{}/big", server.base)), &Limits::default().max(1000)).await.unwrap_err();
    assert_eq!((error.kind, error.detail.as_deref()), (Kind::Invalid, Some("The answer is too large.")));
}

#[tokio::test]
async fn too_many_requests_is_told_as_a_busy_provider() {
    let server = serve(|_| Some(reply("429 Too Many Requests", &[("content-type", "application/json")], br#"{"error":{"message":"Slow down"}}"#))).await;
    let error = compatible(&req(), &ctx(&server.base)).await.unwrap_err();
    assert_eq!(error.kind, Kind::Provider);
}

#[tokio::test]
async fn a_refused_prompt_is_told_as_refused() {
    let server = serve(|_| {
        Some(reply(
            "400 Bad Request",
            &[("content-type", "application/json")],
            br#"{"error":{"code":"moderation_blocked","message":"Your request was rejected by the safety system."}}"#,
        ))
    })
    .await;
    let error = compatible(&req(), &ctx(&server.base)).await.unwrap_err();
    assert_eq!(error.kind, Kind::Refused);
}

#[tokio::test]
async fn a_key_the_server_echoes_back_never_reaches_the_error() {
    let server = serve(|request| {
        let key = request.lines().find_map(|line| line.strip_prefix("authorization: Bearer ")).unwrap_or("").trim().to_owned();
        Some(reply("500 Server Error", &[("content-type", "application/json")], format!(r#"{{"error":{{"message":"bad key {key} here"}}}}"#).as_bytes()))
    })
    .await;
    let mut ctx = ctx(&server.base);
    ctx.key = Some("sk-made-up-secret-1234567890".into());
    let error = compatible(&req(), &ctx).await.unwrap_err();
    let everything = format!("{} {:?} {:?}", error.message, error.detail, error);
    assert!(!everything.contains("sk-made-up-secret-1234567890"), "{everything}");
}

#[tokio::test]
async fn a_refused_connection_is_told_by_its_code_as_the_javascript_tells_it() {
    let free = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = free.local_addr().unwrap();
    drop(free);
    let error = compatible(&req(), &ctx(&format!("http://{address}"))).await.unwrap_err();
    assert_eq!((error.kind, error.detail.as_deref()), (Kind::Provider, Some("ECONNREFUSED")));
}

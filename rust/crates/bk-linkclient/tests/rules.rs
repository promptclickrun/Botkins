//! The rules the client keeps, each with the failure that would break it: a call that went out is not
//! sent twice unless it may be; a computer that is off costs only a rare look; a slow address never
//! holds up another; a follow on a direct address is a stream.

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use bk_linkclient::client::{LinkClient, LinkOptions, LinkState, REPLAYABLE_READS, WAITS};
use bk_linkclient::enroll::pair;
use bk_linkclient::error::Failure;
use bk_linkclient::http::HttpFetch;
use bk_linkclient::keys::{PairDevice, Pairing, b64u};
use bk_linkclient::pairing::PairTarget;
use bk_linkclient::socket::RelayFetch;
use bk_linkclient::wire::{Expect, Fetch, Request, Response, find_host, split_url};
use bk_linkclient::{ErrorCode, LinkError};
use parking_lot::Mutex;
use serde_json::json;

use common::{Host, Seen, until};

/// A transport that passes everything on and, when told, loses the answer to the next call.
struct Flaky {
    inner: Arc<dyn Fetch>,
    lose_next_answer: Mutex<bool>,
    calls: AtomicUsize,
    streams: AtomicUsize,
}

impl Flaky {
    fn new() -> Arc<Self> {
        let inner = Arc::new(RelayFetch::new(Arc::new(HttpFetch::new().expect("a transport")), Default::default()));
        Arc::new(Self { inner, lose_next_answer: Mutex::new(false), calls: AtomicUsize::new(0), streams: AtomicUsize::new(0) })
    }
}

#[async_trait]
impl Fetch for Flaky {
    async fn send(&self, request: Request) -> Result<Response, Failure> {
        let rpc = split_url(&request.url).is_some_and(|(_, route)| route == "rpc");
        if rpc && request.on_part.is_some() {
            self.streams.fetch_add(1, Ordering::SeqCst);
        }
        let lose = rpc && request.on_part.is_none() && std::mem::take(&mut *self.lose_next_answer.lock());
        if rpc && request.on_part.is_none() {
            self.calls.fetch_add(1, Ordering::SeqCst);
        }
        let answer = self.inner.send(request).await;
        if lose { Err(Failure::transport("The connection dropped before the answer")) } else { answer }
    }
    fn supports_push(&self) -> bool {
        self.inner.supports_push()
    }
    fn supports_stream(&self) -> bool {
        self.inner.supports_stream()
    }
}

async fn paired(host: &mut Host) -> Pairing {
    let code = host.pairing_code().await;
    let http = HttpFetch::new().expect("a transport");
    let target = PairTarget { hosts: vec![host.address()], code, ..Default::default() };
    pair(&http, &target, &PairDevice { name: "Rules".into(), platform: "test".into(), ..Default::default() }).await.expect("pairing works")
}

fn offline(error: &LinkError) -> bool {
    error.code == ErrorCode::Offline
}

#[tokio::test]
async fn a_call_that_went_out_is_not_sent_twice() {
    let mut host = Host::start().await;
    let pairing = paired(&mut host).await;
    let fetch = Flaky::new();
    let seen = Arc::new(Seen::default());
    let link = LinkClient::new(pairing, seen.options_on(fetch.clone())).expect("a client");

    // The answer to an action is lost: the action went out once and the caller is told it may have gone through.
    let calls_before = fetch.calls.load(Ordering::SeqCst);
    *fetch.lose_next_answer.lock() = true;
    let error = link.call("createChat", vec![json!(host.bot)]).await.expect_err("the answer was lost");
    assert!(offline(&error));
    assert_eq!(error.message, "The computer's reply was lost. Your action may have gone through.");
    assert_eq!(fetch.calls.load(Ordering::SeqCst) - calls_before, 1, "an action is never sent again");

    // A read that may be repeated is sent again on a fresh session and works.
    let calls_before = fetch.calls.load(Ordering::SeqCst);
    *fetch.lose_next_answer.lock() = true;
    let news =
        link.call("link.sync", vec![json!({"epoch": "", "have": {}, "watch": [], "wait": 0, "templateVersion": 2})]).await.expect("a repeated read works");
    assert!(news.get("epoch").is_some());
    assert_eq!(fetch.calls.load(Ordering::SeqCst) - calls_before, 2, "a read is sent again");
    assert_eq!(REPLAYABLE_READS, ["link.sync", "link.messages", "link.step", "link.devices.list", "link.team.get"]);
    host.finish().await;
}

#[tokio::test]
async fn a_direct_follow_is_a_stream_and_comes_at_once() {
    let mut host = Host::start().await;
    let pairing = paired(&mut host).await;
    let fetch = Flaky::new();
    let seen = Arc::new(Seen::default());
    let link = LinkClient::new(pairing, seen.options_on(fetch.clone())).expect("a client");
    link.start(false);
    until("online", || seen.last_state() == Some(LinkState::Online)).await;
    // The first sync tells the client the computer streams; the next follow is the stream.
    until("a streamed follow", || fetch.streams.load(Ordering::SeqCst) > 0).await;
    let before = seen.count();
    let started = std::time::Instant::now();
    host.change("createChat", json!([host.bot])).await;
    until("the change", || seen.since(before).iter().any(|batch| batch.parts.contains_key("chats"))).await;
    assert!(started.elapsed() < Duration::from_secs(5), "a pushed change does not wait for a poll");
    link.stop();
    host.finish().await;
}

/// A transport that never reaches anyone and writes down when it was asked.
struct Nobody {
    asked: Mutex<Vec<tokio::time::Instant>>,
}

#[async_trait]
impl Fetch for Nobody {
    async fn send(&self, _request: Request) -> Result<Response, Failure> {
        self.asked.lock().push(tokio::time::Instant::now());
        Err(Failure::transport("No route to host"))
    }
}

fn made_up_pairing() -> Pairing {
    Pairing {
        server_id: "server".into(),
        server_key: b64u(&bk_link::crypto::KeyPair::generate().expect("keys").public),
        device_id: "device".into(),
        secret_key: b64u(&[9u8; 32]),
        hosts: vec!["192.0.2.1:47610".into()],
        name: "Nowhere".into(),
        member: None,
        presence_tag: None,
        extra: Default::default(),
    }
}

#[tokio::test(start_paused = true)]
async fn a_computer_that_is_off_costs_only_a_rare_look() {
    let nobody = Arc::new(Nobody { asked: Mutex::new(vec![]) });
    let seen = Arc::new(Seen::default());
    let unreachable = Arc::new(AtomicUsize::new(0));
    let mut options: LinkOptions = seen.options_on(nobody.clone());
    let counted = unreachable.clone();
    options.on_unreachable = Some(Arc::new(move || void(counted.fetch_add(1, Ordering::SeqCst))));
    let link = LinkClient::new(made_up_pairing(), options).expect("a client");
    let started = tokio::time::Instant::now();
    link.start(false);
    tokio::time::sleep(Duration::from_secs(120)).await;
    link.stop();
    let times: Vec<Duration> = nobody.asked.lock().iter().map(|at| at.duration_since(started)).collect();
    // 0, 0.4, 1.4, 3.4, 7.4, 15.4 and then about every 15 s, each within a quarter either way.
    assert!((10..=14).contains(&times.len()), "a rare look, not a stream of them: {times:?}");
    assert_eq!(WAITS, [400, 1000, 2000, 4000, 8000, 15000]);
    for pair in times.windows(2).skip(5) {
        assert!(pair[1] - pair[0] >= Duration::from_millis(11_000), "the wait stays long once it has grown: {times:?}");
    }
    assert_eq!(seen.last_state(), Some(LinkState::Offline));
    assert_eq!(unreachable.load(Ordering::SeqCst), times.len());
}

fn void<T>(_: T) {}

/// Answers a hello for the addresses it knows, and never for "slow".
struct Mixed;

#[async_trait]
impl Fetch for Mixed {
    async fn send(&self, request: Request) -> Result<Response, Failure> {
        let (host, _) = split_url(&request.url).expect("a link url");
        if host.starts_with("slow") {
            request.cancel.cancelled().await;
            return Err(Failure::Cancelled);
        }
        let body = json!({"botkins": 1, "serverId": if host.starts_with("other") { "someone-else" } else { "server" }, "publicKey": "key"});
        Ok(Response::new(200, body.to_string().into_bytes()))
    }
}

#[tokio::test(start_paused = true)]
async fn a_slow_address_never_holds_up_another() {
    let hosts: Vec<String> = ["slow:1", "fast:2"].iter().map(|host| host.to_string()).collect();
    let expect = Expect { server_id: Some("server".into()), server_key: Some("key".into()) };
    let started = tokio::time::Instant::now();
    let found = find_host(&Mixed, &hosts, &expect, None, 8000, None).await.expect("the fast address answers");
    assert_eq!(found.host, "fast:2");
    assert!(started.elapsed() < Duration::from_millis(50), "{:?}", started.elapsed());

    // Another computer answering first does not count; the right one still wins.
    let hosts: Vec<String> = ["other:1", "fast:2"].iter().map(|host| host.to_string()).collect();
    assert_eq!(find_host(&Mixed, &hosts, &expect, None, 8000, None).await.expect("the right one").host, "fast:2");
    let only_other: Vec<String> = vec!["other:1".into()];
    let error = find_host(&Mixed, &only_other, &expect, None, 8000, None).await.expect_err("the wrong computer");
    assert_eq!(error.message, "A different computer answered at that address.");

    // When nobody answers, the search ends at the deadline and says so.
    let silent: Vec<String> = vec!["slow:1".into()];
    let started = tokio::time::Instant::now();
    let error = find_host(&Mixed, &silent, &expect, None, 8000, None).await.expect_err("nobody answers");
    assert_eq!(error.code, ErrorCode::NotFound);
    assert_eq!(started.elapsed(), Duration::from_millis(4000));
}

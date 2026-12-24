//! One request on the wire and finding the computer (`client.ts`: `FetchLike`, `timed`, `hello`,
//! `raceRoutes`, `findHost`, `mergeHosts`).
//!
//! The phone hands every request to a `fetch` that knows two ways to carry it: HTTP to an address on
//! the computer's own network, and a relay socket for a `relay!…` entry. [`Fetch`] is that seam. A
//! request names its target as the URL `http://<host entry>/botkins/v1/<route>`, as on the phone, so a
//! wrapper can tell the two apart by the host alone.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use futures_util::StreamExt;
use futures_util::stream::FuturesUnordered;
use serde_json::Value;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::error::{ErrorCode, Failure, LinkError};
use crate::keys::PREFIX;
use crate::relay::is_relay_host;

/// A boxed future, so routes of different kinds can race.
pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Receives each pushed part of a follow, as the sealed bytes. An error ends the request with it.
pub type PartSink = Arc<dyn Fn(&[u8]) -> Result<(), Failure> + Send + Sync>;

/// The method of a request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Method {
    Get,
    Post,
}

/// One request: what `fetch(url, init)` is given on the phone.
#[derive(Clone)]
pub struct Request {
    pub method: Method,
    pub url: String,
    /// Headers other than the content type, which a body brings.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// The request is dropped as soon as this is cancelled.
    pub cancel: CancellationToken,
    /// Set for a follow: the transport hands each pushed part here, and the answer comes at the end.
    pub on_part: Option<PartSink>,
}

impl Request {
    pub fn get(url: String, cancel: CancellationToken) -> Self {
        Self { method: Method::Get, url, headers: vec![], body: vec![], cancel, on_part: None }
    }

    pub fn post(url: String, body: Vec<u8>, cancel: CancellationToken) -> Self {
        Self { method: Method::Post, url, headers: vec![("content-type".into(), "application/json".into())], body, cancel, on_part: None }
    }

    /// The value of a header, by name in any case.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }
}

/// The whole answer to a request, read to its last byte.
#[derive(Clone, Debug)]
pub struct Response {
    pub ok: bool,
    pub status: u16,
    pub body: Vec<u8>,
}

impl Response {
    pub fn new(status: u16, body: Vec<u8>) -> Self {
        Self { ok: (200..300).contains(&status), status, body }
    }

    /// The body as JSON. Nothing when it is not.
    pub fn json(&self) -> Option<Value> {
        serde_json::from_slice(&self.body).ok()
    }
}

/// Carries requests. Implemented by [`crate::http::HttpFetch`] for addresses on the network and
/// [`crate::socket::RelayFetch`] for relay entries; a test can supply its own.
#[async_trait]
pub trait Fetch: Send + Sync {
    /// Sends the request and reads the answer. A request cancelled by its token answers `Cancelled`.
    async fn send(&self, request: Request) -> Result<Response, Failure>;
    /// Whether a follow's parts are pushed on this transport for a relay address.
    fn supports_push(&self) -> bool {
        false
    }
    /// Whether a follow's parts are streamed on a direct address ("sync-stream-v1").
    fn supports_stream(&self) -> bool {
        false
    }
    /// Pings the socket of a relay entry, so a dead one is found now.
    fn check(&self, _entry: &str) {}
    /// Closes the relay sockets with nothing waiting, or all of them.
    fn rest(&self, _force: bool) {}
    /// How busy the relay sockets are: a transfer slows down when they are.
    fn pressure(&self) -> crate::relay::Pressure {
        crate::relay::compute_pressure(0.0, 0.0, 0.0, 0.0, None)
    }
}

/// `http://<host>/botkins/v1/<route>`.
pub fn url_of(host: &str, route: &str) -> String {
    format!("http://{host}{PREFIX}{route}")
}

/// The host entry and the route of a link URL, or nothing for any other URL.
pub fn split_url(url: &str) -> Option<(&str, &str)> {
    let rest = url.strip_prefix("http://").or_else(|| url.strip_prefix("https://"))?;
    let (host, path) = rest.split_once('/')?;
    if host.is_empty() || host.contains(['?', '#']) {
        return None;
    }
    let route = path.strip_prefix(&PREFIX[1..])?;
    matches!(route, "hello" | "pair" | "session" | "rpc" | "join" | "profile").then_some((host, route))
}

/// Hands renewal of a deadline to the request that owns it.
#[derive(Clone)]
pub struct Renew(Arc<Notify>);

impl Renew {
    /// Starts the deadline again: the request is alive.
    pub fn now(&self) {
        self.0.notify_one();
    }
}

/// Runs a request with a deadline. It gives up by itself at the deadline, or when `outer` is
/// cancelled: it never waits on the transport to say so, because a request the system dropped while
/// the app was suspended may never finish and must not hold the link.
pub async fn timed<T, F, Fut>(ms: u64, outer: Option<&CancellationToken>, run: F) -> Result<T, Failure>
where
    F: FnOnce(CancellationToken, Renew) -> Fut,
    Fut: Future<Output = Result<T, Failure>>,
{
    let inner = CancellationToken::new();
    if outer.is_some_and(CancellationToken::is_cancelled) {
        inner.cancel();
        return Err(Failure::Cancelled);
    }
    let renew = Renew(Arc::new(Notify::new()));
    let work = run(inner.clone(), renew.clone());
    tokio::pin!(work);
    let sleep = tokio::time::sleep(Duration::from_millis(ms));
    tokio::pin!(sleep);
    let never = CancellationToken::new();
    let outer = outer.unwrap_or(&never);
    let result = loop {
        tokio::select! {
            done = &mut work => break done,
            () = outer.cancelled() => break Err(Failure::Cancelled),
            () = &mut sleep => break Err(Failure::Cancelled),
            () = renew.0.notified() => sleep.as_mut().reset(tokio::time::Instant::now() + Duration::from_millis(ms)),
        }
    };
    inner.cancel();
    result
}

/// What a computer says about itself. Over the relay it says only the first four.
#[derive(Clone, Debug)]
pub struct Hello {
    pub botkins: Option<u64>,
    pub server_id: String,
    pub public_key: String,
    /// Whether a code is open. Through the relay the computer leaves it out.
    pub pairing: Option<bool>,
    pub join: Option<bool>,
    pub name: Option<String>,
}

impl Hello {
    fn from_json(value: &Value) -> Option<Self> {
        Some(Self {
            botkins: value.get("botkins").and_then(Value::as_u64),
            server_id: value.get("serverId")?.as_str()?.to_owned(),
            public_key: value.get("publicKey")?.as_str()?.to_owned(),
            pairing: value.get("pairing").and_then(Value::as_bool),
            join: value.get("join").and_then(Value::as_bool),
            name: value.get("name").and_then(Value::as_str).map(str::to_owned),
        })
    }
}

fn not_botkins() -> Failure {
    Failure::transport("Not a Botkins computer")
}

/// Asks an address who it is.
pub async fn hello(fetch: &dyn Fetch, host: &str, timeout_ms: u64, outer: Option<&CancellationToken>) -> Result<Hello, Failure> {
    timed(timeout_ms, outer, |cancel, _| async move {
        let response = fetch.send(Request::get(url_of(host, "hello"), cancel)).await?;
        let found = response.json().and_then(|body| Hello::from_json(&body));
        match found {
            Some(found) if response.ok => Ok(found),
            _ => Err(not_botkins()),
        }
    })
    .await
}

/// How long the direct addresses get on their own before the relay is asked as well.
pub const RELAY_HEAD_START_MS: u64 = 250;

/// The first future to succeed; when none does, every failure, in the order the futures were given.
pub async fn any<T>(futures: Vec<BoxFut<'_, Result<T, Failure>>>) -> Result<T, Vec<Failure>> {
    let count = futures.len();
    let mut running: FuturesUnordered<_> = futures.into_iter().enumerate().map(|(at, future)| async move { (at, future.await) }).collect();
    let mut errors: Vec<Option<Failure>> = vec![None; count];
    while let Some((at, result)) = running.next().await {
        match result {
            Ok(found) => return Ok(found),
            Err(error) => errors[at] = Some(error),
        }
    }
    Err(errors.into_iter().flatten().collect())
}

fn worst(errors: Vec<Failure>, fallback_at: usize) -> Failure {
    errors.iter().find(|error| error.is_revoked()).cloned().or_else(|| errors.get(fallback_at).cloned()).unwrap_or(Failure::Cancelled)
}

/// Tries `direct`, and asks the relay as well after `delay` ms, or at once when `direct` fails; the
/// first to succeed wins. A revoked device or a cancelled search ends it without asking the relay.
pub async fn race_routes<'a, T: Send + 'a>(
    direct: BoxFut<'a, Result<T, Failure>>,
    relay: impl FnOnce() -> BoxFut<'a, Result<T, Failure>> + Send + 'a,
    delay: u64,
    cancel: &CancellationToken,
) -> Result<T, Failure> {
    let mut direct = direct;
    if delay == 0 {
        if cancel.is_cancelled() {
            return Err(Failure::Cancelled);
        }
        return any(vec![direct, relay()]).await.map_err(|errors| worst(errors, 1));
    }
    let first = tokio::select! {
        result = &mut direct => Some(result),
        () = cancel.cancelled() => return Err(Failure::Cancelled),
        () = tokio::time::sleep(Duration::from_millis(delay)) => None,
    };
    match first {
        // The direct address answered inside the head start.
        Some(Ok(found)) => Ok(found),
        Some(Err(error)) => {
            if cancel.is_cancelled() || error.is_revoked() {
                return Err(error);
            }
            relay().await
        }
        None => any(vec![direct, relay()]).await.map_err(|errors| worst(errors, 1)),
    }
}

/// What the computer is expected to be.
#[derive(Clone, Debug, Default)]
pub struct Expect {
    pub server_id: Option<String>,
    pub server_key: Option<String>,
}

/// The host that answered, and what it said.
#[derive(Clone, Debug)]
pub struct Found {
    pub host: String,
    pub hello: Hello,
}

/// Finds the computer: asks the direct addresses at once and takes the first that answers as the
/// computer expected. The relay entries join the race after [`RELAY_HEAD_START_MS`], or at once when
/// every direct address has already failed or when the list starts with a relay entry (the last route
/// that worked). The direct addresses get `timeout` (1.5 s when there is a relay entry and 4 s when
/// there is not); the relay gets `relay_timeout`. An answer from the wrong computer counts as a
/// failure, so it does not hold the relay back.
pub async fn find_host(
    fetch: &dyn Fetch,
    hosts: &[String],
    expect: &Expect,
    timeout: Option<u64>,
    relay_timeout: u64,
    signal: Option<&CancellationToken>,
) -> Result<Found, LinkError> {
    if hosts.is_empty() {
        return Err(LinkError::new(ErrorCode::NotFound, "No address for this computer."));
    }
    let direct: Vec<String> = hosts.iter().filter(|host| !is_relay_host(host)).cloned().collect();
    let relays: Vec<String> = hosts.iter().filter(|host| is_relay_host(host)).cloned().collect();
    let wrong = Arc::new(std::sync::atomic::AtomicBool::new(false));
    // Cancelled once there is a winner (or none), so no losing request stays open.
    let done = CancellationToken::new();
    let watcher = signal.map(|outer| {
        let (outer, done) = (outer.clone(), done.clone());
        tokio::spawn(async move {
            outer.cancelled().await;
            done.cancel();
        })
    });
    let race = |list: Vec<String>, ms: u64| race_hello(fetch, list, ms, expect, done.clone(), wrong.clone());
    let result = async {
        if signal.is_some_and(CancellationToken::is_cancelled) {
            return Err(Failure::Cancelled);
        }
        if direct.is_empty() {
            return race(relays, relay_timeout).await;
        }
        let direct_try = race(direct, timeout.unwrap_or(if relays.is_empty() { 4000 } else { 1500 }));
        if relays.is_empty() {
            return direct_try.await;
        }
        let head_start = if is_relay_host(&hosts[0]) { 0 } else { RELAY_HEAD_START_MS };
        race_routes(direct_try, || race(relays, relay_timeout), head_start, &done).await
    }
    .await;
    done.cancel();
    if let Some(watcher) = watcher {
        watcher.abort();
    }
    result.map_err(|_| {
        LinkError::new(
            ErrorCode::NotFound,
            if wrong.load(std::sync::atomic::Ordering::Relaxed) {
                "A different computer answered at that address."
            } else {
                "Your computer didn't answer. Check that it is on and on the same network."
            },
        )
    })
}

/// Asks every address of `list` at once; the first that answers as the expected computer wins.
fn race_hello<'a>(
    fetch: &'a dyn Fetch,
    list: Vec<String>,
    ms: u64,
    expect: &'a Expect,
    done: CancellationToken,
    wrong: Arc<std::sync::atomic::AtomicBool>,
) -> BoxFut<'a, Result<Found, Failure>> {
    Box::pin(async move {
        let probes = list
            .into_iter()
            .map(|host| {
                let (done, wrong) = (done.clone(), wrong.clone());
                Box::pin(async move {
                    let found = hello(fetch, &host, ms, Some(&done)).await?;
                    let key_differs = expect.server_key.as_ref().is_some_and(|key| !key.is_empty() && *key != found.public_key);
                    let id_differs = expect.server_id.as_ref().is_some_and(|id| !id.is_empty() && *id != found.server_id);
                    if key_differs || id_differs {
                        wrong.store(true, std::sync::atomic::Ordering::Relaxed);
                        return Err(Failure::transport("A different computer answered"));
                    }
                    Ok(Found { host, hello: found })
                }) as BoxFut<'a, Result<Found, Failure>>
            })
            .collect();
        any(probes).await.map_err(|errors| errors.into_iter().next().unwrap_or(Failure::Cancelled))
    })
}

/// The saved addresses after an answer: the one that just worked first, then the computer's own, then
/// what was saved. An authenticated list replaces all previous relay entries, including on opt-out.
/// Local discovery supplies no list and cannot change relay consent.
pub fn merge_hosts(worked: &str, fresh: Option<&[String]>, saved: &[String], limit: usize) -> Vec<String> {
    let valid = |host: &str| !host.starts_with("relay!") || is_relay_host(host);
    let current: Vec<&String> = fresh.map(|list| list.iter().filter(|host| valid(host)).collect()).unwrap_or_default();
    let allowed = |host: &str| valid(host) && (fresh.is_none() || !is_relay_host(host) || current.iter().any(|kept| kept.as_str() == host));
    let mut all: Vec<String> = Vec::new();
    for host in std::iter::once(worked).chain(current.iter().map(|host| host.as_str())).chain(saved.iter().map(String::as_str)) {
        if allowed(host) && !all.iter().any(|seen| seen == host) {
            all.push(host.to_owned());
        }
    }
    if all.len() <= limit {
        return all;
    }
    let mut cut: Vec<String> = all[..limit].to_vec();
    if let Some(relay) = all.iter().find(|host| is_relay_host(host))
        && !cut.iter().any(|host| is_relay_host(host))
        && limit > 0
    {
        cut[limit - 1] = relay.clone();
    }
    cut
}

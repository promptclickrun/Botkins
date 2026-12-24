//! The loopback relay between Claude Code and Anthropic, against a local server that stands in for Anthropic.
#![cfg(unix)]

use std::{
    collections::BTreeMap,
    io::Write,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    extract::{Request, State},
    http::{HeaderValue, StatusCode},
    response::Response,
};
use bk_claude::relay::{ClaudeRelay, Queried};
use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio::net::TcpListener;

#[derive(Clone, Debug)]
struct Seen {
    method: String,
    target: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

type Record = Arc<Mutex<Vec<Seen>>>;

async fn upstream_handler(State(record): State<Record>, request: Request) -> Response {
    let method = request.method().to_string();
    let target = request.uri().path_and_query().map(|target| target.to_string()).unwrap_or_default();
    let headers = request.headers().iter().map(|(name, value)| (name.to_string(), value.to_str().unwrap_or("").to_owned())).collect();
    let body = to_bytes(request.into_body(), usize::MAX).await.unwrap().to_vec();
    record.lock().unwrap().push(Seen { method: method.clone(), target: target.clone(), headers, body });
    let path = target.split('?').next().unwrap_or("").to_owned();
    match (method.as_str(), path.as_str().trim_start_matches("/base")) {
        ("POST", "/v1/messages") => {
            let chunks = futures_util::stream::unfold(0, |step| async move {
                match step {
                    0 => Some((Ok::<_, std::io::Error>(Bytes::from("event: ping\n\n")), 1)),
                    1 => {
                        tokio::time::sleep(Duration::from_millis(400)).await;
                        Some((Ok(Bytes::from("event: done\n\n")), 2))
                    }
                    _ => None,
                }
            });
            Response::builder().status(200).header("content-type", "text/event-stream").header("x-upstream", "yes").body(Body::from_stream(chunks)).unwrap()
        }
        ("GET", "/v1/models") => Response::builder()
            .status(200)
            .header("content-type", "application/json")
            .header("x-upstream", "models")
            .body(Body::from(r#"{"data":[]}"#))
            .unwrap(),
        ("GET", "/hang") => {
            let chunks = futures_util::stream::unfold(0, |step| async move {
                if step == 0 {
                    Some((Ok::<_, std::io::Error>(Bytes::from("first")), 1))
                } else {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    None
                }
            });
            Response::builder().status(200).body(Body::from_stream(chunks)).unwrap()
        }
        _ => {
            let mut response = Response::new(Body::from("teapot"));
            *response.status_mut() = StatusCode::IM_A_TEAPOT;
            response.headers_mut().insert("x-seen", HeaderValue::from_static("1"));
            response
        }
    }
}

async fn stand_in() -> (String, Record) {
    let record: Record = Arc::default();
    let app = Router::new().fallback(upstream_handler).with_state(record.clone());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, record)
}

async fn relay() -> ClaudeRelay {
    let relay = ClaudeRelay::new(Arc::new(|_| {}), Default::default());
    relay.start().await.unwrap();
    relay
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

fn main_request(system: Value) -> Value {
    json!({
        "model": "m",
        "system": system,
        "messages": [{ "role": "user", "content": "hello" }],
        "tools": [{ "name": "a", "description": "d", "input_schema": { "type": "object" } }],
    })
}

fn queried() -> Value {
    json!([{ "type": "text", "text": "hello" }])
}

async fn json_of(response: reqwest::Response) -> Value {
    serde_json::from_slice(&response.bytes().await.unwrap()).unwrap()
}

fn gzip(bytes: &[u8]) -> Vec<u8> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(bytes).unwrap();
    encoder.finish().unwrap()
}

#[tokio::test]
async fn a_run_needs_a_started_relay_and_stop_forgets_it() {
    let relay = ClaudeRelay::new(Arc::new(|_| {}), Default::default());
    assert!(relay.open_run(None, None).is_err());
    assert_eq!(relay.base_url(), None);
    let base = relay.start().await.unwrap();
    assert!(base.starts_with("http://127.0.0.1:"));
    // Starting again gives the same address.
    assert_eq!(relay.start().await.unwrap(), base);
    let run = relay.open_run(None, None).unwrap();
    assert_eq!(run.url, format!("{base}/r/{}", run.run_id));
    relay.stop().await;
    assert_eq!(relay.base_url(), None);
    assert!(client().get(&run.url).send().await.is_err());
}

#[tokio::test]
async fn refuses_a_browser_and_an_unknown_run() {
    let relay = relay().await;
    let run = relay.open_run(None, None).unwrap();
    let base = relay.base_url().unwrap();
    let forbidden = client().get(format!("{}/v1/models", run.url)).header("origin", "https://evil.example").send().await.unwrap();
    assert_eq!(forbidden.status(), 403);
    assert_eq!(json_of(forbidden).await, json!({ "type": "error", "error": { "type": "permission_error", "message": "Forbidden" } }));
    // An empty origin is no origin.
    let (upstream, _) = stand_in().await;
    let open = relay.open_run(Some(&upstream), None).unwrap();
    assert_eq!(client().get(format!("{}/v1/models", open.url)).header("origin", "").send().await.unwrap().status(), 200);

    for path in ["/r/unknown/v1/models", "/v1/models", "/", "/r/"] {
        let missing = client().get(format!("{base}{path}")).send().await.unwrap();
        assert_eq!(missing.status(), 404, "{path}");
        assert_eq!(json_of(missing).await["error"], json!({ "type": "not_found_error", "message": "Not found" }));
    }
    relay.release(&run.run_id);
    assert_eq!(client().get(format!("{}/v1/models", run.url)).send().await.unwrap().status(), 404);
    relay.stop().await;
}

#[tokio::test]
async fn other_requests_go_through_as_they_are() {
    let (upstream, record) = stand_in().await;
    let relay = relay().await;
    let run = relay.open_run(Some(&format!("{upstream}/base/")), None).unwrap();
    let answer = client()
        .get(format!("{}/v1/models?limit=5&after=x", run.url))
        .header("x-api-key", "made-up-key")
        .header("anthropic-version", "2023-06-01")
        .send()
        .await
        .unwrap();
    assert_eq!((answer.status().as_u16(), answer.headers()["x-upstream"].to_str().unwrap()), (200, "models"));
    assert_eq!(answer.text().await.unwrap(), r#"{"data":[]}"#);
    let seen = record.lock().unwrap().remove(0);
    assert_eq!((seen.method.as_str(), seen.target.as_str()), ("GET", "/base/v1/models?limit=5&after=x"));
    assert_eq!((seen.headers["x-api-key"].as_str(), seen.headers["anthropic-version"].as_str()), ("made-up-key", "2023-06-01"));

    // A body that is not a messages request is not read or changed; the status and headers come back too.
    let payload = b"{\"model\":\"m\"  ,\"x\":1}".to_vec();
    let counted = client().post(format!("{}/v1/messages/count_tokens", run.url)).body(payload.clone()).send().await.unwrap();
    assert_eq!((counted.status().as_u16(), counted.headers()["x-seen"].to_str().unwrap()), (418, "1"));
    assert_eq!(counted.text().await.unwrap(), "teapot");
    let seen = record.lock().unwrap().remove(0);
    assert_eq!((seen.body, seen.headers["content-length"].as_str()), (payload.clone(), payload.len().to_string().as_str()));
    relay.stop().await;
}

#[tokio::test]
async fn a_reply_stream_arrives_as_it_is_made() {
    let (upstream, _) = stand_in().await;
    let relay = relay().await;
    let run = relay.open_run(Some(&upstream), None).unwrap();
    let started = Instant::now();
    let answer = client().post(format!("{}/v1/messages", run.url)).body("{}").send().await.unwrap();
    assert_eq!(answer.headers()["content-type"], "text/event-stream");
    let mut chunks = answer.bytes_stream();
    assert_eq!(chunks.next().await.unwrap().unwrap(), "event: ping\n\n");
    assert!(started.elapsed() < Duration::from_millis(300), "the first event waited for the second: {:?}", started.elapsed());
    assert_eq!(chunks.next().await.unwrap().unwrap(), "event: done\n\n");
    assert!(chunks.next().await.is_none());
    relay.stop().await;
}

#[tokio::test]
async fn a_messages_body_is_rewritten_and_sent_with_its_new_length() {
    let (upstream, record) = stand_in().await;
    let relay = relay().await;
    let run = relay.open_run(Some(&upstream), None).unwrap();
    let options = Queried { system_prompt: Some("BOTKINS PROMPT".to_owned()), cache_ttl: Some("1h".to_owned()), ..Queried::default() };
    relay.set_queried(&run.run_id, queried(), options);
    let sent = main_request(json!([{ "type": "text", "text": "native", "cache_control": { "type": "ephemeral" } }]));
    let answer = client().post(format!("{}/v1/messages", run.url)).body(serde_json::to_vec(&sent).unwrap()).send().await.unwrap();
    answer.bytes().await.unwrap();
    let seen = record.lock().unwrap().remove(0);
    let got: Value = serde_json::from_slice(&seen.body).unwrap();
    assert_eq!(got["system"], json!([{ "type": "text", "text": "BOTKINS PROMPT", "cache_control": { "type": "ephemeral", "ttl": "1h" } }]));
    assert_eq!(seen.headers["content-length"], seen.body.len().to_string());
    assert_eq!(got["messages"], sent["messages"]);

    // A request that is not the queried turn keeps its own system text.
    let other = json!({ "model": "m", "system": [{ "type": "text", "text": "side request" }], "messages": [{ "role": "user", "content": "something else" }] });
    client().post(format!("{}/v1/messages", run.url)).body(serde_json::to_vec(&other).unwrap()).send().await.unwrap().bytes().await.unwrap();
    let seen = record.lock().unwrap().remove(0);
    assert_eq!(serde_json::from_slice::<Value>(&seen.body).unwrap()["system"], json!([{ "type": "text", "text": "side request" }]));
    relay.stop().await;
}

#[tokio::test]
async fn a_one_shot_request_drops_the_marks_on_its_messages_only() {
    let (upstream, record) = stand_in().await;
    let relay = relay().await;
    let run = relay.open_run(Some(&upstream), None).unwrap();
    let options = Queried { one_shot: true, ..Queried::default() };
    relay.set_queried(&run.run_id, Value::Null, options);
    let sent = json!({
        "system": [{ "type": "text", "text": "s", "cache_control": { "type": "ephemeral" } }],
        "messages": [{ "role": "user", "content": [{ "type": "text", "text": "hi", "cache_control": { "type": "ephemeral" } }] }],
    });
    client().post(format!("{}/v1/messages", run.url)).body(serde_json::to_vec(&sent).unwrap()).send().await.unwrap().bytes().await.unwrap();
    let got: Value = serde_json::from_slice(&record.lock().unwrap().remove(0).body).unwrap();
    assert_eq!(got["messages"][0]["content"][0], json!({ "type": "text", "text": "hi" }));
    assert_eq!(got["system"][0]["cache_control"], json!({ "type": "ephemeral" }));
    relay.stop().await;
}

#[tokio::test]
async fn a_compressed_body_is_read_and_sent_plain_only_when_it_changes() {
    let (upstream, record) = stand_in().await;
    let relay = relay().await;
    let run = relay.open_run(Some(&upstream), None).unwrap();
    let options = Queried { system_prompt: Some("BOTKINS PROMPT".to_owned()), ..Queried::default() };
    relay.set_queried(&run.run_id, queried(), options);

    let sent = main_request(json!([{ "type": "text", "text": "native" }]));
    let packed = gzip(&serde_json::to_vec(&sent).unwrap());
    client().post(format!("{}/v1/messages", run.url)).header("content-encoding", "gzip").body(packed).send().await.unwrap().bytes().await.unwrap();
    let seen = record.lock().unwrap().remove(0);
    assert!(!seen.headers.contains_key("content-encoding"));
    assert_eq!(serde_json::from_slice::<Value>(&seen.body).unwrap()["system"][0]["text"], "BOTKINS PROMPT");
    assert_eq!(seen.headers["content-length"], seen.body.len().to_string());

    // Nothing to change: the bytes are passed on as they came, still compressed.
    let side = gzip(br#"{"model":"m","messages":[{"role":"user","content":"other"}]}"#);
    client().post(format!("{}/v1/messages", run.url)).header("content-encoding", "gzip").body(side.clone()).send().await.unwrap().bytes().await.unwrap();
    let seen = record.lock().unwrap().remove(0);
    assert_eq!((seen.body, seen.headers["content-encoding"].as_str()), (side, "gzip"));
    relay.stop().await;
}

#[tokio::test]
async fn a_body_over_the_limit_is_refused() {
    let (upstream, record) = stand_in().await;
    let relay = relay().await;
    let run = relay.open_run(Some(&upstream), None).unwrap();
    let big = vec![b' '; 64 * 1024 * 1024 + 1];
    let answer = client().post(format!("{}/v1/messages", run.url)).body(big).send().await.unwrap();
    assert_eq!(answer.status(), 413);
    assert_eq!(json_of(answer).await["error"], json!({ "type": "request_too_large", "message": "The request is too large." }));
    assert!(record.lock().unwrap().is_empty());
    relay.stop().await;
}

#[tokio::test]
async fn an_upstream_that_cannot_be_reached_is_a_502_with_the_reason() {
    let relay = relay().await;
    // Nothing listens on port 1.
    let run = relay.open_run(Some("http://127.0.0.1:1"), None).unwrap();
    let answer = client().post(format!("{}/v1/messages", run.url)).body("{}").send().await.unwrap();
    assert_eq!(answer.status(), 502);
    assert_eq!(json_of(answer).await["error"], json!({ "type": "api_error", "message": "Couldn't reach upstream (ECONNREFUSED)." }));
    relay.stop().await;
}

#[tokio::test]
async fn an_upstream_whose_certificate_is_not_trusted_is_said_to_be_that() {
    let relay = relay().await;
    let upstream = format!("https://{}", bk_trust::testing::untrusted_server().await);
    let run = relay.open_run(Some(&upstream), None).unwrap();
    let answer = client().post(format!("{}/v1/messages", run.url)).body("{}").send().await.unwrap();
    assert_eq!(answer.status(), 502);
    assert_eq!(json_of(answer).await["error"]["message"], "Couldn't reach upstream (its certificate isn't trusted on this computer).");
    relay.stop().await;
}

#[tokio::test]
async fn the_observer_hears_once_from_the_request_that_holds_the_queried_turn() {
    let (upstream, _) = stand_in().await;
    let relay = relay().await;
    let run = relay.open_run(Some(&upstream), None).unwrap();
    let heard: Arc<Mutex<Vec<Option<Value>>>> = Arc::default();
    let count = Arc::new(AtomicUsize::new(0));
    let (sink, counter) = (heard.clone(), count.clone());
    let options = Queried {
        on_dispatch: Some(Arc::new(move |schema| {
            counter.fetch_add(1, Ordering::SeqCst);
            sink.lock().unwrap().push(schema);
        })),
        ..Queried::default()
    };
    relay.set_queried(&run.run_id, queried(), options);
    let post = |body: Value| {
        let url = format!("{}/v1/messages", run.url);
        async move { client().post(url).body(serde_json::to_vec(&body).unwrap()).send().await.unwrap().bytes().await.unwrap() }
    };
    // Another request on the route says nothing, and leaves the observer for the real one.
    post(json!({ "messages": [{ "role": "user", "content": "side" }] })).await;
    assert_eq!(count.load(Ordering::SeqCst), 0);
    post(main_request(json!([]))).await;
    assert_eq!(count.load(Ordering::SeqCst), 1);
    assert!(heard.lock().unwrap()[0].is_some());
    // Once only.
    post(main_request(json!([]))).await;
    assert_eq!(count.load(Ordering::SeqCst), 1);

    // A request without tools still tells: the schema is none, not missing.
    let (sink, counter) = (heard.clone(), count.clone());
    let again = Queried {
        on_dispatch: Some(Arc::new(move |schema| {
            counter.fetch_add(1, Ordering::SeqCst);
            sink.lock().unwrap().push(schema);
        })),
        ..Queried::default()
    };
    relay.set_queried(&run.run_id, queried(), again);
    post(json!({ "messages": [{ "role": "user", "content": "hello" }] })).await;
    assert_eq!(count.load(Ordering::SeqCst), 2);
    assert_eq!(heard.lock().unwrap()[1], None);
    relay.stop().await;
}

#[tokio::test]
async fn a_failing_observer_does_not_fail_the_request() {
    let (upstream, _) = stand_in().await;
    let relay = relay().await;
    let run = relay.open_run(Some(&upstream), None).unwrap();
    let options = Queried { on_dispatch: Some(Arc::new(|_| panic!("telemetry broke"))), ..Queried::default() };
    relay.set_queried(&run.run_id, queried(), options);
    let answer = client().post(format!("{}/v1/messages", run.url)).body(serde_json::to_vec(&main_request(json!([]))).unwrap()).send().await.unwrap();
    assert_eq!(answer.status(), 200);
    relay.stop().await;
}

#[tokio::test]
async fn stopping_cuts_a_stream_short_with_an_error() {
    let (upstream, _) = stand_in().await;
    let relay = relay().await;
    let run = relay.open_run(Some(&upstream), None).unwrap();
    let answer = client().get(format!("{}/hang", run.url)).send().await.unwrap();
    let mut chunks = answer.bytes_stream();
    assert_eq!(chunks.next().await.unwrap().unwrap(), "first");
    let stopping = tokio::spawn({
        let relay = relay.clone();
        async move { relay.stop().await }
    });
    // The client sees an error, never a clean end that looks like a whole reply.
    let ended = tokio::time::timeout(Duration::from_secs(5), chunks.next()).await.expect("the stream was left open");
    assert!(ended.is_some_and(|item| item.is_err()), "the stream ended as if it were whole");
    stopping.await.unwrap();
}

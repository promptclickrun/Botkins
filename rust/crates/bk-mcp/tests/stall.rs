//! A server that stops answering: before its headers, in the middle of its JSON, or without reading its input. The
//! request ends at its limit, nothing stays waiting, memory stays bounded, and the next listing works.

mod support;

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

#[cfg(unix)]
use bk_mcp::client::Program;
use bk_mcp::client::{Connection, Kind, Options, Request, Target};
use bk_mcp::names::Fault;
use bk_mcp::upstream::{Made, Upstream, always_alive};
use parking_lot::Mutex;
use serde_json::Value;
#[cfg(unix)]
use serde_json::json;
use support::http::{read_request, respond};
use support::scripted::{Mode, Script};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};

/// How the next `tools/list` goes wrong.
#[derive(Clone, Copy, Debug)]
enum Stall {
    /// The request is read and nothing is sent back.
    Headers,
    /// The headers say a long JSON body; a few bytes of it come, then nothing.
    Body,
    /// A JSON body that never ends.
    Endless,
}

struct Plan {
    stalls: Mutex<Vec<Stall>>,
    /// How many bytes the server wrote of an endless body before the client let go.
    written: AtomicUsize,
}

async fn serve(stalls: Vec<Stall>) -> (SocketAddr, Arc<Plan>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a free port");
    let addr = listener.local_addr().expect("an address");
    let plan = Arc::new(Plan { stalls: Mutex::new(stalls), written: AtomicUsize::new(0) });
    let shared = plan.clone();
    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else { return };
            let plan = shared.clone();
            tokio::spawn(async move { handle(socket, plan).await });
        }
    });
    (addr, plan)
}

async fn handle(mut socket: TcpStream, plan: Arc<Plan>) {
    let Some(request) = read_request(&mut socket).await else { return };
    let method = request.body.get("method").and_then(Value::as_str).unwrap_or("");
    if request.body.get("id").is_none() {
        respond(&mut socket, "202 Accepted", &[], "").await;
        return;
    }
    if method == "tools/list" && !plan.stalls.lock().is_empty() {
        let stall = plan.stalls.lock().remove(0);
        match stall {
            Stall::Headers => tokio::time::sleep(Duration::from_secs(120)).await,
            Stall::Body => {
                let head = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100000\r\n\r\n{\"jsonrpc\":\"2.0\",\"id\":";
                let _ = socket.write_all(head.as_bytes()).await;
                tokio::time::sleep(Duration::from_secs(120)).await;
            }
            Stall::Endless => {
                let _ = socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n[\"").await;
                let chunk = vec![b'a'; 64 * 1024];
                while socket.write_all(&chunk).await.is_ok() {
                    plan.written.fetch_add(chunk.len(), Ordering::SeqCst);
                    if plan.written.load(Ordering::SeqCst) > 256 * 1024 * 1024 {
                        return;
                    }
                }
            }
        }
        return;
    }
    let script = Script { mode: Mode::Legacy, many: 0 };
    match script.handle(&request.body) {
        support::scripted::Reply::Answer(answer) => {
            respond(&mut socket, "200 OK", &[("content-type", "application/json".to_owned())], &answer.to_string()).await;
        }
        _ => respond(&mut socket, "202 Accepted", &[], "").await,
    }
}

fn target(addr: SocketAddr) -> Target {
    Target::Http { url: format!("http://{addr}/"), headers: Vec::new() }
}

async fn connect(target: &Target, options: Options) -> Connection {
    let connection = Connection::start(target, options).expect("starts");
    tokio::time::timeout(Duration::from_secs(10), connection.handshake()).await.expect("in time").expect("a handshake");
    connection
}

async fn list_ends_by(connection: &Connection, limit: Duration) -> Kind {
    let started = Instant::now();
    let error = connection.list_tools(&Request::within(limit)).await.expect_err("it can't be answered");
    assert!(started.elapsed() < limit + Duration::from_secs(4), "ended at its limit, not later: {:?}", started.elapsed());
    error.kind
}

#[tokio::test]
async fn a_server_that_never_sends_its_headers_ends_at_the_limit_and_leaves_nothing_waiting() {
    let (addr, _) = serve(vec![Stall::Headers]).await;
    let connection = connect(&target(addr), Options::new("Botkins", "1")).await;
    assert_eq!(list_ends_by(&connection, Duration::from_millis(400)).await, Kind::Timeout);
    assert_eq!(connection.waiting(), 0);
    // The next one is answered.
    assert_eq!(connection.list_tools(&Request::within(Duration::from_secs(5))).await.expect("a list").len(), 4);
    assert_eq!(connection.waiting(), 0);
    connection.close().await;
}

#[tokio::test]
async fn a_server_that_stops_in_the_middle_of_its_json_ends_at_the_limit() {
    let (addr, _) = serve(vec![Stall::Body]).await;
    let connection = connect(&target(addr), Options::new("Botkins", "1")).await;
    assert_eq!(list_ends_by(&connection, Duration::from_millis(400)).await, Kind::Timeout);
    assert_eq!(connection.waiting(), 0);
    assert_eq!(connection.list_tools(&Request::within(Duration::from_secs(5))).await.expect("a list").len(), 4);
    connection.close().await;
}

#[tokio::test]
async fn a_caller_that_goes_away_leaves_no_request_behind() {
    let (addr, _) = serve(vec![Stall::Headers, Stall::Body]).await;
    let connection = Arc::new(connect(&target(addr), Options::new("Botkins", "1")).await);
    for _ in 0..2 {
        let held = connection.clone();
        let task = tokio::spawn(async move { held.list_tools(&Request::default()).await });
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(connection.waiting(), 1);
        task.abort();
        let _ = task.await;
        assert_eq!(connection.waiting(), 0, "the entry went with its caller");
    }
    // Cancelled through the token too.
    let stop = tokio_util::sync::CancellationToken::new();
    let (addr, _) = serve(vec![Stall::Headers]).await;
    let other = connect(&target(addr), Options::new("Botkins", "1")).await;
    let how = Request { cancel: Some(stop.clone()), ..Request::default() };
    let (result, ()) = tokio::join!(other.list_tools(&how), async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        stop.cancel();
    });
    assert_eq!(result.expect_err("stopped").kind, Kind::Aborted);
    assert_eq!(other.waiting(), 0);
    other.close().await;
    connection.close().await;
}

#[tokio::test]
async fn an_answer_that_never_ends_is_cut_off_and_memory_stays_bounded() {
    let (addr, plan) = serve(vec![Stall::Endless]).await;
    let options = Options { max_body: 1024 * 1024, ..Options::new("Botkins", "1") };
    let connection = connect(&target(addr), options).await;
    let error = connection.list_tools(&Request::within(Duration::from_secs(20))).await.expect_err("too large");
    assert!(error.message.contains("too large"), "{}", error.message);
    assert_eq!(connection.waiting(), 0);
    // The server could only write about what fits in the sockets' buffers past the limit.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(plan.written.load(Ordering::SeqCst) < 64 * 1024 * 1024, "the client stopped reading: {}", plan.written.load(Ordering::SeqCst));
    assert_eq!(connection.list_tools(&Request::within(Duration::from_secs(5))).await.expect("a list").len(), 4);
    connection.close().await;
}

#[cfg(unix)]
/// A program that answers the handshake and then never reads its input again.
fn deaf_program() -> Target {
    let script = r#"read line; printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"deaf","version":"1"}}}'; read line; exec sleep 120"#;
    Target::Stdio(Program { command: "/bin/sh".into(), args: vec!["-c".into(), script.into()], path: Some("/usr/bin:/bin".into()), ..Program::default() })
}

#[cfg(unix)]
#[tokio::test]
async fn a_program_that_stops_reading_its_input_fills_a_bounded_queue_and_then_fails_fast() {
    let mut options = Options::new("Botkins", "1");
    options.tasks = false;
    let connection = Arc::new(connect(&deaf_program(), options).await);
    let big = "x".repeat(256 * 1024);
    let started = Instant::now();
    let mut tasks = Vec::new();
    for _ in 0..300 {
        let held = connection.clone();
        let args = json!({"name": "echo", "arguments": {"text": big}});
        tasks.push(tokio::spawn(async move { held.call_tool(args, &Request::within(Duration::from_millis(1500))).await }));
    }
    let mut failed_fast = 0;
    let mut timed_out = 0;
    for task in tasks {
        let error = task.await.expect("joined").expect_err("never answered");
        match error.kind {
            Kind::SendFailed => failed_fast += 1,
            Kind::Timeout => timed_out += 1,
            other => panic!("unexpected {other:?}: {}", error.message),
        }
    }
    // At most the queue's worth (and what the pipe took) were queued; the rest were refused at once.
    assert!(timed_out <= 80, "{timed_out} were queued");
    assert!(failed_fast >= 200, "{failed_fast} were refused");
    assert!(started.elapsed() < Duration::from_secs(10));
    assert_eq!(connection.waiting(), 0);
    connection.close().await;
}

fn http_made(addr: SocketAddr) -> Made {
    Made { id: "stalled".into(), name: "Stalled".into(), key: "key".into(), target: target(addr), version: "1".into(), auth: None, search: None }
}

#[tokio::test]
async fn a_stalled_listing_gives_up_for_everyone_who_shared_it_and_the_next_listing_works() {
    let (addr, _) = serve(vec![Stall::Headers]).await;
    let up = Upstream::with_waits(http_made(addr), 5000, 10_000, 600);
    let alive = always_alive();
    let started = Instant::now();
    let (a, b) = tokio::join!(up.tools(&alive), up.tools(&alive));
    assert!(started.elapsed() < Duration::from_secs(5), "both ended at the listing's limit: {:?}", started.elapsed());
    for failed in [a, b] {
        match failed {
            Err(Fault::Client(error)) => assert_eq!(error.kind, Kind::Timeout),
            other => panic!("expected a timeout, got {:?}", other.map(|list| list.len())),
        }
    }
    let list = up.tools(&alive).await.expect("the next listing works");
    assert_eq!(list.len(), 4);
    up.close().await;
}

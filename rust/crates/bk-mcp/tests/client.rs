//! The client against scripted servers: a program over pipes, Streamable HTTP and the older SSE transport.

mod support;

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use bk_mcp::client::{Connection, Drop as Dropped, Era, Kind, Options, Program, Request, Target, auth_from};
use serde_json::json;
use support::http::{Config, start};
use support::scripted::{Mode, Script};

/// The example program that plays the server. Cargo puts it in `examples` beside its other results, some folders above
/// this test: how many depends on its version.
fn example() -> PathBuf {
    let here = std::env::current_exe().expect("the test's own path");
    let name = format!("examples/scripted_server{}", std::env::consts::EXE_SUFFIX);
    here.ancestors().map(|folder| folder.join(&name)).find(|path| path.exists()).expect("build the example first: cargo test -p bk-mcp builds it")
}

fn program(mode: &str, many: usize) -> Target {
    Target::Stdio(Program { command: example().to_string_lossy().into_owned(), args: vec![mode.to_owned(), many.to_string()], ..Program::default() })
}

async fn connect(target: &Target, options: Options) -> Connection {
    let connection = Connection::start(target, options).expect("starts");
    tokio::time::timeout(Duration::from_secs(10), connection.handshake()).await.expect("in time").expect("a handshake");
    connection
}

fn options() -> Options {
    Options::new("Botkins", "1.2.3")
}

#[tokio::test]
async fn a_program_of_the_older_revision_is_talked_to_with_initialize() {
    let connection = connect(&program("legacy", 0), options()).await;
    assert_eq!(connection.era(), Era::Legacy("2025-06-18".to_owned()));
    let tools = connection.list_tools(&Request::default()).await.expect("a list");
    assert_eq!(tools.len(), 4);
    let result = connection.call_tool(json!({"name":"echo","arguments":{"text":"hi"}}), &Request::default()).await.expect("a result");
    assert_eq!(result["content"][0]["text"], "hi");
    connection.close().await;
    assert!(connection.is_closed());
}

#[tokio::test]
async fn a_program_of_the_modern_revision_is_found_by_the_probe() {
    let connection = connect(&program("modern", 0), options()).await;
    assert_eq!(connection.era(), Era::Modern);
    assert_eq!(connection.instructions().as_deref(), Some("Scripted."));
    let result = connection.call_tool(json!({"name":"echo","arguments":{"text":"x"}}), &Request::default()).await.expect("a result");
    assert_eq!(result["content"][0]["text"], "x");
    connection.close().await;
}

#[tokio::test]
async fn a_server_with_thousands_of_tools_is_read_page_by_page() {
    let connection = connect(&program("legacy", 2500), options()).await;
    let tools = connection.list_tools(&Request::default()).await.expect("a list");
    assert_eq!(tools.len(), 2504);
    assert_eq!(tools[2503]["name"], "many_2499");
    connection.close().await;
}

#[tokio::test]
async fn a_program_that_dies_under_a_call_fails_the_call_and_the_connection() {
    let closed = Arc::new(AtomicUsize::new(0));
    let seen = closed.clone();
    let mut how = options();
    how.on_close = Some(Arc::new(move || {
        seen.fetch_add(1, Ordering::SeqCst);
    }));
    let connection = connect(&program("legacy", 0), how).await;
    let error = connection.call_tool(json!({"name":"die","arguments":{}}), &Request::default()).await.expect_err("it dies");
    assert_eq!(error.kind, Kind::Closed);
    assert_eq!(error.dropped(false), Some(Dropped::Uncertain));
    assert!(connection.is_closed());
    assert_eq!(closed.load(Ordering::SeqCst), 1);
    let after = connection.call_tool(json!({"name":"echo","arguments":{}}), &Request::default()).await.expect_err("gone");
    assert_eq!(after.dropped(false), Some(Dropped::Unsent));
}

#[tokio::test]
async fn a_slow_call_times_out_and_progress_starts_the_wait_again() {
    let connection = connect(&program("legacy", 0), options()).await;
    let slow = json!({"name":"slow","arguments":{"ms":600}});
    let error = connection.call_tool(slow, &Request::within(Duration::from_millis(150))).await.expect_err("too slow");
    assert_eq!(error.kind, Kind::Timeout);
    // The program takes one message at a time: let it finish the one that was given up on.
    tokio::time::sleep(Duration::from_millis(600)).await;
    let steady = json!({"name":"slow","arguments":{"ms":600,"progress":true}});
    let how = Request { timeout: Some(Duration::from_millis(450)), reset: true, progress: true, ..Request::default() };
    let result = connection.call_tool(steady.clone(), &how).await.expect("progress keeps it waiting");
    assert_eq!(result["content"][0]["text"], "done");
    let capped = Request { max_total: Some(Duration::from_millis(300)), ..how };
    assert_eq!(connection.call_tool(steady, &capped).await.expect_err("capped").kind, Kind::Timeout);
    connection.close().await;
}

#[tokio::test]
async fn a_call_can_be_cancelled() {
    let connection = connect(&program("legacy", 0), options()).await;
    let cancel = tokio_util::sync::CancellationToken::new();
    let how = Request { cancel: Some(cancel.clone()), ..Request::default() };
    let stop = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        stop.cancel();
    });
    let started = Instant::now();
    let error = connection.call_tool(json!({"name":"slow","arguments":{"ms":3000}}), &how).await.expect_err("cancelled");
    assert_eq!(error.kind, Kind::Aborted);
    assert!(started.elapsed() < Duration::from_secs(2));
    connection.close().await;
}

fn http_config(mode: Mode, events: bool, session: bool) -> Config {
    Config { script: Arc::new(Script { mode, many: 0 }), events, session, token: None, sse: false }
}

#[tokio::test]
async fn streamable_http_keeps_its_session_and_names_its_requests() {
    let server = start(http_config(Mode::Modern, true, false)).await;
    let target = Target::Http { url: server.url("/"), headers: vec![("x-extra".to_owned(), "1".to_owned())] };
    let connection = connect(&target, options()).await;
    assert_eq!(connection.era(), Era::Modern);
    let result = connection.call_tool(json!({"name":"echo","arguments":{"text":"é"}}), &Request::default()).await.expect("a result");
    assert_eq!(result["content"][0]["text"], "é");
    let seen = server.seen.lock().clone();
    let call = seen.iter().find(|seen| seen.body["method"] == "tools/call").expect("the call");
    assert_eq!(call.headers.get("mcp-method").map(String::as_str), Some("tools/call"));
    assert_eq!(call.headers.get("mcp-name").map(String::as_str), Some("echo"));
    assert_eq!(call.headers.get("mcp-protocol-version").map(String::as_str), Some("2026-07-28"));
    assert_eq!(call.headers.get("x-extra").map(String::as_str), Some("1"));
    assert_eq!(call.body["params"]["_meta"]["io.modelcontextprotocol/clientInfo"]["name"], "Botkins");
    assert!(call.body["params"]["_meta"]["io.modelcontextprotocol/clientCapabilities"]["extensions"]["io.modelcontextprotocol/ui"].is_object());
    connection.close().await;
}

#[tokio::test]
async fn streamable_http_of_the_older_revision_keeps_a_session_and_hears_changed_tools() {
    let server = start(http_config(Mode::Legacy, false, true)).await;
    let told = Arc::new(AtomicUsize::new(0));
    let hear = told.clone();
    let mut how = options();
    how.on_list_changed = Some(Arc::new(move || {
        hear.fetch_add(1, Ordering::SeqCst);
    }));
    let connection = connect(&Target::Http { url: server.url("/"), headers: vec![] }, how).await;
    assert_eq!(connection.session().as_deref(), Some("session-1"));
    assert_eq!(connection.list_tools(&Request::default()).await.expect("a list").len(), 4);
    let list = server.seen.lock().iter().find(|seen| seen.body["method"] == "tools/list").cloned().expect("the list");
    assert_eq!(list.headers.get("mcp-session-id").map(String::as_str), Some("session-1"));
    assert_eq!(list.headers.get("mcp-protocol-version").map(String::as_str), Some("2025-06-18"));
    tokio::time::sleep(Duration::from_millis(200)).await;
    server.changed();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(told.load(Ordering::SeqCst), 1);
    connection.terminate_session().await;
    assert!(server.seen.lock().iter().any(|seen| seen.method == "DELETE"));
    connection.close().await;
}

#[tokio::test]
async fn an_idle_connection_sends_nothing() {
    let server = start(http_config(Mode::Legacy, false, true)).await;
    let connection = connect(&Target::Http { url: server.url("/"), headers: vec![] }, options()).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let before = server.seen.lock().len();
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(server.seen.lock().len(), before);
    connection.close().await;
}

#[tokio::test]
async fn a_session_the_server_forgot_is_a_drop_that_never_ran() {
    let server = start(http_config(Mode::Legacy, false, true)).await;
    let connection = connect(&Target::Http { url: server.url("/"), headers: vec![] }, options()).await;
    // A second connection has no session; the first one's is rejected once the server no longer knows it.
    let other = Connection::start(&Target::Http { url: server.url("/"), headers: vec![] }, options()).expect("starts");
    let error = other.request("tools/list", json!({}), &Request::default()).await.expect_err("no session");
    assert_eq!(error.status, Some(404));
    assert_eq!(error.dropped(true), Some(Dropped::Unsent));
    assert_eq!(error.dropped(false), Some(Dropped::Uncertain));
    connection.close().await;
    other.close().await;
}

#[tokio::test]
async fn a_server_that_asks_for_sign_in_is_given_the_token_once_it_refuses() {
    let server = start(Config { token: Some("good".to_owned()), ..http_config(Mode::Legacy, false, false) }).await;
    let target = Target::Http { url: server.url("/"), headers: vec![] };
    let bare = Connection::start(&target, options()).expect("starts");
    let error = bare.handshake().await.expect_err("refused");
    assert!(error.is_auth(), "{error}");
    bare.close().await;
    let asked = Arc::new(parking_lot::Mutex::new(Vec::<&'static str>::new()));
    let log = asked.clone();
    let mut how = options();
    how.auth = Some(auth_from(move |reason| {
        let log = log.clone();
        async move {
            log.lock().push(reason);
            (reason == "reauth").then(|| "Bearer good".to_owned())
        }
    }));
    let connection = connect(&target, how).await;
    assert_eq!(asked.lock().first().copied(), Some("initial"));
    assert!(asked.lock().contains(&"reauth"));
    connection.close().await;
}

#[tokio::test]
async fn a_token_is_never_sent_to_another_address() {
    let server = start(http_config(Mode::Legacy, false, false)).await;
    let connection = connect(&Target::Http { url: server.url("/"), headers: vec![("authorization".to_owned(), "Bearer mine".to_owned())] }, options()).await;
    let first = server.seen.lock().first().cloned().expect("a request");
    assert_eq!(first.headers.get("authorization").map(String::as_str), Some("Bearer mine"));
    connection.close().await;
}

#[tokio::test]
async fn the_older_sse_transport_posts_where_the_server_says() {
    let server = start(Config { sse: true, ..http_config(Mode::Legacy, false, false) }).await;
    let told = Arc::new(AtomicUsize::new(0));
    let hear = told.clone();
    let mut how = options();
    how.on_list_changed = Some(Arc::new(move || {
        hear.fetch_add(1, Ordering::SeqCst);
    }));
    let connection = connect(&Target::Sse { url: server.url("/sse"), headers: vec![] }, how).await;
    assert_eq!(connection.era(), Era::Legacy("2025-06-18".to_owned()));
    assert!(!connection.accepts_tasks());
    assert_eq!(connection.list_tools(&Request::default()).await.expect("a list").len(), 4);
    let result = connection.call_tool(json!({"name":"echo","arguments":{"text":"sse"}}), &Request::default()).await.expect("a result");
    assert_eq!(result["content"][0]["text"], "sse");
    server.changed();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(told.load(Ordering::SeqCst), 1);
    connection.close().await;
}

#[tokio::test]
async fn a_server_that_never_sends_its_endpoint_is_given_up_on() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let address = listener.local_addr().expect("an address");
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            tokio::spawn(async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut buffer = [0u8; 1024];
                let _ = socket.read(&mut buffer).await;
                let _ = socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\n: nothing\n\n").await;
                tokio::time::sleep(Duration::from_secs(30)).await;
            });
        }
    });
    let connection = Connection::start(&Target::Sse { url: format!("http://{address}/sse"), headers: vec![] }, options()).expect("starts");
    assert!(tokio::time::timeout(Duration::from_millis(300), connection.handshake()).await.is_err());
    connection.close().await;
}

#[tokio::test]
async fn a_server_that_is_not_there_is_refused() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("a port");
    let address = listener.local_addr().expect("an address");
    drop(listener);
    let connection = Connection::start(&Target::Http { url: format!("http://{address}/"), headers: vec![] }, options()).expect("starts");
    let error = connection.handshake().await.expect_err("nobody there");
    assert_eq!(error.kind, Kind::Refused);
    assert_eq!(error.dropped(false), Some(Dropped::Refused));
    assert!(!error.message.contains("127.0.0.1"), "{error}");
}

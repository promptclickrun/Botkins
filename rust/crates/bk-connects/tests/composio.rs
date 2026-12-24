//! The Composio client (`composio.mjs`) against a scripted network: what it asks, where it sends the sign-in's token, and what it keeps.

use std::sync::{
    Arc,
    atomic::{AtomicI64, Ordering},
};

use bk_base::{Json, Result, Value, json};
use bk_connects::composio::{Backend, CATALOG_URL, Composio, Fetch, MCP_URL, Options, Request, Response, SIGN_IN_FIRST, Status};
use bk_core::BoxFuture;
use futures_util::stream;
use parking_lot::Mutex;

const SECRET: &str = "tok-SECRET-0123456789";

/// A request as it was seen: the address, the headers and the body.
type Seen = (String, Vec<(String, String)>, Value);

type Script = Box<dyn Fn(&Request, &Value) -> Result<Response> + Send + Sync>;

/// A network that answers from a function and remembers every request.
struct Scripted {
    answer: Script,
    seen: Mutex<Vec<Seen>>,
}

impl Scripted {
    fn new(answer: impl Fn(&Request, &Value) -> Result<Response> + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self { answer: Box::new(answer), seen: Mutex::new(Vec::new()) })
    }

    fn urls(&self) -> Vec<String> {
        self.seen.lock().iter().map(|(url, ..)| url.clone()).collect()
    }
}

impl Fetch for Scripted {
    fn send(&self, request: Request) -> BoxFuture<Result<Response>> {
        let body: Value = request.body.as_deref().and_then(|text| serde_json::from_str(text).ok()).unwrap_or(Value::Null);
        self.seen.lock().push((request.url.clone(), request.headers.clone(), body.clone()));
        let answered = (self.answer)(&request, &body);
        Box::pin(async move { answered })
    }
}

fn reply(status: u16, headers: &[(&str, &str)], body: &str) -> Result<Response> {
    let headers = headers.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())).collect();
    Ok(Response { status, headers, body: Box::pin(stream::iter(vec![Ok(body.as_bytes().to_vec())])) })
}

/// The tool server's own answer to a JSON-RPC call: `result` for the id of the call.
fn rpc(id: &Value, result: Value) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string()
}

fn manage_result(data: Value) -> Value {
    json!({ "structuredContent": { "successful": true, "data": data } })
}

struct Stored {
    servers: Vec<Value>,
    reasons: Mutex<Vec<String>>,
}

impl Backend for Stored {
    fn servers(&self) -> Vec<Value> {
        self.servers.clone()
    }

    fn token(&self, _server: &Value, reason: &str) -> BoxFuture<Result<Option<(String, String)>>> {
        self.reasons.lock().push(reason.to_owned());
        Box::pin(async { Ok(Some(("Bearer".to_owned(), SECRET.to_owned()))) })
    }
}

fn signed_in() -> Arc<Stored> {
    Arc::new(Stored {
        servers: vec![json!({ "id": "comp", "name": "composio", "type": "http", "url": MCP_URL, "enabled": true, "oauth": { "scope": "x" } })],
        reasons: Mutex::new(Vec::new()),
    })
}

fn client(backend: Arc<Stored>, network: Arc<Scripted>, dir: Option<&std::path::Path>, clock: Arc<AtomicI64>) -> Composio {
    let options = Options { now: Arc::new(move || clock.load(Ordering::SeqCst)), fetch: Some(network), ..Options::default() };
    Composio::new(backend, dir, "9.9.9", options).expect("a client")
}

/// A tool server that opens a session and answers `tools/call` with `calls`.
fn server(calls: impl Fn(&Value) -> Value + Send + Sync + 'static) -> Arc<Scripted> {
    Scripted::new(move |request, body| {
        assert_eq!(request.url, MCP_URL, "only Composio's own address gets the token");
        match body.text("method") {
            Some("initialize") => reply(
                200,
                &[("content-type", "application/json"), ("mcp-session-id", "sess-1")],
                &rpc(body.at("id"), json!({ "protocolVersion": "2025-03-26" })),
            ),
            Some("notifications/initialized") => reply(202, &[], ""),
            Some("tools/call") => reply(200, &[("content-type", "application/json")], &rpc(body.at("id"), calls(body.at("params")))),
            Some("tools/list") => reply(200, &[("content-type", "application/json")], &rpc(body.at("id"), calls(body.at("params")))),
            other => panic!("unexpected method {other:?}"),
        }
    })
}

fn listing(extra: Value) -> String {
    let mut base = json!({
        "schemaVersion": 1, "revision": "r7", "categories": [{ "id": "mail", "name": "Mail" }],
        "toolkits": [{ "slug": "gmail", "name": "Gmail", "description": "Mail", "logo": "https://x.test/g.png", "categories": ["mail"], "noAuth": false }],
    });
    if let (Some(base), Some(extra)) = (base.as_object_mut(), extra.as_object()) {
        base.extend(extra.clone());
    }
    base.to_string()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_catalog_that_cannot_be_fetched_leaves_the_last_good_one() {
    let dir = tempfile::tempdir().expect("a folder");
    let mode = Arc::new(AtomicI64::new(0));
    let by = mode.clone();
    let network = Scripted::new(move |request, _| {
        assert_eq!(request.url, CATALOG_URL);
        match by.load(Ordering::SeqCst) {
            0 => reply(200, &[("etag", "\"v1\"")], &listing(json!({}))),
            1 => reply(500, &[], "down"),
            2 => reply(200, &[], "not json"),
            3 => reply(200, &[], &json!({ "schemaVersion": 9 }).to_string()),
            4 => reply(304, &[], ""),
            _ => Err(bk_base::Error::system("offline")),
        }
    });
    let clock = Arc::new(AtomicI64::new(1000));
    let composio = client(signed_in(), network.clone(), Some(dir.path()), clock.clone());
    let first = composio.catalog(false).await.expect("the first list");
    assert_eq!(first.text("revision"), Some("r7"));
    assert_eq!(first.list("toolkits").len(), 1);
    assert_eq!(first.at("categories")[0], json!({ "id": "mail", "name": "Mail", "count": 1 }));

    for (step, said) in [
        (1, "The app list didn't load."),
        (2, "The app list didn't load."),
        (3, "The app list has a shape this app doesn't know."),
        (5, "The app list didn't load."),
    ] {
        mode.store(step, Ordering::SeqCst);
        let error = composio.catalog(true).await.expect_err("a failure is said");
        assert_eq!(error.message(), said, "step {step}");
        let kept = composio.catalog(false).await.expect("the last good one");
        assert_eq!(kept, first, "step {step} leaves what was good");
    }

    // The copy on disk is the one that was good, and a new start reads it without asking.
    let body = std::fs::read_to_string(dir.path().join("composio-catalog.json")).expect("the list is kept");
    assert_eq!(serde_json::from_str::<Value>(&body).expect("JSON").text("revision"), Some("r7"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(dir.path().join("composio-catalog.json")).expect("a file").permissions().mode() & 0o777, 0o600);
    }
    let asked = network.urls().len();
    let again = client(signed_in(), network.clone(), Some(dir.path()), clock.clone());
    assert_eq!(again.catalog(false).await.expect("from disk"), first);
    assert_eq!(network.urls().len(), asked, "a fresh copy is not asked for again");

    // A later look sends the saved copy's ETag, and a 304 keeps it.
    mode.store(4, Ordering::SeqCst);
    assert_eq!(again.catalog(true).await.expect("renewed"), first);
    let sent = network.seen.lock().last().cloned().expect("a request");
    assert!(sent.1.iter().any(|(name, value)| name == "If-None-Match" && value == "\"v1\""));
}

#[tokio::test(flavor = "multi_thread")]
async fn connecting_an_app_goes_to_composio_with_the_token_and_gives_back_the_page() {
    let backend = signed_in();
    let network = server(|params| {
        assert_eq!(params.text("name"), Some("COMPOSIO_MANAGE_CONNECTIONS"));
        assert_eq!(params.at("arguments").at("toolkits"), &json!([{ "name": "gmail", "action": "add" }]));
        manage_result(json!({ "results": { "gmail": {
            "status": "initiated", "redirect_url": "https://connect.composio.dev/link/abc", "connected_account_id": "ca_1",
            "accounts": [{ "id": "ca_1", "status": "INITIATED" }],
        } } }))
    });
    let composio = client(backend.clone(), network.clone(), None, Arc::new(AtomicI64::new(1)));
    let connecting = composio.connect("gmail", None).await.expect("connects");
    assert_eq!(connecting.redirect_url.as_deref(), Some("https://connect.composio.dev/link/abc"));
    assert_eq!(connecting.pending_id.as_deref(), Some("ca_1"));
    assert_eq!(connecting.status, Some(Status::Pending));
    assert_eq!(
        connecting.to_value(),
        json!({ "redirectUrl": "https://connect.composio.dev/link/abc", "pendingId": "ca_1", "accounts": [{ "id": "ca_1", "status": "pending" }], "status": "pending" })
    );
    let seen = network.seen.lock().clone();
    assert!(seen.len() >= 3, "initialize, initialized and the call");
    for (url, headers, _) in &seen {
        assert_eq!(url, MCP_URL);
        assert!(headers.iter().any(|(name, value)| name == "Authorization" && value == &format!("Bearer {SECRET}")));
    }
    let call = seen.last().map(|(_, headers, _)| headers.clone()).unwrap_or_default();
    assert!(call.iter().any(|(name, value)| name == "Mcp-Session-Id" && value == "sess-1"), "the session goes on");
    assert_eq!(*backend.reasons.lock(), vec!["initial".to_owned(); 3]);
    assert!(composio.connect("Not A Slug", None).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_token_never_reaches_an_error_or_another_address() {
    // A server that answers with the token it was given, as a broken one might.
    let echo = Scripted::new(|request, _| {
        let token = request.headers.iter().find(|(name, _)| name == "Authorization").map(|(_, value)| value.clone()).unwrap_or_default();
        reply(500, &[], &format!("failed for {token}"))
    });
    let composio = client(signed_in(), echo.clone(), None, Arc::new(AtomicI64::new(1)));
    let error = composio.accounts(&json!(["gmail"]), None).await.expect_err("fails");
    assert_eq!(error.message(), "Composio is having trouble. Try again soon.");
    assert!(!error.message().contains(SECRET));
    assert!(echo.urls().iter().all(|url| url == MCP_URL));

    // The network itself failing says nothing of what was sent.
    let down = Scripted::new(|request, _| Err(bk_base::Error::system(format!("connect failed: {:?}", request.headers))));
    let composio = client(signed_in(), down, None, Arc::new(AtomicI64::new(1)));
    let error = composio.accounts(&json!(["gmail"]), None).await.expect_err("fails");
    assert_eq!(error.message(), "Couldn't reach Composio. Check the connection and try again.");
    assert!(!error.message().contains(SECRET));

    // No sign-in, a server that isn't Composio's: nothing is sent at all.
    let unsent = Scripted::new(|_, _| panic!("nothing may be sent"));
    let none = Arc::new(Stored { servers: Vec::new(), reasons: Mutex::new(Vec::new()) });
    let composio = client(none, unsent.clone(), None, Arc::new(AtomicI64::new(1)));
    assert_eq!(composio.accounts(&json!(["gmail"]), None).await.expect_err("no server").message(), SIGN_IN_FIRST);
    let plain = Arc::new(Stored {
        servers: vec![json!({ "id": "comp", "name": "composio", "type": "http", "url": MCP_URL, "enabled": true })],
        reasons: Mutex::new(Vec::new()),
    });
    let composio = client(plain, unsent.clone(), None, Arc::new(AtomicI64::new(1)));
    assert_eq!(composio.accounts(&json!(["gmail"]), None).await.expect_err("not signed in").message(), SIGN_IN_FIRST);
    let elsewhere = Arc::new(Stored {
        servers: vec![json!({ "id": "x", "name": "other", "type": "http", "url": "https://evil.test/mcp", "enabled": true, "oauth": true })],
        reasons: Mutex::new(Vec::new()),
    });
    let composio = client(elsewhere, unsent.clone(), None, Arc::new(AtomicI64::new(1)));
    assert_eq!(composio.accounts(&json!(["gmail"]), Some("x")).await.expect_err("not Composio's").message(), "That Composio account can't be used.");
    assert!(unsent.seen.lock().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_expired_token_is_renewed_once_and_a_lost_session_is_opened_again() {
    let backend = signed_in();
    let refused = Arc::new(AtomicI64::new(0));
    let (by, lost) = (refused.clone(), Arc::new(AtomicI64::new(0)));
    let network = Scripted::new(move |_, body| match body.text("method") {
        Some("initialize") if by.fetch_add(1, Ordering::SeqCst) == 0 => reply(401, &[], "no"),
        Some("initialize") => reply(200, &[("content-type", "application/json")], &rpc(body.at("id"), json!({}))),
        Some("notifications/initialized") => reply(202, &[], ""),
        // Composio forgets the session once, on the first call.
        Some("tools/call") if lost.fetch_add(1, Ordering::SeqCst) == 0 => reply(404, &[], "gone"),
        Some("tools/call") => {
            let sse = format!(
                "event: message\ndata: {}\n\n",
                rpc(
                    body.at("id"),
                    manage_result(
                        json!({ "results": { "gmail": { "status": "active", "accounts": [{ "id": "ca_9", "status": "ACTIVE", "user_info": { "email": "me@x.test" } }] } } })
                    )
                )
            );
            reply(200, &[("content-type", "text/event-stream")], &sse)
        }
        other => panic!("unexpected {other:?}"),
    });
    let composio = client(backend.clone(), network.clone(), None, Arc::new(AtomicI64::new(1)));
    let accounts = composio.accounts(&json!(["gmail", "gmail", "Bad Slug"]), None).await.expect("answers");
    assert_eq!(accounts, json!({ "gmail": [{ "id": "ca_9", "status": "active", "label": "me@x.test" }] }));
    assert!(backend.reasons.lock().contains(&"reauth".to_owned()), "a 401 asks for a new token once");
    assert_eq!(refused.load(Ordering::SeqCst), 3, "the session was opened three times: refused, then good, then after the 404");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_connected_apps_are_read_from_the_search_tool() {
    let network = server(|body| {
        if body.at("cursor").is_null() {
            json!({ "tools": [{ "name": "OTHER" }], "nextCursor": "p2" })
        } else {
            json!({ "tools": [{ "name": "COMPOSIO_SEARCH_TOOLS", "description": "Search. User has manually connected the apps: Gmail, github, bad slug, gmail." }] })
        }
    });
    let composio = client(signed_in(), network, None, Arc::new(AtomicI64::new(1)));
    assert_eq!(composio.connected(None).await.expect("apps"), Some(vec!["gmail".to_owned(), "github".to_owned()]));
}

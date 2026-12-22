//! OpenCode's server and the services behind it, against a stand-in server on a local port (the program itself is
//! never started). Ported from desktop/test/providers-opencode.test.mjs.
mod common;

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use bk_plans::{
    cli::{Login, Machine},
    opencode_server::{Server, Settings},
    resolver::{CliOptions, ProviderCli},
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

const PASSWORD: &str = "made-up-password";

/// What the stand-in server saw: method, path, authorization and body.
type Seen = Arc<Mutex<Vec<(String, String, String, String)>>>;

/// A server of OpenCode's API on a local port: a table of paths and answers; a path that isn't in it is a 404.
async fn stand_in(routes: Vec<(&'static str, Value)>) -> (String, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let url = format!("http://{}", listener.local_addr().expect("an address"));
    let seen: Seen = Arc::default();
    let kept = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            let (routes, kept) = (routes.clone(), kept.clone());
            tokio::spawn(async move {
                let mut buffer = Vec::new();
                let mut chunk = [0u8; 4096];
                let head_end = loop {
                    let Ok(read) = stream.read(&mut chunk).await else { return };
                    if read == 0 {
                        return;
                    }
                    buffer.extend_from_slice(&chunk[..read]);
                    if let Some(at) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
                        break at + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buffer[..head_end]).into_owned();
                let length: usize = head
                    .lines()
                    .find_map(|line| line.to_lowercase().strip_prefix("content-length:").map(|value| value.trim().parse().unwrap_or(0)))
                    .unwrap_or(0);
                while buffer.len() < head_end + length {
                    let Ok(read) = stream.read(&mut chunk).await else { return };
                    if read == 0 {
                        break;
                    }
                    buffer.extend_from_slice(&chunk[..read]);
                }
                let body = String::from_utf8_lossy(&buffer[head_end..]).into_owned();
                let mut first = head.lines().next().unwrap_or("").split(' ');
                let (method, target) = (first.next().unwrap_or("").to_owned(), first.next().unwrap_or("").to_owned());
                let path = target.split('?').next().unwrap_or("").to_owned();
                let authorization =
                    head.lines().find_map(|line| line.to_lowercase().strip_prefix("authorization:").map(|value| value.trim().to_owned())).unwrap_or_default();
                kept.lock().expect("the log").push((method.clone(), path.clone(), authorization.clone(), body));
                let wanted = format!("basic {}", base64_of(&format!("opencode:{PASSWORD}")).to_lowercase());
                let (status, answer) = if authorization.to_lowercase() != wanted {
                    (401, json!({"message": "no"}))
                } else {
                    match routes.iter().find(|(route, _)| *route == format!("{method} {path}")) {
                        Some((_, answer)) => (200, answer.clone()),
                        None => (404, json!({"message": "not found"})),
                    }
                };
                let text = answer.to_string();
                let reply =
                    format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}", text.len());
                let _ = stream.write_all(reply.as_bytes()).await;
            });
        }
    });
    (url, seen)
}

fn base64_of(text: &str) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(text)
}

/// A server for OpenCode that the host didn't start: it is where `url` says.
fn server_at(url: &str, dir: &std::path::Path) -> Server {
    let mut options = CliOptions::new("opencode", Some(dir));
    options.machine = Machine {
        env: BTreeMap::from([("PATH".to_owned(), String::new()), ("HOME".to_owned(), dir.display().to_string())]),
        home: dir.display().to_string(),
        platform: bk_core::platform().to_owned(),
        system_dirs: Some(Vec::new()),
        login: Some(Login::default()),
    };
    let mut settings = Settings::new(dir.join("opencode"));
    settings.connect = Some((url.to_owned(), PASSWORD.to_owned()));
    Server::new(ProviderCli::new(options), settings)
}

fn integrations() -> Value {
    json!({"data": [
        {"id": "anthropic", "name": "Anthropic", "connections": [{"type": "env"}], "methods": [{"type": "key", "label": "API key"}]},
        {"id": "openrouter", "name": "OpenRouter", "connections": [], "methods": [{"type": "key"}]},
        {"id": "github-copilot", "name": "GitHub Copilot", "connections": [{"type": "oauth"}], "methods": [{"type": "oauth", "id": "device", "label": "Sign in with GitHub"}]},
        {"id": "empty", "name": "Nothing", "connections": [], "methods": [{"type": "other"}]},
    ]})
}

#[tokio::test(flavor = "multi_thread")]
async fn services_are_listed_connected_first_and_looked_up_by_name() {
    let dir = tempfile::tempdir().expect("a folder");
    let (url, seen) = stand_in(vec![("GET /api/integration", integrations())]).await;
    let server = server_at(&url, dir.path());
    let all = server.services("").await.expect("the services");
    let ids: Vec<&str> = all.as_array().expect("a list").iter().filter_map(|service| service["id"].as_str()).collect();
    // Connected ones first; a service with no way in and no connection isn't shown.
    assert_eq!(ids, ["anthropic", "github-copilot", "openrouter"]);
    assert_eq!(all[0]["via"], "environment", "a service from the environment can't be removed here");
    assert_eq!(all[1]["via"], "opencode");
    assert_eq!(all[2]["methods"], json!([{"type": "key", "label": "API key"}]), "a method without a label gets one");
    assert_eq!(all[1]["methods"], json!([{"type": "oauth", "id": "device", "label": "Sign in with GitHub"}]));
    let found = server.services("  ROUTER ").await.expect("a lookup");
    assert_eq!(found.as_array().map(Vec::len), Some(1));
    // Every request carries the server's password, and no other.
    let wanted = format!("Basic {}", base64_of(&format!("opencode:{PASSWORD}"))).to_lowercase();
    assert!(seen.lock().expect("the log").iter().all(|(_, _, authorization, _)| authorization.to_lowercase() == wanted));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_key_is_sent_to_opencode_and_never_kept_here() {
    let dir = tempfile::tempdir().expect("a folder");
    let (url, seen) = stand_in(vec![("POST /api/integration/openrouter/connect/key", json!({}))]).await;
    let server = server_at(&url, dir.path());
    let empty = server.connect_service("openrouter", Some("   "), None, None).await.expect_err("refused");
    assert_eq!(empty.message(), "Enter the API key.");
    let done = server.connect_service("openrouter", Some("  sk-or-made-up  "), None, None).await.expect("connected");
    assert_eq!(done, json!({"done": true}));
    let sent = seen.lock().expect("the log").iter().find(|(method, ..)| method == "POST").cloned().expect("a request");
    assert_eq!(sent.3, r#"{"key":"sk-or-made-up"}"#);
    for file in walk(dir.path()) {
        assert!(!std::fs::read_to_string(&file).unwrap_or_default().contains("sk-or-made-up"), "{}", file.display());
    }
}

fn walk(folder: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() { out.extend(walk(&path)) } else { out.push(path) }
    }
    out
}

#[tokio::test(flavor = "multi_thread")]
async fn disconnecting_removes_the_credentials_and_says_so_for_an_environment_service() {
    let dir = tempfile::tempdir().expect("a folder");
    let (url, seen) = stand_in(vec![
        ("GET /api/credential", json!({"data": [{"id": "c1", "integrationID": "openrouter"}, {"id": "c 2", "integrationID": "openrouter"}, {"id": "c3", "integrationID": "other"}]})),
        ("DELETE /api/credential/c1", json!({})),
        ("DELETE /api/credential/c%202", json!({})),
    ])
    .await;
    let server = server_at(&url, dir.path());
    server.disconnect_service("openrouter").await.expect("removed");
    let deleted: Vec<String> = seen.lock().expect("the log").iter().filter(|(method, ..)| method == "DELETE").map(|(_, path, ..)| path.clone()).collect();
    assert_eq!(deleted, ["/api/credential/c1", "/api/credential/c%202"]);
    let outside = server.disconnect_service("anthropic").await.expect_err("not here");
    assert_eq!(outside.message(), "This service is connected outside OpenCode (in the computer's environment), so it can't be removed here.");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_page_must_be_secure_and_a_code_is_finished_with_the_code() {
    let dir = tempfile::tempdir().expect("a folder");
    let service =
        json!({"data": {"methods": [{"type": "oauth", "id": "device", "form": [{"key": "host", "default": "github.com"}, {"key": "never", "when": ["x"]}]}]}});
    let (url, seen) = stand_in(vec![
        ("GET /api/integration/svc", service),
        (
            "POST /api/integration/svc/connect/oauth",
            json!({"data": {"url": "https://example.com/login", "attemptID": "a1", "mode": "code", "instructions": "Bring the code back."}}),
        ),
        ("POST /api/integration/svc/connect/oauth/a1/complete", json!({})),
    ])
    .await;
    let server = server_at(&url, dir.path());
    let opened: Arc<Mutex<Vec<String>>> = Arc::default();
    let record = opened.clone();
    let open: bk_plans::provider::Open = Arc::new(move |page| {
        record.lock().expect("the log").push(page);
        Box::pin(async { Ok(()) })
    });
    let stale = server.connect_service("svc", None, Some("gone"), Some(&open)).await.expect_err("not offered");
    assert_eq!(stale.message(), "This sign-in is no longer offered. Look the service up again.");
    let started = server.connect_service("svc", None, Some("device"), Some(&open)).await.expect("started");
    assert_eq!(started, json!({"code": {"attempt": "a1", "instructions": "Bring the code back."}}));
    assert_eq!(*opened.lock().expect("the log"), ["https://example.com/login"]);
    // The question a sign-in asks first gets its usual answer.
    let asked = seen.lock().expect("the log").iter().find(|(_, path, ..)| path.ends_with("/connect/oauth")).cloned().expect("a request");
    assert_eq!(serde_json::from_str::<Value>(&asked.3).expect("json"), json!({"methodID": "device", "answer": {"host": "github.com"}}));
    let missing = server.finish_service("svc", "a1", &json!("  ")).await.expect_err("a code is needed");
    assert_eq!(missing.message(), "Paste the code the page shows.");
    assert_eq!(server.finish_service("svc", "a1", &json!(" 1234-ABCD ")).await.expect("finished"), json!({"done": true}));
    let body = seen.lock().expect("the log").iter().find(|(_, path, ..)| path.ends_with("/complete")).map(|request| request.3.clone()).expect("a request");
    assert_eq!(body, r#"{"code":"1234-ABCD"}"#);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_page_that_isnt_https_is_never_opened() {
    let dir = tempfile::tempdir().expect("a folder");
    let service = json!({"data": {"methods": [{"type": "oauth", "id": "device"}]}});
    let (url, _) = stand_in(vec![
        ("GET /api/integration/svc", service),
        ("POST /api/integration/svc/connect/oauth", json!({"data": {"url": "http://example.com/login", "attemptID": "a1"}})),
    ])
    .await;
    let server = server_at(&url, dir.path());
    let open: bk_plans::provider::Open = Arc::new(|_| Box::pin(async { panic!("the page must not be opened") }));
    let refused = server.connect_service("svc", None, Some("device"), Some(&open)).await.expect_err("refused");
    assert_eq!(refused.message(), "OpenCode offered a sign-in page that isn't secure.");
}

#[tokio::test(flavor = "multi_thread")]
async fn models_are_the_ones_that_chat_with_tools_named_by_their_service() {
    let dir = tempfile::tempdir().expect("a folder");
    let model = |id: &str, tools: bool, output: &str, status: &str| {
        json!({"id": id, "providerID": "anthropic", "name": id.to_uppercase(), "status": status, "enabled": true,
            "capabilities": {"tools": tools, "output": [output], "input": ["text", "image"]}, "limit": {"context": 200000, "output": 8000},
            "variants": [{"id": "default"}, {"id": "high"}]})
    };
    let (url, _) = stand_in(vec![
        ("GET /api/model", json!({"data": [model("a", true, "text", "active"), model("b", false, "text", "active"), model("c", true, "image", "active"), model("d", true, "text", "deprecated")]})),
        ("GET /api/provider", json!({"data": [{"id": "anthropic", "name": "Anthropic"}]})),
        ("GET /api/model/default", json!({"data": null})),
    ])
    .await;
    let models = server_at(&url, dir.path()).models().await.expect("the models");
    assert_eq!(models.len(), 1);
    assert_eq!(models[0]["id"], "anthropic/a");
    assert_eq!(models[0]["provider"], "opencode");
    assert_eq!(models[0]["group"], "Anthropic");
    assert_eq!(models[0]["efforts"], json!(["high"]));
}

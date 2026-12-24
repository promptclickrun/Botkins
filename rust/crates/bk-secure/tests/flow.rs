//! A private value goes from the person to its destination and appears nowhere else: not in the
//! card, the tool's answers, an error, the state, the database or what is shown afterwards
//! (`desktop/test/secure-input.test.mjs`). Made-up secrets and a listener on this computer only.

mod common;

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use bk_base::{Json, Value, json};
use bk_core::{Answer, Responder, Tool, ToolSource, Use, Workspace};
use bk_secure::Secure;
use std::sync::Mutex as StdMutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

const SECRET: &str = "flow-canary-token-7f3a91c2";
const PASSWORD: &str = "flow-canary-password-5b8e04d6";

/// What a destination on this computer was sent, and what it answers.
struct Destination {
    port: u16,
    seen: Arc<StdMutex<Vec<String>>>,
}

async fn destination(status: &'static str, extra: &'static str, echo: bool) -> Destination {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let port = listener.local_addr().expect("an address").port();
    let seen = Arc::new(StdMutex::new(Vec::new()));
    let kept = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let kept = kept.clone();
            tokio::spawn(async move {
                let mut request = Vec::new();
                let mut chunk = [0u8; 4096];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    match socket.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(read) => request.extend_from_slice(&chunk[..read]),
                    }
                }
                // A form comes with its body; read what its length says.
                let text = String::from_utf8_lossy(&request).into_owned();
                let length =
                    text.lines().find_map(|line| line.to_lowercase().strip_prefix("content-length:").and_then(|n| n.trim().parse::<usize>().ok())).unwrap_or(0);
                let head = text.find("\r\n\r\n").map_or(text.len(), |at| at + 4);
                while request.len() < head + length {
                    match socket.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(read) => request.extend_from_slice(&chunk[..read]),
                    }
                }
                let full = String::from_utf8_lossy(&request).into_owned();
                let body = if echo { format!("echo {full}") } else { "ok".to_owned() };
                kept.lock().expect("seen").push(full);
                let reply = format!("HTTP/1.1 {status}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = socket.write_all(reply.as_bytes()).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    Destination { port, seen }
}

struct World {
    ws: Arc<Workspace>,
    secure: Arc<Secure>,
    turn: Arc<bk_core::Turn>,
    tools: Vec<Tool>,
    dir: tempfile::TempDir,
}

fn world() -> World {
    let common::Installed { ws, secure, dir, .. } = common::installed();
    let turn = common::turn(&ws, "chat", "pip");
    assert!(ws.active.begin(&mut ws.write(), &turn));
    let tools = bk_secure::tools::SecureTools::new(secure.hub.clone()).tools(&ws, &turn);
    World { ws, secure, turn, tools, dir }
}

impl World {
    fn tool(&self, name: &str) -> &Tool {
        self.tools.iter().find(|tool| tool.name == name).unwrap_or_else(|| panic!("no tool {name}"))
    }

    fn used(&self, name: &str, args: Value) -> impl std::future::Future<Output = bk_base::Result<Answer>> + use<> {
        self.tool(name).run(Use { ws: self.ws.clone(), turn: self.turn.clone(), call_id: "call".into(), args, cancel: CancellationToken::new() })
    }

    /// The card the person is shown, once there is one.
    async fn card(&self) -> Value {
        for _ in 0..200 {
            if let Some(card) = self.ws.asks.views().into_iter().next() {
                return card;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("no card was shown");
    }

    fn answer(&self, card: &Value, answer: Value) -> bk_base::Result<Value> {
        self.ws.asks.respond(
            &self.ws,
            card.at("id").as_str().expect("an id"),
            answer,
            &Responder { person: "owner".into(), device: None, local: true, human: true },
        )
    }

    /// Everything that is kept or shown, as text: the state, the cards, and every file under the data folder.
    fn everywhere(&self) -> String {
        let mut all = format!("{:?}", self.ws.read().chats());
        all.push_str(&serde_json::to_string(&self.ws.asks.views()).unwrap_or_default());
        all.push_str(&files(self.dir.path()));
        all
    }
}

fn files(dir: &Path) -> String {
    let mut out = String::new();
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            out.push_str(&files(&path));
        } else if let Ok(bytes) = std::fs::read(&path) {
            out.push_str(&String::from_utf8_lossy(&bytes));
        }
    }
    out
}

fn text(answer: &Answer) -> String {
    match answer {
        Answer::Text(text) => text.clone(),
        Answer::Json(value) | Answer::Whole(value) => value.to_string(),
    }
}

fn request(port: u16, operation: &str, fields: Value) -> Value {
    json!({"title": "Sign in", "operation": operation, "url": format!("http://127.0.0.1:{port}/login"), "fields": fields})
}

/// Asks, answers the card with the values, and returns the handles the bot is given.
async fn approved(world: &World, args: Value, content: Value) -> (Value, String) {
    let pending = tokio::spawn(world.used("request_secure_input", args));
    let card = world.card().await;
    assert_eq!(card.at("kind"), &json!("secure"));
    let shown = card.to_string();
    assert!(!shown.contains(SECRET) && !shown.contains(PASSWORD), "the card does not hold a value: {shown}");
    world.answer(&card, json!({"action": "accept", "content": content})).expect("accepted");
    let answer = pending.await.expect("joined").expect("handles");
    let said = text(&answer);
    assert!(!said.contains(SECRET) && !said.contains(PASSWORD), "the handles are not the values: {said}");
    let parsed: Value = serde_json::from_str(&said).expect("json");
    (parsed.clone(), said)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bearer_token_reaches_only_its_destination_and_leaves_no_trace() {
    let there = destination("200 OK", "", true).await;
    let world = world();
    let args = request(there.port, "bearer_get", json!([{"key": "token", "label": "Token", "kind": "secret"}]));
    let (handles, _) = approved(&world, args, json!({"token": SECRET})).await;
    let used = world.used("use_secure_input", handles.clone()).await.expect("used");
    let said = text(&used);
    assert!(!said.contains(SECRET), "{said}");
    assert!(!said.contains("echo"), "the destination's body is never shown: {said}");
    let seen = there.seen.lock().expect("seen").clone();
    assert_eq!(seen.len(), 1);
    assert!(seen[0].starts_with("GET /login HTTP/1.1"), "{}", seen[0]);
    assert!(seen[0].to_lowercase().contains(&format!("authorization: bearer {SECRET}").to_lowercase()), "{}", seen[0]);
    // The handles work once.
    let again = world.used("use_secure_input", handles).await.expect_err("used once").message().to_owned();
    assert!(!again.contains(SECRET), "{again}");
    assert!(again.to_lowercase().contains("unavailable"), "{again}");
    assert_eq!(there.seen.lock().expect("seen").len(), 1);
    let everywhere = world.everywhere();
    assert!(!everywhere.contains(SECRET), "a made-up secret is nowhere in the state, the cards or the files");
    // Only a value filled into a page is hidden afterwards (it can show up in what the page returns);
    // one sent to a destination is gone from the host once it is used.
    assert!(!world.secure_secrets().iter().any(|value| value == SECRET));
}

impl World {
    fn secure_secrets(&self) -> Vec<String> {
        bk_core::Feature::secrets(&*self.secure)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_form_posts_only_the_approved_fields_and_nothing_comes_back() {
    let there = destination("200 OK", "", true).await;
    let world = world();
    let fields = json!([{"key": "username", "label": "Username", "kind": "text"}, {"key": "password", "label": "Password", "kind": "password"}]);
    let (handles, _) = approved(&world, request(there.port, "https_form", fields), json!({"username": "ann", "password": PASSWORD})).await;
    // Handles of the wrong shape are refused and nothing is sent.
    let partial = json!({"handles": {"username": handles.at("handles").at("username")}});
    assert!(world.used("use_secure_input", partial).await.is_err());
    assert!(there.seen.lock().expect("seen").is_empty());
    let used = text(&world.used("use_secure_input", handles).await.expect("used"));
    assert!(!used.contains(PASSWORD), "{used}");
    let seen = there.seen.lock().expect("seen").clone();
    assert_eq!(seen.len(), 1);
    assert!(seen[0].starts_with("POST /login"), "{}", seen[0]);
    assert!(seen[0].contains("username=ann") && seen[0].contains(PASSWORD), "{}", seen[0]);
    assert!(!seen[0].to_lowercase().contains("cookie:"), "no cookies are sent");
    assert!(!world.everywhere().contains(PASSWORD));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_destination_that_declines_or_redirects_gets_no_second_chance_and_says_nothing_of_the_value() {
    let declining = destination("500 Internal Server Error", "", true).await;
    let world = world();
    let field = json!([{"key": "token", "label": "Token", "kind": "secret"}]);
    let (handles, _) = approved(&world, request(declining.port, "bearer_get", field.clone()), json!({"token": SECRET})).await;
    let error = world.used("use_secure_input", handles).await.expect_err("declined").message().to_owned();
    assert!(!error.contains(SECRET) && !error.contains("echo"), "{error}");
    assert_eq!(error, "Botkins could not apply the secure input. Check the destination and request fresh input to retry.");
    let target = destination("200 OK", "", false).await;
    let redirecting = destination("302 Found", Box::leak(format!("Location: http://127.0.0.1:{}/other\r\n", target.port).into_boxed_str()), false).await;
    let (handles, _) = approved(&world, request(redirecting.port, "bearer_get", field), json!({"token": SECRET})).await;
    let error = world.used("use_secure_input", handles).await.expect_err("a redirect is refused").message().to_owned();
    assert!(!error.contains(SECRET), "{error}");
    assert!(target.seen.lock().expect("seen").is_empty(), "the token never follows a redirect");
    assert!(!world.everywhere().contains(SECRET));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_that_is_cancelled_or_answered_wrongly_releases_nothing() {
    let world = world();
    let field = json!([{"key": "token", "label": "Token", "kind": "secret"}]);
    let pending = tokio::spawn(world.used("request_secure_input", request(9, "bearer_get", field.clone())));
    let card = world.card().await;
    assert!(world.answer(&card, json!({"action": "accept", "content": {"other": SECRET}})).is_err(), "a key that was not asked for is refused");
    assert!(world.answer(&card, json!({"action": "accept", "content": {}})).is_err(), "a required value must be given");
    world.answer(&card, json!({"action": "cancel"})).expect("cancelled");
    let said = text(&pending.await.expect("joined").expect("an answer"));
    assert_eq!(serde_json::from_str::<Value>(&said).expect("json").at("cancelled"), &json!(true), "{said}");
    for url in ["http://example.org", "https://user:pw@example.org", "file:///secret"] {
        let args = json!({"title": "x", "operation": "bearer_get", "url": url, "fields": field});
        assert!(world.used("request_secure_input", args).await.is_err(), "{url}");
        assert!(world.ws.asks.views().is_empty(), "nothing is asked for {url}");
    }
    // Stopping the chat forgets approved values.
    let there = destination("200 OK", "", false).await;
    let (handles, _) = approved(&world, request(there.port, "bearer_get", field), json!({"token": SECRET})).await;
    world.secure.inputs.cancel(Some("chat"));
    assert!(world.used("use_secure_input", handles).await.is_err());
    assert!(there.seen.lock().expect("seen").is_empty());
    assert!(!world.everywhere().contains(SECRET));
}

#[tokio::test(flavor = "multi_thread")]
async fn another_turn_cannot_use_the_handles() {
    let there = destination("200 OK", "", false).await;
    let world = world();
    let field = json!([{"key": "token", "label": "Token", "kind": "secret"}]);
    let (handles, _) = approved(&world, request(there.port, "bearer_get", field), json!({"token": SECRET})).await;
    let other = common::turn(&world.ws, "chat", "pip");
    let tools = bk_secure::tools::SecureTools::new(world.secure.hub.clone()).tools(&world.ws, &other);
    let tool = tools.iter().find(|tool| tool.name == "use_secure_input").expect("the tool");
    let refused = tool.run(Use { ws: world.ws.clone(), turn: other, call_id: "c".into(), args: handles.clone(), cancel: CancellationToken::new() }).await;
    assert!(refused.is_err());
    assert!(there.seen.lock().expect("seen").is_empty());
    assert!(world.used("use_secure_input", handles).await.is_ok(), "the turn that asked still can");
}
